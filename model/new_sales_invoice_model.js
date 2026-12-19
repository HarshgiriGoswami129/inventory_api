const db = require('../config/db'); // Assuming you have a db config file
const { recalculateCustomerBalances } = require('../utils/customer_balance_helper');
const StockHistory = require('./stock_history_model');

const resolveMasterItemCode = async (connection, rawCode) => {
  if (!rawCode) return null;
  const cleanCode = String(rawCode).trim();
  if (!cleanCode) return null;

  try {
    // 1. Direct check in master_items
    const [direct] = await connection.query(
      'SELECT item_code FROM master_items WHERE item_code = ? LIMIT 1',
      [cleanCode]
    );
    if (direct && direct.length > 0) return direct[0].item_code;

    // 2. Check in inventory_items by code_user or item_code
    const [invMatch] = await connection.query(
      `SELECT ii.item_code 
       FROM inventory_items ii
       JOIN master_items mi ON ii.item_code = mi.item_code
       WHERE ii.code_user = ? OR ii.item_code = ?
       LIMIT 1`,
      [cleanCode, cleanCode]
    );
    if (invMatch && invMatch.length > 0) return invMatch[0].item_code;

    // 3. Fallback: prefix match (e.g. composite customer item code 'ST33434PBVS' starts with 'ST33434')
    const [prefixMatch] = await connection.query(
      `SELECT item_code FROM master_items 
       WHERE ? LIKE CONCAT(item_code, '%') 
       ORDER BY LENGTH(item_code) DESC LIMIT 1`,
      [cleanCode]
    );
    if (prefixMatch && prefixMatch.length > 0) return prefixMatch[0].item_code;
  } catch (err) {
    console.warn('Error resolving master item code:', err.message);
  }

  return null;
};

const parseScrapValue = (raw) => {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};

const buildScrapKey = (scrapVal) =>
  scrapVal === null ? 'any' : scrapVal.toFixed(2);

const queryMatchingSalesOrders = async (
  connection,
  {
    rawCode,
    masterCode,
    cleanFinish,
    altFinish = null,
    customerIdVal,
    scrap = null,
    onlyOpen = false,
    preferOpenFirst = false,
    forUpdate = false,
    allowScrapFallback = true,
  }
) => {
  const cleanItemCode = String(rawCode || '').trim();
  const resolvedMaster = masterCode || cleanItemCode;
  const parsedScrap = parseScrapValue(scrap);

  const runQuery = async ({ scrapFilter = null, openOnly = onlyOpen }) => {
    const whereClauses = [
      '(item_code = ? OR item_code = ? OR ? LIKE CONCAT(item_code, \'%\'))',
      altFinish
        ? '(finish = ? OR finish = ? OR LOWER(TRIM(COALESCE(finish, \'\'))) = LOWER(?))'
        : '(finish = ? OR LOWER(TRIM(COALESCE(finish, \'\'))) = LOWER(?))',
      '(customer_code = ? OR customer_id = ? OR customer_id LIKE CONCAT(\'%\', ?) OR ? LIKE CONCAT(\'%\', customer_code))',
    ];
    const params = [
      cleanItemCode,
      resolvedMaster,
      cleanItemCode,
      cleanFinish,
      ...(altFinish ? [altFinish, cleanFinish] : [cleanFinish]),
      customerIdVal,
      customerIdVal,
      customerIdVal,
      customerIdVal,
    ];

    if (scrapFilter !== null) {
      whereClauses.push('ABS(COALESCE(scrap, 0) - ?) < 0.01');
      params.push(scrapFilter);
    }
    if (openOnly) {
      whereClauses.push('quantity_pcs > 0');
    }

    const orderByParts = [];
    if (preferOpenFirst) {
      orderByParts.push('CASE WHEN quantity_pcs > 0 THEN 0 ELSE 1 END ASC');
    }
    orderByParts.push('id ASC');

    const sql = `
      SELECT id, order_number, order_date, customer_id, customer_code, customer_name,
             item_code, finish, initial_qty, quantity_pcs, scrap, kg_dzn, pcs_ctn,
             rate_pcs, rate_kz, pic_or_kg, total_kg, total_rs,
             CASE
               WHEN initial_qty IS NULL THEN 'Uninvoiced'
               WHEN quantity_pcs = initial_qty THEN 'Uninvoiced'
               WHEN quantity_pcs > 0 AND quantity_pcs < initial_qty THEN 'Partial'
               WHEN quantity_pcs = 0 THEN 'Invoiced'
               ELSE 'Uninvoiced'
             END AS invoice_status
      FROM sales_orders
      WHERE ${whereClauses.join('\n        AND ')}
      ORDER BY ${orderByParts.join(', ')}
      ${forUpdate ? 'FOR UPDATE' : ''}
    `;
    const [rows] = await connection.query(sql, params);
    return rows;
  };

  // 1. Exact Customer + Item Code + Finish (+ Scrap when specified)
  const exactRows = await runQuery({ scrapFilter: parsedScrap, openOnly: onlyOpen });
  if (exactRows.length > 0 || parsedScrap === null || !allowScrapFallback) {
    return exactRows;
  }

  // 2. If onlyOpen=true returned 0 exact-scrap rows, verify whether any closed/invoiced
  // SO already exists for that exact scrap — if so, keep scrap isolation intact and do not pull another scrap.
  if (onlyOpen) {
    const anyExactRows = await runQuery({ scrapFilter: parsedScrap, openOnly: false });
    if (anyExactRows.length > 0) {
      return [];
    }
  }

  // 3. No SO exists at all for that exact scrap — fall back to Customer + Item Code + Finish
  // when there is only 1 scrap variant (e.g. daily scrap rate changed between SO and SI).
  const fallbackRows = await runQuery({ scrapFilter: null, openOnly: onlyOpen });
  if (fallbackRows.length === 0) {
    return [];
  }
  const openFallback = fallbackRows.filter((r) => (parseFloat(r.quantity_pcs) || 0) > 0);
  const scopeRows = openFallback.length > 0 ? openFallback : fallbackRows;
  const distinctScraps = new Set(
    scopeRows.map((r) => buildScrapKey(parseScrapValue(r.scrap ?? 0)))
  );
  return distinctScraps.size <= 1 ? fallbackRows : [];
};

let initColumnsPromise = null;
const Invoice = {
  initColumns: async () => {
    if (!initColumnsPromise) {
      initColumnsPromise = (async () => {
        const statements = [
          'ALTER TABLE invoice_items ADD COLUMN box_name VARCHAR(255) NULL',
          'ALTER TABLE invoice_items ADD COLUMN shrink_name VARCHAR(255) NULL',
          'ALTER TABLE invoice_items ADD COLUMN ld_name VARCHAR(255) NULL',
          'ALTER TABLE invoices MODIFY COLUMN tr_number VARCHAR(255) NULL',
          'ALTER TABLE invoices MODIFY COLUMN lr_number VARCHAR(255) NULL',
          'ALTER TABLE invoices ADD COLUMN is_wa TINYINT(1) NOT NULL DEFAULT 0',
          'ALTER TABLE invoices ADD COLUMN is_dispatched TINYINT(1) NOT NULL DEFAULT 0',
          'ALTER TABLE invoices ADD COLUMN is_okay TINYINT(1) NOT NULL DEFAULT 0',
          'ALTER TABLE invoices ADD COLUMN is_gst TINYINT(1) NOT NULL DEFAULT 0',
          'ALTER TABLE invoices ADD COLUMN is_freight TINYINT(1) NOT NULL DEFAULT 0',
          'ALTER TABLE invoices ADD COLUMN is_note TINYINT(1) NOT NULL DEFAULT 0',
          'ALTER TABLE invoices ADD COLUMN invoice_note TEXT NULL',
          'ALTER TABLE invoices ADD COLUMN attachment_url VARCHAR(500) NULL',
          'ALTER TABLE invoice_items ADD COLUMN brand_code VARCHAR(255) NULL',
        ];
        for (const sql of statements) {
          try {
            await db.query(sql);
          } catch (e) {}
        }
        await StockHistory.ensurePartyColumn();
      })();
    }
    return initColumnsPromise;
  },

  create: async (invoiceData) => {
    await Invoice.initColumns();

    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      const toDec = (val) => {
        if (val === null || val === undefined || val === '') return null;
        const num = parseFloat(val);
        return isNaN(num) ? null : num;
      };

      const invoiceItems = Array.isArray(invoiceData.items) ? invoiceData.items : [];
      const invoiceCartons = Array.isArray(invoiceData.cartons) ? invoiceData.cartons : [];

      const refNo1 = toDec(invoiceData.reference_no_1);
      const refNo2 = toDec(invoiceData.reference_no_2);

      const toFlag = (val) => (val === true || val === 1 || val === '1' || val === 'true' ? 1 : 0);

      const invoiceNote =
        invoiceData.invoice_note !== undefined && invoiceData.invoice_note !== null
          ? String(invoiceData.invoice_note).trim()
          : '';
      const computedIsNote = invoiceNote ? 1 : toFlag(invoiceData.is_note);

      // 1. Insert into invoices table
      const invoiceFields = [
        'invoice_number', 'invoice_date', 'customer_id', 'reference_no_1',
        'reference_no_2', 'sub_total', 'gst_amount', 'other_charge', 'other_charge_amount',
        'grand_total', 'tr_number', 'lr_number',
        'is_wa', 'is_dispatched', 'is_okay', 'is_gst', 'is_freight', 'is_note', 'invoice_note', 'attachment_url',
        'remaining_amount'
      ];
      const invoiceValues = [
        invoiceData.invoice_number || null,
        invoiceData.invoice_date || null,
        invoiceData.customer_id || null,
        refNo1,
        refNo2,
        toDec(invoiceData.sub_total) || 0,
        toDec(invoiceData.gst_amount) || 0,
        invoiceData.other_charge || null,
        toDec(invoiceData.other_charge_amount) || 0,
        toDec(invoiceData.grand_total) || 0,
        invoiceData.tr_number ? String(invoiceData.tr_number).substring(0, 255) : null,
        invoiceData.lr_number ? String(invoiceData.lr_number).substring(0, 255) : null,
        toFlag(invoiceData.is_wa),
        toFlag(invoiceData.is_dispatched),
        toFlag(invoiceData.is_okay),
        toFlag(invoiceData.is_gst),
        toFlag(invoiceData.is_freight),
        computedIsNote,
        invoiceNote || null,
        invoiceData.attachment_url || null,
        toDec(invoiceData.grand_total) || 0 // Set remaining_amount = grand_total
      ];
      const invoiceQuery = `INSERT INTO invoices (${invoiceFields.join(', ')}) VALUES (?)`;
      const [invoiceResult] = await connection.query(invoiceQuery, [invoiceValues]);
      const newInvoiceId = invoiceResult.insertId;

      // 2. Insert invoice_items
      if (invoiceItems.length > 0) {
        // --- CHANGE: Added 'rate_kg' and 'brand_code' to the list of fields ---
        const itemFields = [
          'invoice_id', 'item_code', 'brand_code', 'item_description', 'item_size', 'item_finish',
          'pcs_per_box', 'total_boxes', 'extra_pcs', 'total_pcs', 'total_weight',
          'scrap_lb', 'total_rs', 'brass', 'kg_box', 'lb', 'pcs_rate', 'rate_kg', 'box_wt',
          'tmp_wt', 'net_kg', 'box_name', 'shrink_name', 'ld_name'
        ];
        const itemQuery = `INSERT INTO invoice_items (${itemFields.join(', ')}) VALUES ?`;
        const itemValues = invoiceItems.map(item => [
          newInvoiceId,
          item.item_code || null,
          item.brand_code || null,
          item.item_description || null,
          item.item_size || null,
          item.item_finish || null,
          item.pcs_per_box || 0,
          item.total_boxes || 0,
          item.extra_pcs || 0,
          item.total_pcs || 0,
          item.total_weight || 0,
          item.scrap_lb || 0,
          item.total_rs || 0,
          item.brass || 0,
          item.kg_box || 0,
          item.lb || 0,
          item.pcs_rate || 0,
          item.rate_kg || null, // --- CHANGE: Added value for the new field ---
          item.box_wt || 0,
          item.tmp_wt || 0,
          item.net_kg || 0,
          item.box_name || null,
          item.shrink_name || null,
          item.ld_name || null
        ]);
        await connection.query(itemQuery, [itemValues]);
      }

      // 3. Insert shipping cartons
      if (invoiceCartons.length > 0) {
        const cartonFields = ['invoice_id', 'carton_number', 'carton_weight', 'weight_per_ctn'];
        const cartonQuery = `INSERT INTO shipping_cartons (${cartonFields.join(', ')}) VALUES ?`;
        const cartonValues = invoiceCartons.map(carton => [
          newInvoiceId,
          carton.carton_number || null,
          carton.carton_weight || 0,
          carton.weight_per_ctn || 0
        ]);
        await connection.query(cartonQuery, [cartonValues]);
      }

      // 4. Update carton inventory (Unchanged)
      if (invoiceCartons.length > 0) {
        const cartonCounts = {};
        for (const carton of invoiceCartons) {
          if (carton.carton_number) {
            cartonCounts[carton.carton_number] = (cartonCounts[carton.carton_number] || 0) + 1;
          }
        }
        for (const cartonName in cartonCounts) {
          const countToSubtract = cartonCounts[cartonName];
          const updateInventoryQuery = `
            UPDATE carton_inventory
            SET carton_quantity = carton_quantity - ?
            WHERE carton_name = ?`;
          await connection.query(updateInventoryQuery, [countToSubtract, cartonName]);
        }
      }

      // 4.1 Update box inventory (subtract total_boxes for each box item)
      if (invoiceItems.length > 0) {
        const boxCounts = {};
        const shrinkCounts = {};
        const ldCounts = {};

        for (const item of invoiceItems) {
          const boxName = item.box_name;
          const shrinkName = item.shrink_name;
          const ldName = item.ld_name;
          const totalBoxes = parseFloat(item.total_boxes || item.total_box || item.totalBox) || 0;
          const extraPcs = parseFloat(item.extra_pcs || item.extraPcs) || 0;
          const totalPcs = parseFloat(item.total_pcs || item.totalPcs || ((parseFloat(item.pcs_per_box) || 0) * totalBoxes + extraPcs)) || 0;

          // If extra_pcs > 0, need 1 extra box (e.g. 50 boxes + 5 extra pcs = 51 boxes)
          const boxesNeeded = totalBoxes + (extraPcs > 0 ? 1 : 0);

          if (boxName && boxesNeeded > 0) {
            boxCounts[boxName] = (boxCounts[boxName] || 0) + boxesNeeded;
          }
          // Shrink is calculated based on BOXES (same as Box: total_boxes + 1 if extra_pcs > 0)
          if (shrinkName && boxesNeeded > 0) {
            shrinkCounts[shrinkName] = (shrinkCounts[shrinkName] || 0) + boxesNeeded;
          }
          if (ldName && totalPcs > 0) {
            ldCounts[ldName] = (ldCounts[ldName] || 0) + totalPcs;
          }
        }
        for (const boxName in boxCounts) {
          const countToSubtract = boxCounts[boxName];
          const updateBoxQuery = `
            UPDATE box_inventory
            SET box_quantity = box_quantity - ?
            WHERE box_name = ?`;
          await connection.query(updateBoxQuery, [countToSubtract, boxName]);
        }
        for (const shrinkName in shrinkCounts) {
          const boxesToDeduct = shrinkCounts[shrinkName];
          const updateShrinkQuery = `
            UPDATE shrink_inventory
            SET shrink_quantity = shrink_quantity - (? * COALESCE(shrink_wt, 0))
            WHERE shrink_name = ?`;
          await connection.query(updateShrinkQuery, [boxesToDeduct, shrinkName]);
        }
        for (const ldName in ldCounts) {
          const pcsToDeduct = ldCounts[ldName];
          const updateLdQuery = `
            UPDATE ld_inventory
            SET ld_quantity = ld_quantity - (? * COALESCE(ld_wt, 0))
            WHERE ld_name = ?`;
          await connection.query(updateLdQuery, [pcsToDeduct, ldName]);
        }
      }

      // 5. Update master stock (PCS & KG) and sales orders, and record stock history
      const salesPartyName = await StockHistory.resolvePartyName(connection, {
        invoiceType: 'SALES',
        partyIdentifier: invoiceData.customer_id
      });
      for (const item of invoiceItems) {
        const { item_code, item_finish, total_pcs, net_kg } = item;

        if (!item_code || total_pcs == null) {
          throw new Error('Item with missing item_code or total_pcs found.');
        }

        // REMOVED: Stock validation check entirely
        // This allows negative stock (overselling/backorder)

        const totalKg = parseFloat(net_kg) || 0;
        const masterItemCode = await resolveMasterItemCode(connection, item_code);

        if (masterItemCode) {
          // Direct stock update - now allows negative values
          const updateStockQuery = `
            UPDATE master_items 
            SET stock_quantity = stock_quantity - ?, 
                stock_kg       = COALESCE(stock_kg, 0) - ?
            WHERE item_code = ?
          `;
          await connection.query(updateStockQuery, [total_pcs, totalKg, masterItemCode]);

          try {
            // Insert stock history (DEBIT - stock out via sales invoice)
            await StockHistory.insertWithConnection(connection, {
              item_code: masterItemCode,
              transaction_type: 'DEBIT',
              invoice_type: 'SALES',
              invoice_number: invoiceData.invoice_number || null,
              party_name: salesPartyName,
              quantity_pcs: total_pcs,
              quantity_kg: totalKg,
              movement_date: invoiceData.invoice_date || new Date(),
              note: null,
              user_id: invoiceData.created_by || null
            });
          } catch (historyErr) {
            console.warn(`Stock history insert skipped for item ${masterItemCode}:`, historyErr.message);
          }
        } else {
          console.warn(`Create invoice: No master_items found for item_code '${item_code}'. Skipping master stock & stock_history.`);
        }

        let total_pcs_to_invoice = total_pcs;
        if (item_code && item_finish && total_pcs_to_invoice > 0) {
          const cleanFinish = String(item_finish).replace(/\s*\(Scrap:.*?\)\s*/gi, '').trim();
          const cleanItemCode = String(item_code).trim();
          const customerIdVal = String(invoiceData.customer_id || '').trim();
          const itemScrap = parseScrapValue(item.brass ?? item.scrap_lb ?? item.scrap);

          const salesOrders = await queryMatchingSalesOrders(connection, {
            rawCode: cleanItemCode,
            masterCode: masterItemCode,
            cleanFinish,
            customerIdVal,
            scrap: itemScrap,
            onlyOpen: true,
            forUpdate: true,
          });

          if (salesOrders && salesOrders.length > 0) {
            for (const order of salesOrders) {
              if (total_pcs_to_invoice <= 0) {
                break;
              }
              const available_in_this_order = parseFloat(order.quantity_pcs) || 0;
              const amount_to_subtract = Math.min(total_pcs_to_invoice, available_in_this_order);
              const newRemaining = Math.max(0, available_in_this_order - amount_to_subtract);
              const initialQty = order.initial_qty == null ? available_in_this_order : parseFloat(order.initial_qty) || 0;
              const newStatus = newRemaining <= 0 ? 'Invoiced' : (newRemaining < initialQty ? 'Partial' : 'Uninvoiced');

              await connection.query(
                'UPDATE sales_orders SET quantity_pcs = ?, invoice_status = ? WHERE id = ?',
                [newRemaining, newStatus, order.id]
              );
              total_pcs_to_invoice -= amount_to_subtract;
            }
            // If invoiced quantity exceeds total ordered quantity, mark matched SOs as 'over_invoiced'
            // (do NOT throw an error — over-invoicing is allowed)
            if (total_pcs_to_invoice > 0) {
              const matchedOrderIds = salesOrders.map((o) => o.id).filter(Boolean);
              if (matchedOrderIds.length > 0) {
                await connection.query(
                  `UPDATE sales_orders SET invoice_status = 'over_invoiced' WHERE id IN (?)`,
                  [matchedOrderIds]
                );
              }
            }
          }
        }
      }

      // 6. Deterministically recalculate customer total_amount, no_1, no_2 & FIFO remaining_amount
      const { customer_id } = invoiceData;
      if (customer_id) {
        await recalculateCustomerBalances(customer_id, connection);
      }

      await connection.commit();
      return { id: newInvoiceId, ...invoiceData };

    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  findById: async (id) => {
    await Invoice.initColumns();
    const [rows] = await db.query('SELECT * FROM invoices WHERE id = ?', [id]);
    return rows.length > 0 ? rows[0] : null;
  },

  findAll: async () => {
    await Invoice.initColumns();
    const invoicesQuery = 'SELECT * FROM invoices ORDER BY invoice_date DESC, id DESC';
    const [invoices] = await db.query(invoicesQuery);

    for (const invoice of invoices) {
      const itemsQuery = 'SELECT * FROM invoice_items WHERE invoice_id = ?';
      const [items] = await db.query(itemsQuery, [invoice.id]);
      invoice.items = items;

      let totalNetKg = 0;
      if (items && items.length > 0) {
        totalNetKg = items.reduce((sum, item) => {
          return sum + (parseFloat(item.net_kg) || 0);
        }, 0);
      }
      invoice.total_net_kg = totalNetKg;

      const cartonsQuery = 'SELECT * FROM shipping_cartons WHERE invoice_id = ?';
      const [cartons] = await db.query(cartonsQuery, [invoice.id]);
      invoice.cartons = cartons;
    }
    return invoices;
  },

  // --- CHANGE: Replaced the old simple update function with this advanced one ---
  update: async (id, invoiceData) => {
    await Invoice.initColumns();
    const { items = [], deleted_item_ids = [], cartons = undefined, ...mainInvoiceData } = invoiceData;
    const connection = await db.getConnection();

    try {
      await connection.beginTransaction();

      const toNum = (v) => {
        const n = parseFloat(v);
        return Number.isFinite(n) ? n : 0;
      };

      const buildAgg = async (lineItems) => {
        const stock = {};
        const orders = {};
        const orderMeta = {};

        for (const line of lineItems) {
          const itemCode = String(line.item_code || '').trim();
          if (!itemCode) continue;

          const pcs = toNum(line.total_pcs);
          const kg = toNum(line.net_kg);
          const rawFinish = String(line.item_finish || '');
          const cleanFinish = rawFinish.replace(/\s*\(Scrap:.*?\)\s*/gi, '').trim();

          if (!stock[itemCode]) {
            stock[itemCode] = { pcs: 0, kg: 0 };
          }
          stock[itemCode].pcs += pcs;
          stock[itemCode].kg += kg;

          if (cleanFinish && pcs !== 0) {
            const masterCode = (await resolveMasterItemCode(connection, itemCode)) || itemCode;
            const scrapVal = parseScrapValue((line.brass ?? line.scrap_lb ?? line.scrap) ?? 0);
            const scrapKey = buildScrapKey(scrapVal);
            const key = `${masterCode}|||${cleanFinish.toLowerCase()}|||${scrapKey}`;
            orders[key] = (orders[key] || 0) + pcs;
            if (!orderMeta[key]) {
              orderMeta[key] = { rawCode: itemCode, masterCode, cleanFinish, scrap: scrapVal };
            }
          }
        }

        return { stock, orders, orderMeta };
      };

      const [invoiceRows] = await connection.query(
        'SELECT id, invoice_number, invoice_date, customer_id, grand_total, reference_no_1, reference_no_2 FROM invoices WHERE id = ? LIMIT 1 FOR UPDATE',
        [id]
      );
      if (invoiceRows.length === 0) {
        await connection.rollback();
        return { success: false, message: 'Invoice not found' };
      }
      const invoice = invoiceRows[0];

      const [existingItems] = await connection.query(
        'SELECT * FROM invoice_items WHERE invoice_id = ? FOR UPDATE',
        [id]
      );

      const existingById = new Map(existingItems.map((row) => [String(row.id), row]));
      const deletedIds = new Set((deleted_item_ids || []).map((x) => String(x)));

      for (const delId of deletedIds) {
        existingById.delete(delId);
      }

      let newCounter = 1;
      for (const item of items) {
        if (item.id) {
          const key = String(item.id);
          if (!existingById.has(key)) {
            throw new Error(`Invoice item with id ${item.id} not found for this invoice.`);
          }
          const oldRow = existingById.get(key);
          existingById.set(key, { ...oldRow, ...item });
        } else {
          existingById.set(`new-${newCounter++}`, { ...item });
        }
      }

      const finalItems = Array.from(existingById.values());

      const oldAgg = await buildAgg(existingItems);
      const newAgg = await buildAgg(finalItems);

      // 1) Adjust sales_orders by delta (new - old)
      const orderKeys = new Set([...Object.keys(oldAgg.orders), ...Object.keys(newAgg.orders)]);
      for (const key of orderKeys) {
        const oldPcs = oldAgg.orders[key] || 0;
        const newPcs = newAgg.orders[key] || 0;
        const deltaPcs = newPcs - oldPcs;
        if (deltaPcs === 0) continue;

        const meta = newAgg.orderMeta[key] || oldAgg.orderMeta[key];
        const [fallbackCode, fallbackFinish] = key.split('|||');
        const itemCode = meta?.rawCode || fallbackCode;
        const masterItemCode = meta?.masterCode || (await resolveMasterItemCode(connection, itemCode));
        const cleanFinish = meta?.cleanFinish || fallbackFinish;
        const itemScrap = meta?.scrap !== undefined ? meta.scrap : null;

        if (deltaPcs > 0) {
          let remaining = deltaPcs;
          const cleanItemCode = String(itemCode).trim();
          const customerIdVal = String(invoice.customer_id || '').trim();

          const salesOrders = await queryMatchingSalesOrders(connection, {
            rawCode: cleanItemCode,
            masterCode: masterItemCode,
            cleanFinish,
            customerIdVal,
            scrap: itemScrap,
            onlyOpen: true,
            forUpdate: true,
          });

          for (const order of salesOrders) {
            if (remaining <= 0) break;
            const available = toNum(order.quantity_pcs);
            const deduct = Math.min(remaining, available);
            if (deduct <= 0) continue;

            const newRemaining = Math.max(0, available - deduct);
            const initialQty = order.initial_qty == null ? available : toNum(order.initial_qty);
            const newStatus = newRemaining <= 0 ? 'Invoiced' : (newRemaining < initialQty ? 'Partial' : 'Uninvoiced');

            await connection.query(
              'UPDATE sales_orders SET quantity_pcs = ?, invoice_status = ? WHERE id = ?',
              [newRemaining, newStatus, order.id]
            );
            remaining -= deduct;
          }

          if (remaining > 0) {
            if (invoiceData.allow_over_invoice) {
              const matchedOrderIds = salesOrders.map((o) => o.id).filter(Boolean);
              if (matchedOrderIds.length > 0) {
                await connection.query(
                  `UPDATE sales_orders SET invoice_status = 'over_invoiced' WHERE id IN (?)`,
                  [matchedOrderIds]
                );
              }
            } else {
              throw new Error(`Insufficient quantity in sales orders for item ${itemCode}. Short by ${remaining} pcs.`);
            }
          }
        } else {
          let remainingRestore = Math.abs(deltaPcs);
          const cleanItemCode = String(itemCode).trim();
          const customerIdVal = String(invoice.customer_id || '').trim();

          let salesOrders = await queryMatchingSalesOrders(connection, {
            rawCode: cleanItemCode,
            masterCode: masterItemCode,
            cleanFinish,
            customerIdVal,
            scrap: itemScrap,
            onlyOpen: false,
            forUpdate: true,
          });
          if (salesOrders.length === 0 && itemScrap !== null) {
            salesOrders = await queryMatchingSalesOrders(connection, {
              rawCode: cleanItemCode,
              masterCode: masterItemCode,
              cleanFinish,
              customerIdVal,
              scrap: null,
              onlyOpen: false,
              forUpdate: true,
            });
          }

          if (salesOrders.length === 0) {
            throw new Error(`Cannot restore quantity for item ${itemCode}: no matching sales orders found.`);
          }

          for (const order of salesOrders) {
            if (remainingRestore <= 0) break;

            const currentQty = toNum(order.quantity_pcs);
            const maxQty = order.initial_qty == null ? currentQty + remainingRestore : toNum(order.initial_qty);
            const canRestore = Math.max(maxQty - currentQty, 0);
            if (canRestore <= 0) continue;

            const addQty = Math.min(remainingRestore, canRestore);
            const newQty = currentQty + addQty;
            const newStatus = newQty >= maxQty ? 'Uninvoiced' : 'Partial';

            await connection.query(
              'UPDATE sales_orders SET quantity_pcs = ?, invoice_status = ? WHERE id = ?',
              [newQty, newStatus, order.id]
            );
            remainingRestore -= addQty;
          }

          // If restore qty exceeds the order cap, silently skip the remainder.
          // (Over-invoicing was already allowed on create — same logic applies on update)
        }
      }

      // 2) Adjust master stock by delta (new - old)
      const stockKeys = new Set([...Object.keys(oldAgg.stock), ...Object.keys(newAgg.stock)]);
      const toDateOnlyStr = (val) => {
        if (!val) return '';
        if (val instanceof Date && !isNaN(val.getTime())) {
          const y = val.getFullYear();
          const m = String(val.getMonth() + 1).padStart(2, '0');
          const d = String(val.getDate()).padStart(2, '0');
          return `${y}-${m}-${d}`;
        }
        return String(val).trim().split('T')[0].split(' ')[0];
      };

      const salesPartyName = await StockHistory.resolvePartyName(connection, {
        invoiceType: 'SALES',
        partyIdentifier: mainInvoiceData.customer_id || invoice.customer_id
      });

      const oldInvNum = String(invoice.invoice_number || '').trim();
      const newInvNum = String(mainInvoiceData.invoice_number || invoice.invoice_number || '').trim();
      const oldInvDateStr = toDateOnlyStr(invoice.invoice_date);
      const newInvDateStr = toDateOnlyStr(mainInvoiceData.invoice_date || invoice.invoice_date);
      const invMetaChanged =
        oldInvNum &&
        ((newInvNum && newInvNum !== oldInvNum) ||
          (newInvDateStr && newInvDateStr !== oldInvDateStr) ||
          Boolean(mainInvoiceData.customer_id && mainInvoiceData.customer_id !== invoice.customer_id));

      if (invMetaChanged && stockKeys.size > 0) {
        try {
          const masterCodeSet = new Set();
          for (const rawKey of stockKeys) {
            const resolved = await resolveMasterItemCode(connection, rawKey);
            masterCodeSet.add(resolved || rawKey);
          }
          const masterCodes = Array.from(masterCodeSet).filter(Boolean);
          if (masterCodes.length > 0) {
            const setPartySql = StockHistory.hasPartyColumn() ? ', party_name = ?' : '';
            const updateParams = [
              newInvNum || oldInvNum,
              mainInvoiceData.invoice_date || invoice.invoice_date,
              ...(StockHistory.hasPartyColumn() ? [salesPartyName] : []),
              oldInvNum,
              masterCodes,
            ];
            await connection.query(
              `UPDATE stock_history
               SET invoice_number = ?, movement_date = ?${setPartySql}
               WHERE invoice_type = 'SALES'
                 AND invoice_number = ?
                 AND item_code IN (?)`,
              updateParams
            );
          }
        } catch (syncErr) {
          console.warn('Stock history date/number sync skipped:', syncErr.message);
        }
      }

      for (const itemCode of stockKeys) {
        const oldStock = oldAgg.stock[itemCode] || { pcs: 0, kg: 0 };
        const newStock = newAgg.stock[itemCode] || { pcs: 0, kg: 0 };

        const deltaPcs = newStock.pcs - oldStock.pcs;
        const deltaKg = newStock.kg - oldStock.kg;

        if (deltaPcs === 0 && deltaKg === 0) continue;

        const masterItemCode = await resolveMasterItemCode(connection, itemCode);
        if (masterItemCode) {
          await connection.query(
            `UPDATE master_items
             SET stock_quantity = stock_quantity - ?,
                 stock_kg = COALESCE(stock_kg, 0) - ?
             WHERE item_code = ?`,
            [deltaPcs, deltaKg, masterItemCode]
          );

          const qtyPcs = Math.abs(deltaPcs);
          const qtyKg = Math.abs(deltaKg);
          const transactionType = (deltaPcs > 0 || (deltaPcs === 0 && deltaKg > 0)) ? 'DEBIT' : 'CREDIT';

          try {
            await StockHistory.insertWithConnection(connection, {
              item_code: masterItemCode,
              transaction_type: transactionType,
              invoice_type: 'SALES',
              invoice_number: mainInvoiceData.invoice_number || invoice.invoice_number || null,
              party_name: salesPartyName,
              quantity_pcs: qtyPcs,
              quantity_kg: qtyKg,
              movement_date: mainInvoiceData.invoice_date || invoice.invoice_date || new Date(),
              note: 'Invoice update stock adjustment',
              user_id: mainInvoiceData.updated_by || null
            });
          } catch (historyErr) {
            console.warn(`Stock history update insert skipped for item ${masterItemCode}:`, historyErr.message);
          }
        } else {
          console.warn(`Update invoice: No master_items found for item_code '${itemCode}'. Skipping master stock & stock_history.`);
        }
      }

      // 2.1) Adjust Box, Shrink, and LD inventory by delta (new - old)
      const oldBoxCounts = {};
      const oldShrinkCounts = {};
      const oldLdCounts = {};
      for (const item of existingItems) {
        const bName = item.box_name;
        const sName = item.shrink_name;
        const lName = item.ld_name;
        const bQty = parseFloat(item.total_boxes || item.total_box || item.totalBox) || 0;
        const extraPcs = parseFloat(item.extra_pcs || item.extraPcs) || 0;
        const boxesNeeded = bQty + (extraPcs > 0 ? 1 : 0);
        const pcsQty = parseFloat(item.total_pcs || item.totalPcs || ((parseFloat(item.pcs_per_box) || 0) * bQty + extraPcs)) || 0;

        if (bName && boxesNeeded > 0) {
          oldBoxCounts[bName] = (oldBoxCounts[bName] || 0) + boxesNeeded;
        }
        if (sName && boxesNeeded > 0) {
          oldShrinkCounts[sName] = (oldShrinkCounts[sName] || 0) + boxesNeeded;
        }
        if (lName && pcsQty > 0) {
          oldLdCounts[lName] = (oldLdCounts[lName] || 0) + pcsQty;
        }
      }

      const newBoxCounts = {};
      const newShrinkCounts = {};
      const newLdCounts = {};
      for (const item of finalItems) {
        const bName = item.box_name;
        const sName = item.shrink_name;
        const lName = item.ld_name;
        const bQty = parseFloat(item.total_boxes || item.total_box || item.totalBox) || 0;
        const extraPcs = parseFloat(item.extra_pcs || item.extraPcs) || 0;
        const boxesNeeded = bQty + (extraPcs > 0 ? 1 : 0);
        const pcsQty = parseFloat(item.total_pcs || item.totalPcs || ((parseFloat(item.pcs_per_box) || 0) * bQty + extraPcs)) || 0;

        if (bName && boxesNeeded > 0) {
          newBoxCounts[bName] = (newBoxCounts[bName] || 0) + boxesNeeded;
        }
        if (sName && boxesNeeded > 0) {
          newShrinkCounts[sName] = (newShrinkCounts[sName] || 0) + boxesNeeded;
        }
        if (lName && pcsQty > 0) {
          newLdCounts[lName] = (newLdCounts[lName] || 0) + pcsQty;
        }
      }

      const allBoxNames = new Set([...Object.keys(oldBoxCounts), ...Object.keys(newBoxCounts)]);
      for (const bName of allBoxNames) {
        const oldQty = oldBoxCounts[bName] || 0;
        const newQty = newBoxCounts[bName] || 0;
        const delta = newQty - oldQty;
        if (delta !== 0) {
          const updateBoxQuery = `
            UPDATE box_inventory 
            SET box_quantity = box_quantity - ? 
            WHERE box_name = ?
          `;
          await connection.query(updateBoxQuery, [delta, bName]);
        }
      }

      const allShrinkNames = new Set([...Object.keys(oldShrinkCounts), ...Object.keys(newShrinkCounts)]);
      for (const sName of allShrinkNames) {
        const oldQty = oldShrinkCounts[sName] || 0;
        const newQty = newShrinkCounts[sName] || 0;
        const delta = newQty - oldQty;
        if (delta !== 0) {
          const updateShrinkQuery = `
            UPDATE shrink_inventory 
            SET shrink_quantity = shrink_quantity - (? * COALESCE(shrink_wt, 0)) 
            WHERE shrink_name = ?
          `;
          await connection.query(updateShrinkQuery, [delta, sName]);
        }
      }

      const allLdNames = new Set([...Object.keys(oldLdCounts), ...Object.keys(newLdCounts)]);
      for (const lName of allLdNames) {
        const oldQty = oldLdCounts[lName] || 0;
        const newQty = newLdCounts[lName] || 0;
        const delta = newQty - oldQty;
        if (delta !== 0) {
          const updateLdQuery = `
            UPDATE ld_inventory 
            SET ld_quantity = ld_quantity - (? * COALESCE(ld_wt, 0)) 
            WHERE ld_name = ?
          `;
          await connection.query(updateLdQuery, [delta, lName]);
        }
      }

      // 2.2) Adjust Carton inventory and update shipping_cartons
      if (Array.isArray(cartons)) {
        const [oldCartons] = await connection.query(
          'SELECT carton_number FROM shipping_cartons WHERE invoice_id = ? FOR UPDATE',
          [id]
        );

        const oldCartonCounts = {};
        for (const carton of oldCartons) {
          if (carton.carton_number) {
            oldCartonCounts[carton.carton_number] = (oldCartonCounts[carton.carton_number] || 0) + 1;
          }
        }

        const newCartonCounts = {};
        for (const carton of cartons) {
          if (carton.carton_number) {
            newCartonCounts[carton.carton_number] = (newCartonCounts[carton.carton_number] || 0) + 1;
          }
        }

        const allCartonNames = new Set([...Object.keys(oldCartonCounts), ...Object.keys(newCartonCounts)]);
        for (const cName of allCartonNames) {
          const oldCount = oldCartonCounts[cName] || 0;
          const newCount = newCartonCounts[cName] || 0;
          const delta = newCount - oldCount;
          if (delta !== 0) {
            await connection.query(
              'UPDATE carton_inventory SET carton_quantity = carton_quantity - ? WHERE carton_name = ?',
              [delta, cName]
            );
          }
        }

        // Delete old shipping_cartons for this invoice and insert new ones
        await connection.query('DELETE FROM shipping_cartons WHERE invoice_id = ?', [id]);

        if (cartons.length > 0) {
          const cartonFields = ['invoice_id', 'carton_number', 'carton_weight', 'weight_per_ctn'];
          const cartonQuery = `INSERT INTO shipping_cartons (${cartonFields.join(', ')}) VALUES ?`;
          const cartonValues = cartons.map((c) => [
            id,
            c.carton_number || null,
            parseFloat(c.carton_weight) || 0,
            parseFloat(c.weight_per_ctn) || 0
          ]);
          await connection.query(cartonQuery, [cartonValues]);
        }
      }

      // Step 3: Update the main invoice details
      const validInvoiceColumns = [
        'invoice_number', 'invoice_date', 'customer_id',
        'reference_no_1', 'reference_no_2', 'sub_total',
        'gst_amount', 'other_charge', 'other_charge_amount',
        'grand_total', 'remaining_amount', 'tr_number', 'lr_number',
        'is_wa', 'is_dispatched', 'is_okay', 'is_gst', 'is_freight', 'is_note',
        'invoice_note', 'attachment_url'
      ];

      const updateData = {};
      for (const col of validInvoiceColumns) {
        if (Object.prototype.hasOwnProperty.call(mainInvoiceData, col)) {
          updateData[col] = mainInvoiceData[col];
        }
      }

      const flagFields = ['is_wa', 'is_dispatched', 'is_okay', 'is_gst', 'is_freight', 'is_note'];
      for (const flagField of flagFields) {
        if (Object.prototype.hasOwnProperty.call(updateData, flagField)) {
          const v = updateData[flagField];
          updateData[flagField] = (v === true || v === 1 || v === '1' || v === 'true') ? 1 : 0;
        }
      }

      if (Object.prototype.hasOwnProperty.call(updateData, 'invoice_note')) {
        const trimmedNote =
          updateData.invoice_note !== null && updateData.invoice_note !== undefined
            ? String(updateData.invoice_note).trim()
            : '';
        updateData.invoice_note = trimmedNote || null;
        updateData.is_note = trimmedNote ? 1 : 0;
      }

      // If grand_total changed, adjust remaining_amount accordingly
      if (updateData.grand_total !== undefined && updateData.grand_total !== null) {
        const oldGrandTotal = toNum(invoice.grand_total);
        const newGrandTotal = toNum(updateData.grand_total);
        const grandTotalDelta = newGrandTotal - oldGrandTotal;
        if (grandTotalDelta !== 0) {
          const currentRemaining = invoice.remaining_amount !== null && invoice.remaining_amount !== undefined
            ? toNum(invoice.remaining_amount)
            : oldGrandTotal;
          updateData.remaining_amount = Math.max(0, currentRemaining + grandTotalDelta);
        }
      }

      if (Object.keys(updateData).length > 0) {
        // Sanitize: convert empty strings to null for decimal/numeric columns
        // so MySQL doesn't throw "Incorrect decimal value: ''"
        const decimalFields = [
          'reference_no_1', 'reference_no_2', 'sub_total', 'gst_amount',
          'other_charge_amount', 'grand_total', 'remaining_amount'
        ];
        for (const field of decimalFields) {
          if (Object.prototype.hasOwnProperty.call(updateData, field)) {
            const val = updateData[field];
            if (val === '' || val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) {
              updateData[field] = null;
            } else {
              const num = parseFloat(val);
              updateData[field] = isNaN(num) ? null : num;
            }
          }
        }
        if (updateData.tr_number !== undefined && updateData.tr_number !== null) {
          updateData.tr_number = String(updateData.tr_number).substring(0, 255);
        }
        if (updateData.lr_number !== undefined && updateData.lr_number !== null) {
          updateData.lr_number = String(updateData.lr_number).substring(0, 255);
        }
        const setClause = Object.keys(updateData).map(key => `${key} = ?`).join(', ');
        const values = [...Object.values(updateData), id];
        await connection.query(`UPDATE invoices SET ${setClause} WHERE id = ?`, values);
      }

      // Step 4: Delete any line items the user removed
      if (deleted_item_ids && deleted_item_ids.length > 0) {
        const deleteQuery = 'DELETE FROM invoice_items WHERE id IN (?) AND invoice_id = ?';
        await connection.query(deleteQuery, [deleted_item_ids, id]);
      }

      // Step 5: Update existing items or insert new ones
      for (const item of items) {
        if (item.id) {
          const { id: itemId, ...itemData } = item;
          await connection.query('UPDATE invoice_items SET ? WHERE id = ? AND invoice_id = ?', [itemData, itemId, id]);
        } else {
          const itemData = { ...item, invoice_id: id };
          await connection.query('INSERT INTO invoice_items SET ?', itemData);
        }
      }

      // Step 6: Deterministically recalculate affected customer balances (total_amount, no_1, no_2 & FIFO remaining_amount)
      if (invoice.customer_id) {
        await recalculateCustomerBalances(invoice.customer_id, connection);
      }
      if (mainInvoiceData.customer_id && mainInvoiceData.customer_id !== invoice.customer_id) {
        await recalculateCustomerBalances(mainInvoiceData.customer_id, connection);
      }

      await connection.commit();
      return { success: true, message: 'Invoice updated successfully.' };

    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  delete: async (id) => {
    // Unchanged
    const query = 'DELETE FROM invoices WHERE id = ?';
    const [result] = await db.query(query, [id]);
    return result.affectedRows;
  },

  undoInvoice: async (id, undoByUserId = null, undoReason = null, existingConnection = null) => {
    if (!existingConnection) {
      await StockHistory.ensurePartyColumn();
    }
    const connection = existingConnection || await db.getConnection();
    const shouldManageTransaction = !existingConnection;
    try {
      if (shouldManageTransaction) {
        await connection.beginTransaction();
      }

      const [invoiceRows] = await connection.query(
        `SELECT id, invoice_number, invoice_date, customer_id, reference_no_1, reference_no_2, grand_total
         FROM invoices WHERE id = ? LIMIT 1 FOR UPDATE`,
        [id]
      );

      if (invoiceRows.length === 0) {
        if (shouldManageTransaction) await connection.rollback();
        return { success: false, message: 'Invoice not found' };
      }

      const invoice = invoiceRows[0];

      const [items] = await connection.query(
        `SELECT item_code, item_finish, total_pcs, net_kg, box_name, shrink_name, ld_name, total_boxes, extra_pcs
         FROM invoice_items WHERE invoice_id = ? FOR UPDATE`,
        [id]
      );

      const [cartons] = await connection.query(
        `SELECT carton_number FROM shipping_cartons WHERE invoice_id = ? FOR UPDATE`,
        [id]
      );

      // 1) Reverse carton inventory
      const cartonCounts = {};
      for (const carton of cartons) {
        if (!carton.carton_number) continue;
        cartonCounts[carton.carton_number] = (cartonCounts[carton.carton_number] || 0) + 1;
      }
      for (const cartonName of Object.keys(cartonCounts)) {
        await connection.query(
          'UPDATE carton_inventory SET carton_quantity = carton_quantity + ? WHERE carton_name = ?',
          [cartonCounts[cartonName], cartonName]
        );
      }

      // 1.1) Reverse packaging inventory (box, shrink, ld)
      const boxCounts = {};
      const shrinkCounts = {};
      const ldCounts = {};
      for (const item of items) {
        const boxName = item.box_name;
        const shrinkName = item.shrink_name;
        const ldName = item.ld_name;
        const totalBoxes = parseFloat(item.total_boxes) || 0;
        const extraPcs = parseFloat(item.extra_pcs) || 0;
        const totalPcs = parseFloat(item.total_pcs) || 0;

        const boxesNeeded = totalBoxes + (extraPcs > 0 ? 1 : 0);
        if (boxName && boxesNeeded > 0) {
          boxCounts[boxName] = (boxCounts[boxName] || 0) + boxesNeeded;
        }
        if (shrinkName && boxesNeeded > 0) {
          shrinkCounts[shrinkName] = (shrinkCounts[shrinkName] || 0) + boxesNeeded;
        }
        if (ldName && totalPcs > 0) {
          ldCounts[ldName] = (ldCounts[ldName] || 0) + totalPcs;
        }
      }

      for (const boxName of Object.keys(boxCounts)) {
        await connection.query(
          'UPDATE box_inventory SET box_quantity = box_quantity + ? WHERE box_name = ?',
          [boxCounts[boxName], boxName]
        );
      }
      for (const shrinkName of Object.keys(shrinkCounts)) {
        await connection.query(
          'UPDATE shrink_inventory SET shrink_quantity = shrink_quantity + (? * COALESCE(shrink_wt, 0)) WHERE shrink_name = ?',
          [shrinkCounts[shrinkName], shrinkName]
        );
      }
      for (const ldName of Object.keys(ldCounts)) {
        await connection.query(
          'UPDATE ld_inventory SET ld_quantity = ld_quantity + (? * COALESCE(ld_wt, 0)) WHERE ld_name = ?',
          [ldCounts[ldName], ldName]
        );
      }

      // 2) Reverse stock + stock history + sales_orders quantity
      for (const item of items) {
        const itemCode = item.item_code;
        const itemFinish = item.item_finish;
        const totalPcs = parseFloat(item.total_pcs) || 0;
        const totalKg = parseFloat(item.net_kg) || 0;

        if (!itemCode || totalPcs <= 0) continue;

        // Resolve valid master item code (safely maps composite or customer-specific item codes)
        const masterItemCode = await resolveMasterItemCode(connection, itemCode);

        if (masterItemCode) {
          await connection.query(
            `UPDATE master_items
             SET stock_quantity = stock_quantity + ?,
                 stock_kg = COALESCE(stock_kg, 0) + ?
             WHERE item_code = ?`,
            [totalPcs, totalKg, masterItemCode]
          );

          try {
            const undoPartyName = await StockHistory.resolvePartyName(connection, {
              invoiceType: 'SALES',
              partyIdentifier: invoice.customer_id
            });
            await StockHistory.insertWithConnection(connection, {
              item_code: masterItemCode,
              transaction_type: 'CREDIT',
              invoice_type: 'SALES',
              invoice_number: invoice.invoice_number || null,
              party_name: undoPartyName,
              quantity_pcs: totalPcs,
              quantity_kg: totalKg,
              movement_date: new Date(),
              note: undoReason || `Undo invoice ${invoice.invoice_number || id}`,
              user_id: undoByUserId || null
            });
          } catch (historyErr) {
            console.warn(`Stock history undo insert skipped for item ${masterItemCode}:`, historyErr.message);
          }
        } else {
          console.warn(`Undo invoice: No matching master_items found for item_code '${itemCode}'. Skipping master stock & stock_history.`);
        }

        if (itemFinish) {
          const cleanFinish = String(itemFinish).replace(/\s*\(Scrap:.*?\)\s*/gi, '').trim();
          const cleanItemCode = String(itemCode).trim();
          const customerIdVal = String(invoice.customer_id || '').trim();
          const itemScrap = parseScrapValue(item.brass ?? item.scrap_lb ?? item.scrap);

          let remainingRestore = totalPcs;
          let salesOrders = await queryMatchingSalesOrders(connection, {
            rawCode: cleanItemCode,
            masterCode: masterItemCode,
            cleanFinish,
            altFinish: itemFinish,
            customerIdVal,
            scrap: itemScrap,
            onlyOpen: false,
            forUpdate: true,
          });
          if (salesOrders.length === 0 && itemScrap !== null) {
            salesOrders = await queryMatchingSalesOrders(connection, {
              rawCode: cleanItemCode,
              masterCode: masterItemCode,
              cleanFinish,
              altFinish: itemFinish,
              customerIdVal,
              scrap: null,
              onlyOpen: false,
              forUpdate: true,
            });
          }

          for (const order of salesOrders) {
            if (remainingRestore <= 0) break;

            const currentQty = parseFloat(order.quantity_pcs) || 0;
            const initialQtyRaw = order.initial_qty;
            const maxQty = initialQtyRaw == null ? currentQty + remainingRestore : parseFloat(initialQtyRaw) || 0;
            const canRestore = Math.max(maxQty - currentQty, 0);
            if (canRestore <= 0) continue;

            const addQty = Math.min(remainingRestore, canRestore);
            const newQty = currentQty + addQty;
            const newStatus = newQty >= maxQty ? 'Uninvoiced' : 'Partial';

            await connection.query(
              'UPDATE sales_orders SET quantity_pcs = ?, invoice_status = ? WHERE id = ?',
              [newQty, newStatus, order.id]
            );
            remainingRestore -= addQty;
          }
        }
      }

      // 3) Hard delete invoice row (children auto-delete via FK)
      await connection.query('DELETE FROM invoice_items WHERE invoice_id = ?', [id]);
      const [deleteResult] = await connection.query('DELETE FROM invoices WHERE id = ?', [id]);

      // 4) Deterministically recalculate customer totals & remaining_amount FIFO
      if (invoice.customer_id) {
        await recalculateCustomerBalances(invoice.customer_id, connection);
      }

      if (shouldManageTransaction) {
        await connection.commit();
      }

      return {
        success: true,
        deletedCount: deleteResult.affectedRows,
        reversedItems: items.length,
        reversedCartons: cartons.length,
        invoice_number: invoice.invoice_number
      };
    } catch (error) {
      if (shouldManageTransaction) {
        await connection.rollback();
      }
      throw error;
    } finally {
      if (shouldManageTransaction) {
        connection.release();
      }
    }
  },

  getInvoiceSummary: async () => {
    await Invoice.initColumns();
    const currentDate = new Date();
    const query = `
      SELECT 
        i.id, i.invoice_number AS invoiceNo, i.invoice_date, i.customer_id,
        i.reference_no_1 AS No1, i.reference_no_2 AS No2, cd.credit_period,
        i.remaining_amount, i.is_wa, i.is_dispatched, i.is_okay, i.is_gst, i.is_freight, i.is_note,
        i.invoice_note, i.attachment_url
      FROM invoices i
      LEFT JOIN contacts c ON i.customer_id = c.code
      LEFT JOIN customer_details cd ON c.id = cd.contact_id
      ORDER BY i.invoice_date DESC, i.id DESC
    `;
    const [rows] = await db.query(query);
    return rows.map(row => {
      const invoiceDate = new Date(row.invoice_date);
      const diffTime = currentDate - invoiceDate;
      const daysElapsed = Math.floor(diffTime / (1000 * 60 * 60 * 24));
      let creditDays = 0;
      if (row.credit_period) {
        const match = row.credit_period.match(/\d+/);
        creditDays = match ? parseInt(match[0]) : 0;
      }
      const daysLeft = creditDays - daysElapsed;
      const daysOverdue = daysLeft < 0 ? Math.abs(daysLeft) : 0;
      let status = 'PENDING';
      if (daysOverdue > 0) {
        status = 'OVERDUE';
      }
      const parseNumber = (val) => {
        const num = parseFloat(val);
        return isNaN(num) ? 0 : num;
      };
      return {
        id: row.id, invoiceNo: row.invoiceNo, cutomer_id: row.customer_id, daysElapsed,
        creditDays, daysLeft: daysLeft >= 0 ? daysLeft : 0, daysOverdue, status,
        No1: row.No1 || 0, No2: row.No2 || 0, No1_plus_No2: parseNumber(row.No1) + parseNumber(row.No2),
        remaining_amount: parseNumber(row.remaining_amount),
        is_wa: Boolean(row.is_wa),
        is_dispatched: Boolean(row.is_dispatched),
        is_okay: Boolean(row.is_okay),
        is_gst: Boolean(row.is_gst),
        is_freight: Boolean(row.is_freight),
        is_note: Boolean(row.is_note) || Boolean(String(row.invoice_note || '').trim()),
        invoice_note: row.invoice_note || '',
        attachment_url: row.attachment_url || null
      };
    });
  },

  // Paginated invoice summary with search
  getInvoiceSummaryPaginated: async ({ page = 1, limit = 10, search = '' }) => {
    await Invoice.initColumns();
    const currentDate = new Date();
    const isAll = limit === 'all' || Number(limit) >= 100000;
    const numLimit = isAll ? 1000000 : (parseInt(limit, 10) || 10);
    const numPage = isAll ? 1 : (parseInt(page, 10) || 1);
    const offset = (numPage - 1) * numLimit;

    let whereConditions = [];
    let queryParams = [];

    if (search && search.trim()) {
      const terms = search.trim().split(/\s+/).filter(t => t.length > 0);
      if (terms.length > 0) {
        const termConditions = terms.map(term => {
          const pattern = `%${term}%`;
          const directFields = [
            'i.invoice_number',
            'i.customer_id',
            'c.contact_name',
            'c.code',
            "DATE_FORMAT(i.invoice_date, '%d-%m-%Y')",
            "DATE_FORMAT(i.invoice_date, '%d-%m-%y')",
            "DATE_FORMAT(i.invoice_date, '%d/%m/%Y')",
            "DATE_FORMAT(i.invoice_date, '%d/%m/%y')",
            "DATE_FORMAT(i.invoice_date, '%Y-%m-%d')",
            "DATE_FORMAT(i.invoice_date, '%d-%m')",
            "DATE_FORMAT(i.invoice_date, '%d/%m')",
            "CAST(i.invoice_date AS CHAR)",
            "CAST(i.grand_total AS CHAR)",
            "CAST(i.sub_total AS CHAR)",
            "CAST(i.remaining_amount AS CHAR)",
            "CAST(i.reference_no_1 AS CHAR)",
            "CAST(i.reference_no_2 AS CHAR)",
            "CAST(COALESCE(i.reference_no_1, 0) + COALESCE(i.reference_no_2, 0) AS CHAR)",
            "i.tr_number",
            "i.lr_number"
          ];

          directFields.forEach(() => {
            queryParams.push(pattern);
          });

          // 7 item fields in EXISTS subquery
          for (let k = 0; k < 7; k++) {
            queryParams.push(pattern);
          }

          const directConditions = directFields.map(f => `${f} LIKE ?`).join(' OR ');

          return `(
            ${directConditions}
            OR EXISTS (
              SELECT 1 FROM invoice_items ii
              WHERE ii.invoice_id = i.id
              AND (
                ii.item_code LIKE ?
                OR ii.item_description LIKE ?
                OR ii.item_finish LIKE ?
                OR CAST(ii.pcs_rate AS CHAR) LIKE ?
                OR CAST(ii.rate_kg AS CHAR) LIKE ?
                OR CAST(ii.total_rs AS CHAR) LIKE ?
                OR CAST(ii.total_pcs AS CHAR) LIKE ?
              )
            )
          )`;
        });

        whereConditions.push(`(${termConditions.join(' AND ')})`);
      }
    }

    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

    // Count query
    const countQuery = `
      SELECT COUNT(*) as total
      FROM invoices i
      LEFT JOIN contacts c ON i.customer_id = c.code
      LEFT JOIN customer_details cd ON c.id = cd.contact_id
      ${whereClause}
    `;
    const [countResult] = await db.query(countQuery, queryParams);
    const total = countResult[0].total;

    // Data query
    const dataQuery = `
      SELECT 
        i.id, i.invoice_number AS invoiceNo, i.invoice_date, i.customer_id,
        c.contact_name, i.grand_total, i.sub_total,
        i.reference_no_1 AS No1, i.reference_no_2 AS No2, cd.credit_period,
        i.remaining_amount, i.is_wa, i.is_dispatched, i.is_okay, i.is_gst, i.is_freight, i.is_note,
        i.invoice_note, i.attachment_url
      FROM invoices i
      LEFT JOIN contacts c ON i.customer_id = c.code
      LEFT JOIN customer_details cd ON c.id = cd.contact_id
      ${whereClause}
      ORDER BY i.invoice_date DESC, i.id DESC
      LIMIT ? OFFSET ?
    `;
    const [rows] = await db.query(dataQuery, [...queryParams, numLimit, offset]);

    const parseNumber = (val) => {
      const num = parseFloat(val);
      return isNaN(num) ? 0 : num;
    };

    const data = rows.map(row => {
      const invoiceDate = new Date(row.invoice_date);
      const diffTime = currentDate - invoiceDate;
      const daysElapsed = Math.floor(diffTime / (1000 * 60 * 60 * 24));
      let creditDays = 0;
      if (row.credit_period) {
        const match = row.credit_period.match(/\d+/);
        creditDays = match ? parseInt(match[0]) : 0;
      }
      const daysLeft = creditDays - daysElapsed;
      const daysOverdue = daysLeft < 0 ? Math.abs(daysLeft) : 0;
      let status = 'PENDING';
      if (daysOverdue > 0) {
        status = 'OVERDUE';
      }
      return {
        id: row.id,
        invoiceNo: row.invoiceNo,
        cutomer_id: row.customer_id,
        customer_id: row.customer_id,
        customer_name: row.contact_name || row.name || row.customer_id,
        invoice_date: row.invoice_date,
        date: row.invoice_date,
        grand_total: parseNumber(row.grand_total),
        sub_total: parseNumber(row.sub_total),
        daysElapsed,
        creditDays,
        daysLeft: daysLeft >= 0 ? daysLeft : 0,
        daysOverdue,
        status,
        No1: row.No1 || 0,
        No2: row.No2 || 0,
        No1_plus_No2: parseNumber(row.No1) + parseNumber(row.No2),
        remaining_amount: parseNumber(row.remaining_amount),
        is_wa: Boolean(row.is_wa),
        is_dispatched: Boolean(row.is_dispatched),
        is_okay: Boolean(row.is_okay),
        is_gst: Boolean(row.is_gst),
        is_freight: Boolean(row.is_freight),
        is_note: Boolean(row.is_note) || Boolean(String(row.invoice_note || '').trim()),
        invoice_note: row.invoice_note || '',
        attachment_url: row.attachment_url || null
      };
    });

    return {
      data,
      pagination: {
        page: numPage,
        limit: isAll ? total : numLimit,
        total,
        totalPages: isAll ? 1 : Math.ceil(total / numLimit)
      }
    };
  },

  checkSalesOrderAvailability: async ({ customer_id, invoice_id = null, items = [] }) => {
    const connection = await db.getConnection();
    try {
      const customerIdVal = String(customer_id || '').trim();
      const safeItems = Array.isArray(items) ? items : [];

      if (!customerIdVal || safeItems.length === 0) {
        return { has_shortage: false, shortages: [] };
      }

      const toNum = (v) => {
        const n = parseFloat(v);
        return isNaN(n) ? 0 : n;
      };

      const oldAgg = {};
      if (invoice_id) {
        const [existingItems] = await connection.query(
          'SELECT item_code, item_finish, total_pcs, brass FROM invoice_items WHERE invoice_id = ?',
          [invoice_id]
        );
        for (const row of existingItems) {
          const cleanCode = String(row.item_code || '').trim();
          const cleanFinish = String(row.item_finish || '').replace(/\s*\(Scrap:.*?\)\s*/gi, '').trim();
          const pcs = toNum(row.total_pcs);
          if (!cleanCode || !cleanFinish || pcs === 0) continue;
          const resolvedCode = (await resolveMasterItemCode(connection, cleanCode)) || cleanCode;
          const scrapKey = buildScrapKey(parseScrapValue(row.brass ?? 0));
          const key = `${resolvedCode}|||${cleanFinish.toLowerCase()}|||${scrapKey}`;
          oldAgg[key] = (oldAgg[key] || 0) + pcs;
        }
      }

      const newAgg = {};
      for (const line of safeItems) {
        const rawCode = String(line.item_code || line.itemCode || line.customer_code || line.customerCode || '').trim();
        const rawFinish = String(line.item_finish || line.itemFinish || line.finish || '');
        const cleanFinish = rawFinish.replace(/\s*\(Scrap:.*?\)\s*/gi, '').trim();
        const pcs = toNum(line.total_pcs ?? line.totalPcs);
        if (!rawCode || !cleanFinish || pcs <= 0) continue;

        const resolvedCode = (await resolveMasterItemCode(connection, rawCode)) || rawCode;
        const parsedScrap = parseScrapValue((line.brass ?? line.scrap_lb ?? line.scrap) ?? 0);
        const scrapKey = buildScrapKey(parsedScrap);
        const key = `${resolvedCode}|||${cleanFinish.toLowerCase()}|||${scrapKey}`;
        if (!newAgg[key]) {
          newAgg[key] = {
            rawCode,
            resolvedCode,
            cleanFinish,
            totalPcs: 0,
            scrap: parsedScrap,
          };
        }
        newAgg[key].totalPcs += pcs;
      }

      const shortages = [];
      for (const [key, info] of Object.entries(newAgg)) {
        const oldPcs = oldAgg[key] || 0;
        const requiredPcs = invoice_id ? Math.max(0, info.totalPcs - oldPcs) : info.totalPcs;
        if (requiredPcs <= 0) continue;

        const orders = await queryMatchingSalesOrders(connection, {
          rawCode: info.rawCode,
          masterCode: info.resolvedCode,
          cleanFinish: info.cleanFinish,
          customerIdVal,
          scrap: info.scrap,
          onlyOpen: false,
          preferOpenFirst: true,
        });

        const formatOrder = (o) => {
          const rem = toNum(o.quantity_pcs);
          const init = o.initial_qty == null ? rem : toNum(o.initial_qty);
          return {
            ...o,
            initial_qty: init,
            quantity_pcs: rem,
            already_invoiced: Math.max(0, init - rem),
          };
        };

        const openOrders = orders.filter((o) => toNum(o.quantity_pcs) > 0);
        const availableQty = openOrders.reduce((sum, o) => sum + toNum(o.quantity_pcs), 0);
        const firstOpenOrder = openOrders[0] || null;
        const firstOpenQty = firstOpenOrder ? toNum(firstOpenOrder.quantity_pcs) : 0;

        if (availableQty < requiredPcs) {
          const editableOrders = (openOrders.length > 0 ? openOrders : orders).map(formatOrder);

          shortages.push({
            issue_type: 'shortage',
            item_code: info.resolvedCode,
            raw_item_code: info.rawCode,
            item_finish: info.cleanFinish,
            scrap: info.scrap,
            customer_id: customerIdVal,
            si_total_qty: info.totalPcs,
            already_in_invoice_qty: oldPcs,
            required_qty: requiredPcs,
            available_qty: availableQty,
            active_order_available_qty: firstOpenQty,
            short_qty: Math.max(0, Number((requiredPcs - availableQty).toFixed(2))),
            matching_orders: editableOrders,
            active_order: firstOpenOrder ? formatOrder(firstOpenOrder) : null,
            next_orders: [],
          });
        } else if (openOrders.length > 1 && requiredPcs > firstOpenQty) {
          let spill = requiredPcs - firstOpenQty;
          const nextOrders = [];
          for (const nextOrd of openOrders.slice(1)) {
            if (spill <= 0) break;
            const nextRem = toNum(nextOrd.quantity_pcs);
            const willCut = Math.min(spill, nextRem);
            nextOrders.push({
              ...formatOrder(nextOrd),
              will_cut_qty: Number(willCut.toFixed(2)),
            });
            spill -= willCut;
          }

          const activeFormatted = formatOrder(firstOpenOrder);
          shortages.push({
            issue_type: 'multi_order_split',
            item_code: info.resolvedCode,
            raw_item_code: info.rawCode,
            item_finish: info.cleanFinish,
            scrap: info.scrap,
            customer_id: customerIdVal,
            si_total_qty: info.totalPcs,
            already_in_invoice_qty: oldPcs,
            required_qty: requiredPcs,
            available_qty: availableQty,
            active_order_available_qty: firstOpenQty,
            short_qty: Number((requiredPcs - firstOpenQty).toFixed(2)),
            matching_orders: [activeFormatted],
            active_order: activeFormatted,
            next_orders: nextOrders,
          });
        }
      }

      const hasTrueShortage = shortages.some((s) => s.issue_type === 'shortage');
      const hasMultiOrderSplit = shortages.some((s) => s.issue_type === 'multi_order_split');

      return {
        has_shortage: shortages.length > 0,
        has_true_shortage: hasTrueShortage,
        has_multi_order_split: hasMultiOrderSplit,
        shortages,
      };
    } finally {
      if (connection) connection.release();
    }
  },
  // Add this new function inside the Invoice object, for example, after getInvoiceSummary.

  getStatementByCustomerId: async (customerId) => {
    const connection = await db.getConnection();
    try {
      // Step 1: Get all invoices for the customer, with their overdue days
      const sqlQuery = `
        SELECT 
          customer_id,
          invoice_date AS data, 
          invoice_number,
          invoice_number AS description, 
          reference_no_1 AS no1,
          reference_no_2 AS no2,
          grand_total,
          remaining_amount AS remaining_balance,
          DATEDIFF(NOW(), invoice_date) AS overdue_days
        FROM 
          invoices
        WHERE 
          customer_id = ? 
        ORDER BY 
          invoice_date ASC
      `;

      const [invoiceRows] = await connection.query(sqlQuery, [customerId]);

      // Step 1b: Fetch Job Work rows linked to this customer (via contacts.id matched by code, id, or contact_name)
      let jobWorkRows = [];
      try {
        const [jwColRows] = await connection.query("SHOW COLUMNS FROM job_work LIKE 'customer_id'");
        if (Array.isArray(jwColRows) && jwColRows.length > 0) {
          const trimmedCid = String(customerId || '').trim();
          const numCid = parseInt(trimmedCid, 10);
          const [contactRows] = await connection.query(
            "SELECT id FROM contacts WHERE type = 'Customer' AND (code = ? OR contact_name = ? OR id = ?) LIMIT 1",
            [trimmedCid, trimmedCid, Number.isFinite(numCid) ? numCid : -1]
          );
          if (contactRows.length > 0) {
            const [jwRows] = await connection.query(
              `SELECT id, date, item_code, finish, description, avak_kg, no_of_peti, peti_wt, net_kg, rate_per_kg, total_rs, return_kg, return_peti, return_peti_wt, ghati, status
               FROM job_work
               WHERE customer_id = ?
               ORDER BY COALESCE(NULLIF(date, ''), '1970-01-01') ASC, id ASC`,
              [contactRows[0].id]
            );
            jobWorkRows = jwRows || [];
          }
        }
      } catch (jwErr) {
        console.warn('Could not load job_work rows for statement:', jwErr.message);
      }

      // Step 2: Create the aging summary object with all 6 fields
      const agingSummary = {
        "current_balance": 0,
        "overdue_1_30": 0,
        "overdue_31_60": 0,
        "overdue_61_90": 0,
        "overdue_90_plus": 0,
        "total_balance": 0
      };

      const parseNumber = (val) => {
        const num = parseFloat(val);
        return isNaN(num) ? 0 : num;
      };

      // Step 3: Loop through invoices to calculate all summary totals
      for (const invoice of invoiceRows) {
        const balance = parseNumber(invoice.remaining_balance);
        const days = parseInt(invoice.overdue_days, 10) || 0;

        // Add to the grand total every time
        agingSummary.total_balance += balance;

        // Sort into the correct bucket
        if (days <= 0) {
          agingSummary.current_balance += balance;
        } else if (days >= 1 && days <= 30) {
          agingSummary.overdue_1_30 += balance;
        } else if (days >= 31 && days <= 60) {
          agingSummary.overdue_31_60 += balance;
        } else if (days >= 61 && days <= 90) {
          agingSummary.overdue_61_90 += balance;
        } else if (days > 90) {
          agingSummary.overdue_90_plus += balance;
        }
      }

      // Return raw numeric values without rounding
      // Frontend will handle display formatting

      // Step 4: Return both the list, job work list, and the summary
      return {
        invoice_list: invoiceRows,
        job_work_list: jobWorkRows,
        aging_summary: agingSummary
      };

    } catch (error) {
      console.error("Error in getStatementByCustomerId:", error);
      throw error;
    } finally {
      if (connection) connection.release();
    }
  },
};

module.exports = Invoice;