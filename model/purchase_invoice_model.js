const db = require('../config/db');
const { recalculateSupplierPIBalances, recalculateSupplierKGBalances } = require('../utils/supplier_balance_helper');
const StockHistory = require('./stock_history_model');

let piPcsColumnsPromise = null;
const ensurePurchaseInvoicePcsColumns = async () => {
  if (!piPcsColumnsPromise) {
    piPcsColumnsPromise = (async () => {
      const statements = [
        'ALTER TABLE purchase_invoices ADD COLUMN is_pcs TINYINT(1) NOT NULL DEFAULT 0',
        'ALTER TABLE purchase_invoices ADD COLUMN is_wa TINYINT(1) NOT NULL DEFAULT 0',
        'ALTER TABLE purchase_invoice_items ADD COLUMN pcs_note VARCHAR(255) NULL',
        'ALTER TABLE purchase_invoice_items ADD COLUMN gst_option VARCHAR(20) NULL DEFAULT NULL',
        'ALTER TABLE purchase_invoice_items ADD COLUMN gst_amount DECIMAL(15,2) NULL DEFAULT 0.00',
        'ALTER TABLE purchase_invoice_items ADD COLUMN total_amount DECIMAL(15,2) NULL DEFAULT NULL',
        'ALTER TABLE purchase_invoice_items ADD COLUMN finish VARCHAR(100) NULL DEFAULT NULL',
      ];
      for (const sql of statements) {
        try {
          await db.query(sql);
        } catch (err) {
          if (err && err.code !== 'ER_DUP_FIELDNAME' && !String(err.message || '').includes('Duplicate column')) {
            console.warn('PI column init warning:', err.message);
          }
        }
      }

      // Ensure 3-decimal PI item columns are not truncated to DECIMAL(10,2)
      const precisionCols = ['stock_kg', 'kg_dzn', 'actual_dzn_wt', 'peti_wt'];
      for (const col of precisionCols) {
        try {
          const [colRows] = await db.query(
            `SELECT NUMERIC_SCALE
             FROM INFORMATION_SCHEMA.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE()
               AND TABLE_NAME = 'purchase_invoice_items'
               AND COLUMN_NAME = ?
             LIMIT 1`,
            [col]
          );
          const scale = Number(colRows?.[0]?.NUMERIC_SCALE ?? 0);
          if (colRows && colRows.length > 0 && scale < 6) {
            await db.query(
              `ALTER TABLE purchase_invoice_items MODIFY COLUMN ${col} DECIMAL(15,6) DEFAULT 0.000000`
            );
          }
        } catch (err) {
          console.warn(`PI precision upgrade warning for ${col}:`, err.message);
        }
      }

      // Ensure labour supports at least 2 decimal places in DB
      try {
        const [labourRows] = await db.query(
          `SELECT NUMERIC_SCALE
           FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE()
             AND TABLE_NAME = 'purchase_invoice_items'
             AND COLUMN_NAME = 'labour'
           LIMIT 1`
        );
        const labourScale = Number(labourRows?.[0]?.NUMERIC_SCALE ?? 0);
        if (labourRows && labourRows.length > 0 && labourScale < 2) {
          await db.query(
            'ALTER TABLE purchase_invoice_items MODIFY COLUMN labour DECIMAL(10,2) DEFAULT 0.00'
          );
        }
      } catch (err) {
        console.warn('PI labour precision check warning:', err.message);
      }
    })();
  }
  return piPcsColumnsPromise;
};

const VALID_GST_OPTIONS = new Set(['5%', '9%', '18%', '28%', 'Other']);

const computeLineItemGstAndTotal = ({ amount, gst_option, gst_amount }) => {
  const baseAmount = Number.isFinite(parseFloat(amount)) ? parseFloat(amount) : 0;
  const rawOpt = gst_option !== undefined && gst_option !== null ? String(gst_option).trim() : '';
  const matchedOpt = VALID_GST_OPTIONS.has(rawOpt)
    ? rawOpt
    : (rawOpt.toLowerCase() === 'other' ? 'Other' : '');

  let resolvedGstAmount = 0;
  let storedOption = null;

  if (matchedOpt === 'Other') {
    storedOption = 'Other';
    const customGst = parseFloat(gst_amount);
    resolvedGstAmount = Number.isFinite(customGst) ? parseFloat(customGst.toFixed(2)) : 0;
  } else if (matchedOpt.endsWith('%')) {
    storedOption = matchedOpt;
    const pct = parseFloat(matchedOpt) || 0;
    resolvedGstAmount = parseFloat(((baseAmount * pct) / 100).toFixed(2));
  }

  return {
    gst_option: storedOption,
    gst_amount: resolvedGstAmount,
    total_amount: Math.round(baseAmount + resolvedGstAmount),
  };
};

const cleanDelta = (val) => (Math.abs(val) < 1e-6 ? 0 : val);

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

const extractPurchaseItemStockMetrics = (row, isPcsInvoice) => {
  const itemCode = String(row.code || row.item_code || '').trim();
  const rawItemCode = String(row.item_code || row.code || '').trim();
  const pcs = parseFloat(row.total_psc ?? row.quantity_pcs ?? row.pcs) || 0;
  const kg = isPcsInvoice
    ? 0
    : (parseFloat(row.net_kg || row.total_kg || row.kg) || 0);
  const boxQty = pcs > 0 ? pcs : kg;
  const wtQty = isPcsInvoice ? 0 : (kg > 0 ? kg : pcs);
  return {
    itemCode,
    rawItemCode,
    finish: row.finish || '',
    description: row.description || '',
    pcs,
    kg,
    boxQty,
    wtQty,
  };
};

const aggregatePurchaseStock = (rows = [], isPcsInvoice = false) => {
  const byCode = new Map();
  const byInvTarget = new Map();

  for (const row of rows) {
    const m = extractPurchaseItemStockMetrics(row, isPcsInvoice);
    if (!m.itemCode || (m.pcs === 0 && m.kg === 0)) continue;

    if (!byCode.has(m.itemCode)) {
      byCode.set(m.itemCode, { pcs: 0, kg: 0, boxQty: 0, wtQty: 0 });
    }
    const agg = byCode.get(m.itemCode);
    agg.pcs += m.pcs;
    agg.kg += m.kg;
    agg.boxQty += m.boxQty;
    agg.wtQty += m.wtQty;

    const invKey = `${m.itemCode}|||${m.rawItemCode}`;
    if (!byInvTarget.has(invKey)) {
      byInvTarget.set(invKey, {
        itemCode: m.itemCode,
        rawItemCode: m.rawItemCode,
        finish: m.finish || null,
        description: m.description || null,
        pcs: 0,
        kg: 0,
      });
    }
    const invAgg = byInvTarget.get(invKey);
    invAgg.pcs += m.pcs;
    invAgg.kg += m.kg;
  }

  return { byCode, byInvTarget };
};

const applyPurchaseStockAdjustments = async (
  connection,
  {
    itemCode,
    deltaPcs,
    deltaKg,
    deltaBoxQty,
    deltaWtQty,
    invoiceNumber,
    partyName,
    movementDate,
    note,
    userId,
  }
) => {
  const pcsDelta = cleanDelta(deltaPcs);
  const kgDelta = cleanDelta(deltaKg);
  const boxDelta = cleanDelta(deltaBoxQty);
  const wtDelta = cleanDelta(deltaWtQty);

  if (pcsDelta !== 0 || kgDelta !== 0) {
    await connection.query(
      `UPDATE master_items
       SET stock_quantity = stock_quantity + ?,
           stock_kg       = COALESCE(stock_kg, 0) + ?
       WHERE item_code = ?`,
      [pcsDelta, kgDelta, itemCode]
    );

    try {
      const [mRows] = await connection.query(
        'SELECT item_code FROM master_items WHERE item_code = ? LIMIT 1',
        [itemCode]
      );
      if (mRows.length > 0) {
        const entries = [];
        const hasOppositeSigns =
          pcsDelta !== 0 &&
          kgDelta !== 0 &&
          ((pcsDelta > 0 && kgDelta < 0) || (pcsDelta < 0 && kgDelta > 0));

        if (hasOppositeSigns) {
          entries.push({
            transaction_type: pcsDelta > 0 ? 'CREDIT' : 'DEBIT',
            quantity_pcs: Math.abs(pcsDelta),
            quantity_kg: 0,
          });
          entries.push({
            transaction_type: kgDelta > 0 ? 'CREDIT' : 'DEBIT',
            quantity_pcs: 0,
            quantity_kg: Math.abs(kgDelta),
          });
        } else {
          const isCredit = pcsDelta > 0 || (pcsDelta === 0 && kgDelta > 0);
          entries.push({
            transaction_type: isCredit ? 'CREDIT' : 'DEBIT',
            quantity_pcs: Math.abs(pcsDelta),
            quantity_kg: Math.abs(kgDelta),
          });
        }

        for (const entry of entries) {
          await StockHistory.insertWithConnection(connection, {
            item_code: itemCode,
            transaction_type: entry.transaction_type,
            invoice_type: 'PURCHASE',
            invoice_number: invoiceNumber || null,
            party_name: partyName || null,
            quantity_pcs: entry.quantity_pcs,
            quantity_kg: entry.quantity_kg,
            movement_date: movementDate || new Date(),
            note: note || null,
            user_id: userId || null,
          });
        }
      }
    } catch (historyErr) {
      console.log('Stock history update insert skipped:', historyErr.message);
    }
  }

  if (boxDelta !== 0) {
    try {
      await connection.query(
        'UPDATE box_inventory SET box_quantity = box_quantity + ? WHERE box_name = ?',
        [boxDelta, itemCode]
      );
    } catch (boxErr) {
      console.log('Box inventory update skipped:', boxErr.message);
    }
  }

  if (wtDelta !== 0) {
    try {
      await connection.query(
        'UPDATE shrink_inventory SET shrink_quantity = shrink_quantity + ? WHERE shrink_name = ?',
        [wtDelta, itemCode]
      );
    } catch (shrinkErr) {
      console.log('Shrink inventory update skipped:', shrinkErr.message);
    }

    try {
      await connection.query(
        'UPDATE ld_inventory SET ld_quantity = ld_quantity + ? WHERE ld_name = ?',
        [wtDelta, itemCode]
      );
    } catch (ldErr) {
      console.log('LD inventory update skipped:', ldErr.message);
    }
  }
};

const syncSupplierInventoryDelta = async (
  connection,
  { supplierCode, itemCode, rawItemCode, finish, description, deltaPcs, deltaKg, userId }
) => {
  const pcsDelta = cleanDelta(deltaPcs);
  const kgDelta = cleanDelta(deltaKg);
  const cleanSupplier = String(supplierCode || '').trim();
  if (!cleanSupplier || (pcsDelta === 0 && kgDelta === 0)) return;

  const codeUser = `${itemCode}${cleanSupplier}`;
  const preferredRaw = rawItemCode || codeUser;

  const [invRows] = await connection.query(
    `SELECT id FROM inventory_items
     WHERE code_user = ? OR code_user = ? OR (item_code = ? AND user = ?)
     ORDER BY (code_user = ?) DESC, (code_user = ?) DESC, id ASC
     LIMIT 1`,
    [codeUser, preferredRaw, itemCode, cleanSupplier, codeUser, preferredRaw]
  );

  if (invRows.length > 0) {
    await connection.query(
      `UPDATE inventory_items
       SET stock_quantity = stock_quantity + ?,
           total_kg = total_kg + ?
       WHERE id = ?`,
      [pcsDelta, kgDelta, invRows[0].id]
    );
  } else if (pcsDelta > 0 || kgDelta > 0) {
    await connection.query(
      `INSERT INTO inventory_items
       (item_code, user, code_user, description, stock_quantity, total_kg, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        itemCode,
        cleanSupplier,
        codeUser,
        description || null,
        pcsDelta,
        kgDelta,
        userId || null,
      ]
    );
  }
};

const PurchaseInvoice = {
  computeLineItemGstAndTotal,
  createWithStockUpdate: async (invoiceData, lineItems, userCode, invoiceTotal) => {
    await ensurePurchaseInvoicePcsColumns();
    await StockHistory.ensurePartyColumn();
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      // Allowed fields for purchase_invoices table
      const allowedInvoiceFields = [
        'code_user', 'user', 'invoice_number', 'issue_date', 'due_date',
        'total_amount', 'balance_due', 'image_url',
        'total_net_kg', 'balance_net_kg', 'material_type', 'is_pcs', 'is_wa'
      ];
      const sanitizedInvoice = {};
      for (const field of allowedInvoiceFields) {
        if (invoiceData[field] !== undefined) {
          sanitizedInvoice[field] = invoiceData[field];
        }
      }

      const isPcsInvoice = Boolean(
        sanitizedInvoice.is_pcs === true ||
        sanitizedInvoice.is_pcs === 1 ||
        sanitizedInvoice.is_pcs === '1' ||
        sanitizedInvoice.is_pcs === 'true' ||
        invoiceData.isPcs === true
      );
      sanitizedInvoice.is_pcs = isPcsInvoice ? 1 : 0;

      const isWaSent = Boolean(
        sanitizedInvoice.is_wa === true ||
        sanitizedInvoice.is_wa === 1 ||
        sanitizedInvoice.is_wa === '1' ||
        sanitizedInvoice.is_wa === 'true' ||
        invoiceData.isWa === true
      );
      sanitizedInvoice.is_wa = isWaSent ? 1 : 0;

      // Calculate total net kg from line items (always 0 in Pcs mode)
      const calcNetKg = isPcsInvoice
        ? 0
        : (lineItems || []).reduce((sum, itm) => sum + (parseFloat(itm.net_kg) || 0), 0);
      sanitizedInvoice.total_net_kg = calcNetKg;
      sanitizedInvoice.balance_net_kg = calcNetKg;

      // Look up supplier material_type
      const lookupSupplierCode = userCode || invoiceData.supplier_code || sanitizedInvoice.code_user || '';
      if (lookupSupplierCode) {
        try {
          const [matRows] = await connection.query(
            `SELECT sd.material_type FROM contacts c JOIN supplier_details sd ON sd.contact_id = c.id WHERE c.code = ? OR c.contact_name = ? LIMIT 1`,
            [lookupSupplierCode, lookupSupplierCode]
          );
          if (matRows.length > 0 && matRows[0].material_type) {
            sanitizedInvoice.material_type = matRows[0].material_type;
          }
        } catch (mErr) {
          console.warn('Could not fetch supplier material_type for PI:', mErr.message);
        }
      }

      // Sanitize main invoice dates and fields to avoid MySQL strict mode errors
      if (!sanitizedInvoice.issue_date || (typeof sanitizedInvoice.issue_date === 'string' && sanitizedInvoice.issue_date.trim() === '')) {
        sanitizedInvoice.issue_date = new Date().toISOString().split('T')[0];
      }
      if (!sanitizedInvoice.due_date || (typeof sanitizedInvoice.due_date === 'string' && sanitizedInvoice.due_date.trim() === '')) {
        sanitizedInvoice.due_date = sanitizedInvoice.issue_date;
      }
      if (sanitizedInvoice.image_url === undefined || sanitizedInvoice.image_url === null) {
        sanitizedInvoice.image_url = '';
      }
      if (sanitizedInvoice.code_user === undefined || sanitizedInvoice.code_user === null) {
        sanitizedInvoice.code_user = userCode || invoiceData.supplier_code || '';
      }
      if (sanitizedInvoice.user === undefined || sanitizedInvoice.user === null) {
        sanitizedInvoice.user = invoiceData.user || invoiceData.code_user || '';
      }
      if (sanitizedInvoice.invoice_number === undefined || sanitizedInvoice.invoice_number === null) {
        sanitizedInvoice.invoice_number = '';
      }
      if (sanitizedInvoice.total_amount === undefined && invoiceTotal !== undefined) {
        sanitizedInvoice.total_amount = parseFloat(invoiceTotal) || 0;
      }
      if (sanitizedInvoice.balance_due === undefined) {
        sanitizedInvoice.balance_due = sanitizedInvoice.total_amount || 0;
      }

      // Insert the main invoice record
      const invoiceQuery = 'INSERT INTO purchase_invoices SET ?';
      const [invoiceResult] = await connection.query(invoiceQuery, sanitizedInvoice);
      const newInvoiceId = invoiceResult.insertId;

      const toDec = (val) => {
        if (val === null || val === undefined || val === '') return 0;
        const num = parseFloat(val);
        return isNaN(num) ? 0 : num;
      };

      const allowedItemFields = [
        'item_code', 'code', 'finish', 'description', 'stock_kg', 'scrap', 'labour',
        'kg_dzn', 'actual_dzn_wt', 'total_per_6a', 'rate_pcr', 'total_kg',
        'no_of_peti', 'peti_wt', 'peti_balance', 'ret_peti_no', 'peti_Type',
        'net_kg', 'amount', 'gst_option', 'gst_amount', 'total_amount',
        'notes', 'pcs_note', 'pati_status', 'pic_or_kg', 'total_psc'
      ];

      // Loop through each line item
      if (lineItems && lineItems.length > 0) {
        for (const item of lineItems) {
          const itemData = {};
          for (const field of allowedItemFields) {
            if (item[field] !== undefined) {
              itemData[field] = item[field];
            }
          }
          itemData.finish = itemData.finish ? String(itemData.finish).trim() || null : null;

          if (!itemData.peti_Type && (item.petiType || item.peti_type || item.pati_type || item.patiType)) {
            itemData.peti_Type = item.petiType || item.peti_type || item.pati_type || item.patiType;
          }
          if (!itemData.peti_Type) {
            itemData.peti_Type = 'WD';
          }

          if (!itemData.item_code) {
            itemData.item_code = item.code || item.itemCode || 'ITEM';
          }

          itemData.invoice_id = newInvoiceId;
          itemData.stock_kg = isPcsInvoice ? 0 : toDec(itemData.stock_kg);
          itemData.scrap = isPcsInvoice ? 0 : toDec(itemData.scrap);
          itemData.labour = isPcsInvoice ? 0 : toDec(itemData.labour);
          itemData.kg_dzn = isPcsInvoice ? 0 : toDec(itemData.kg_dzn);
          itemData.actual_dzn_wt = isPcsInvoice ? 0 : toDec(itemData.actual_dzn_wt);
          itemData.total_per_6a = isPcsInvoice ? toDec(itemData.total_psc || itemData.total_per_6a) : toDec(itemData.total_per_6a);
          itemData.rate_pcr = toDec(itemData.rate_pcr);
          itemData.total_kg = isPcsInvoice ? 0 : toDec(itemData.total_kg);
          itemData.no_of_peti = toDec(itemData.no_of_peti);
          itemData.peti_wt = toDec(itemData.peti_wt);
          itemData.peti_balance = toDec(itemData.peti_balance);
          itemData.ret_peti_no = toDec(itemData.ret_peti_no);
          itemData.net_kg = isPcsInvoice ? 0 : toDec(itemData.net_kg);
          itemData.amount = toDec(itemData.amount);
          const gstCalcCreate = computeLineItemGstAndTotal({
            amount: itemData.amount,
            gst_option: item.gst_option ?? item.gstOption,
            gst_amount: item.gst_amount ?? item.gstAmount,
          });
          itemData.gst_option = gstCalcCreate.gst_option;
          itemData.gst_amount = gstCalcCreate.gst_amount;
          itemData.total_amount = gstCalcCreate.total_amount;
          itemData.total_psc = toDec(itemData.total_psc);
          if (itemData.pic_or_kg !== undefined) {
            itemData.pic_or_kg = Number(itemData.pic_or_kg) || 0;
          }

          const itemQuery = 'INSERT INTO purchase_invoice_items SET ?';
          await connection.query(itemQuery, itemData);

          // --- ENHANCED STOCK UPDATE & SUPPLIER MERGE LOGIC ---
          const totalPcs = parseFloat(item.total_psc || item.quantity_pcs || item.pcs) || 0;
          const totalKg = isPcsInvoice ? 0 : (parseFloat(item.net_kg || item.total_kg || item.kg) || 0);
          const itemCodeVal = item.code || item.item_code;
          const userVal = userCode || sanitizedInvoice.code_user || item.user;

          if (itemCodeVal && (totalPcs > 0 || totalKg > 0)) {
            // 1. Master Items Stock Update
            const stockUpdateQuery = `
              UPDATE master_items 
              SET stock_quantity = stock_quantity + ?, 
                  stock_kg       = COALESCE(stock_kg, 0) + ?
              WHERE item_code = ?
            `;
            await connection.query(stockUpdateQuery, [totalPcs, totalKg, itemCodeVal]);

            // 2. Stock History Insert (CREDIT - PURCHASE)
            try {
              const [mRows] = await connection.query(
                'SELECT item_code FROM master_items WHERE item_code = ? LIMIT 1',
                [itemCodeVal]
              );
              if (mRows.length > 0) {
                const supplierPartyName = await StockHistory.resolvePartyName(connection, {
                  invoiceType: 'PURCHASE',
                  partyIdentifier: sanitizedInvoice.user || sanitizedInvoice.code_user || userCode
                });
                await StockHistory.insertWithConnection(connection, {
                  item_code: itemCodeVal,
                  transaction_type: 'CREDIT',
                  invoice_type: 'PURCHASE',
                  invoice_number: sanitizedInvoice.invoice_number || null,
                  party_name: supplierPartyName,
                  quantity_pcs: totalPcs,
                  quantity_kg: totalKg,
                  movement_date: sanitizedInvoice.issue_date || new Date(),
                  note: null,
                  user_id: invoiceData.created_by || null
                });
              }
            } catch (historyErr) {
              console.log('Stock history insert skipped (non-master item or FK constraint):', historyErr.message);
            }

            // 3. Box Inventory Update (Pcs)
            const updateBoxQuery = `
              UPDATE box_inventory 
              SET box_quantity = box_quantity + ? 
              WHERE box_name = ?
            `;
            await connection.query(updateBoxQuery, [totalPcs > 0 ? totalPcs : totalKg, itemCodeVal]);

            // 4. Shrink Inventory Update (KG) - skip in Pcs-only mode
            if (!isPcsInvoice) {
              const updateShrinkQuery = `
                UPDATE shrink_inventory 
                SET shrink_quantity = shrink_quantity + ? 
                WHERE shrink_name = ?
              `;
              await connection.query(updateShrinkQuery, [totalKg > 0 ? totalKg : totalPcs, itemCodeVal]);

              // 5. LD Inventory Update (KG)
              const updateLdQuery = `
                UPDATE ld_inventory 
                SET ld_quantity = ld_quantity + ? 
                WHERE ld_name = ?
              `;
              await connection.query(updateLdQuery, [totalKg > 0 ? totalKg : totalPcs, itemCodeVal]);
            }

            // 6. Supplier Inventory Items Sync (direct add regardless of finish)
            if (userVal) {
              const codeUser = `${itemCodeVal}${userVal}`;

              const [invRows] = await connection.query(
                `SELECT id FROM inventory_items
                 WHERE code_user = ? OR (item_code = ? AND user = ?)
                 ORDER BY (code_user = ?) DESC, id ASC
                 LIMIT 1`,
                [codeUser, itemCodeVal, userVal, codeUser]
              );

              if (invRows.length > 0) {
                const invId = invRows[0].id;
                const updateInvQuery = `
                  UPDATE inventory_items 
                  SET stock_quantity = stock_quantity + ?,
                      total_kg = total_kg + ?
                  WHERE id = ?
                `;
                await connection.query(updateInvQuery, [totalPcs, totalKg, invId]);
              } else {
                const insertInvQuery = `
                  INSERT INTO inventory_items 
                  (item_code, user, code_user, description, stock_quantity, total_kg, created_by)
                  VALUES (?, ?, ?, ?, ?, ?, ?)
                `;
                await connection.query(insertInvQuery, [
                  itemCodeVal,
                  userVal,
                  codeUser,
                  item.description || null,
                  totalPcs,
                  totalKg,
                  invoiceData.created_by || null
                ]);
              }
            }
          }
          // --- END OF ENHANCED LOGIC ---
        }
      }

      // Calculate and set total_amount and balance_due on the invoice (using Total = Amount + GST)
      const [totalRows] = await connection.query(
        'SELECT COALESCE(SUM(COALESCE(total_amount, amount)), 0) as total FROM purchase_invoice_items WHERE invoice_id = ?',
        [newInvoiceId]
      );
      const calculatedTotal = parseFloat(totalRows[0].total) || 0;
      await connection.query(
        'UPDATE purchase_invoices SET total_amount = ?, balance_due = ? WHERE id = ?',
        [calculatedTotal, calculatedTotal, newInvoiceId]
      );

      // Recalculate supplier balances: auto-applies advance payments/credits to balance_due in FIFO order
      const rawSupplierCode = userCode || sanitizedInvoice.code_user || invoiceData.supplier_code || sanitizedInvoice.user || '';
      const supplierCodeVal = String(rawSupplierCode).trim();
      const finalInvoiceTotal = calculatedTotal > 0 ? calculatedTotal : (parseFloat(invoiceTotal) || 0);

      if (supplierCodeVal) {
        try {
          const baseCode = supplierCodeVal.split('_')[0];
          const [contacts] = await connection.query(
            'SELECT id FROM contacts WHERE code = ? OR code = ? OR contact_name = ? LIMIT 1',
            [supplierCodeVal, baseCode, supplierCodeVal]
          );

          if (contacts.length > 0) {
            const contactId = contacts[0].id;
            const [supRows] = await connection.query(
              'SELECT id FROM supplier_details WHERE contact_id = ? LIMIT 1',
              [contactId]
            );

            if (supRows.length === 0) {
              await connection.query(
                'INSERT INTO supplier_details (contact_id, total_amount, opening_balance) VALUES (?, ?, 0)',
                [contactId, finalInvoiceTotal]
              );
            }

            // Centralized FIFO recalculation: reduces balance_due by any advance credits & syncs total
            await recalculateSupplierPIBalances(contactId, connection);
            await recalculateSupplierKGBalances(contactId, connection);
          }
        } catch (supplierErr) {
          console.error('Supplier PI balance calculation error on create:', supplierErr.message);
        }
      }

      await connection.commit();
      return { id: newInvoiceId, ...sanitizedInvoice, line_items: lineItems };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  // REPLACE the old updateWithItems function with this one

  updateWithItems: async (invoiceId, invoiceData, lineItems = [], deletedItemIds = []) => {
    await ensurePurchaseInvoicePcsColumns();
    await StockHistory.ensurePartyColumn();
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      // Fetch old invoice state FOR UPDATE before applying updates
      const [existingInvMeta] = await connection.query(
        'SELECT id, invoice_number, issue_date, code_user, user, is_pcs FROM purchase_invoices WHERE id = ? LIMIT 1 FOR UPDATE',
        [invoiceId]
      );
      if (existingInvMeta.length === 0) {
        await connection.rollback();
        return null;
      }
      const oldInvoice = existingInvMeta[0];
      const oldIsPcsInvoice = Boolean(oldInvoice.is_pcs);

      // Step 1: Update the main invoice details (sanitize fields)
      const allowedInvoiceFields = ['invoice_number', 'issue_date', 'due_date', 'image_url', 'code_user', 'user', 'is_pcs', 'is_wa'];
      const sanitizedInvoice = {};
      for (const field of allowedInvoiceFields) {
        if (invoiceData[field] !== undefined) {
          sanitizedInvoice[field] = invoiceData[field];
        }
      }

      if (sanitizedInvoice.is_pcs !== undefined || invoiceData.isPcs !== undefined) {
        const flag = sanitizedInvoice.is_pcs ?? invoiceData.isPcs;
        sanitizedInvoice.is_pcs = (flag === true || flag === 1 || flag === '1' || flag === 'true') ? 1 : 0;
      }

      if (sanitizedInvoice.is_wa !== undefined || invoiceData.isWa !== undefined) {
        const waFlag = sanitizedInvoice.is_wa ?? invoiceData.isWa;
        sanitizedInvoice.is_wa = (waFlag === true || waFlag === 1 || waFlag === '1' || waFlag === 'true') ? 1 : 0;
      }

      const isPcsInvoice = sanitizedInvoice.is_pcs !== undefined
        ? Boolean(sanitizedInvoice.is_pcs)
        : oldIsPcsInvoice;

      if (sanitizedInvoice.due_date !== undefined && (!sanitizedInvoice.due_date || (typeof sanitizedInvoice.due_date === 'string' && sanitizedInvoice.due_date.trim() === ''))) {
        sanitizedInvoice.due_date = sanitizedInvoice.issue_date || new Date().toISOString().split('T')[0];
      }

      if (Object.keys(sanitizedInvoice).length > 0) {
        await connection.query('UPDATE purchase_invoices SET ? WHERE id = ?', [sanitizedInvoice, invoiceId]);
      }

      // Step 2: Fetch existing items in database for this invoice FOR UPDATE (with full stock columns)
      const [existingRows] = await connection.query(
        'SELECT id, item_code, code, finish, description, total_psc, net_kg, total_kg, stock_kg FROM purchase_invoice_items WHERE invoice_id = ? FOR UPDATE',
        [invoiceId]
      );
      const existingIdSet = new Set(existingRows.map(r => r.id));

      // Step 3: Determine which items must be deleted:
      // (a) IDs explicitly sent in deletedItemIds
      // (b) Any existing DB items that are NOT present in the received lineItems
      const receivedExistingIds = new Set(
        lineItems
          .filter(i => i.id && existingIdSet.has(Number(i.id)))
          .map(i => Number(i.id))
      );

      const toDeleteSet = new Set([
        ...(Array.isArray(deletedItemIds) ? deletedItemIds.map(Number).filter(id => existingIdSet.has(id)) : []),
        ...existingRows.map(r => r.id).filter(id => !receivedExistingIds.has(id))
      ]);

      if (toDeleteSet.size > 0) {
        await connection.query(
          'DELETE FROM purchase_invoice_items WHERE id IN (?) AND invoice_id = ?',
          [[...toDeleteSet], invoiceId]
        );
      }

      const toDec = (val) => {
        if (val === null || val === undefined || val === '') return 0;
        const num = parseFloat(val);
        return isNaN(num) ? 0 : num;
      };

      const allowedItemFields = [
        'item_code', 'code', 'finish', 'description', 'stock_kg', 'scrap', 'labour',
        'kg_dzn', 'actual_dzn_wt', 'total_per_6a', 'rate_pcr', 'total_kg',
        'no_of_peti', 'peti_wt', 'peti_balance', 'ret_peti_no', 'peti_Type',
        'net_kg', 'amount', 'gst_option', 'gst_amount', 'total_amount',
        'notes', 'pcs_note', 'pati_status', 'pic_or_kg', 'total_psc'
      ];

      const savedItemSnapshots = [];

      // Step 4: Loop through lineItems - UPDATE existing, INSERT new
      for (const item of lineItems) {
        const isExisting = item.id && existingIdSet.has(Number(item.id)) && !toDeleteSet.has(Number(item.id));

        const itemData = {};
        for (const field of allowedItemFields) {
          if (item[field] !== undefined) {
            itemData[field] = item[field];
          }
        }
        itemData.finish = itemData.finish ? String(itemData.finish).trim() || null : null;

        // Support petiType vs peti_Type
        if (!itemData.peti_Type && (item.petiType || item.peti_type || item.pati_type || item.patiType)) {
          itemData.peti_Type = item.petiType || item.peti_type || item.pati_type || item.patiType;
        }
        if (!itemData.peti_Type) {
          itemData.peti_Type = 'WD';
        }

        // Ensure item_code is present
        if (!itemData.item_code) {
          itemData.item_code = item.code || item.itemCode || 'ITEM';
        }

        // Numbers sanitization
        itemData.stock_kg = isPcsInvoice ? 0 : toDec(itemData.stock_kg);
        itemData.scrap = isPcsInvoice ? 0 : toDec(itemData.scrap);
        itemData.labour = isPcsInvoice ? 0 : toDec(itemData.labour);
        itemData.kg_dzn = isPcsInvoice ? 0 : toDec(itemData.kg_dzn);
        itemData.actual_dzn_wt = isPcsInvoice ? 0 : toDec(itemData.actual_dzn_wt);
        itemData.rate_pcr = toDec(itemData.rate_pcr);
        itemData.total_kg = isPcsInvoice ? 0 : toDec(itemData.total_kg);
        itemData.no_of_peti = toDec(itemData.no_of_peti);
        itemData.peti_wt = toDec(itemData.peti_wt);
        itemData.peti_balance = toDec(itemData.peti_balance);
        itemData.ret_peti_no = toDec(itemData.ret_peti_no);
        itemData.net_kg = isPcsInvoice ? 0 : toDec(itemData.net_kg);
        itemData.amount = toDec(itemData.amount);
        const gstCalcUpdate = computeLineItemGstAndTotal({
          amount: itemData.amount,
          gst_option: item.gst_option ?? item.gstOption,
          gst_amount: item.gst_amount ?? item.gstAmount,
        });
        itemData.gst_option = gstCalcUpdate.gst_option;
        itemData.gst_amount = gstCalcUpdate.gst_amount;
        itemData.total_amount = gstCalcUpdate.total_amount;
        itemData.total_psc = toDec(itemData.total_psc);
        itemData.total_per_6a = isPcsInvoice ? itemData.total_psc : toDec(itemData.total_per_6a);
        if (itemData.pic_or_kg !== undefined) {
          itemData.pic_or_kg = Number(itemData.pic_or_kg) || 0;
        }

        if (isExisting) {
          await connection.query(
            'UPDATE purchase_invoice_items SET ? WHERE id = ? AND invoice_id = ?',
            [itemData, item.id, invoiceId]
          );
        } else {
          itemData.invoice_id = invoiceId;
          await connection.query(
            'INSERT INTO purchase_invoice_items SET ?',
            [itemData]
          );
        }

        savedItemSnapshots.push({ ...itemData, finish: itemData.finish || '' });
      }

      // Step 4.5: Sync master stock, stock_history, container inventories, and supplier inventory_items by delta
      const oldAgg = aggregatePurchaseStock(existingRows, oldIsPcsInvoice);
      const newAgg = aggregatePurchaseStock(savedItemSnapshots, isPcsInvoice);

      const newInvNum = sanitizedInvoice.invoice_number !== undefined
        ? String(sanitizedInvoice.invoice_number || '').trim()
        : String(oldInvoice.invoice_number || '').trim();
      const oldInvNum = String(oldInvoice.invoice_number || '').trim();
      const finalIssueDate = sanitizedInvoice.issue_date || oldInvoice.issue_date || new Date();
      const oldSupplierCodeVal = String(oldInvoice.code_user || oldInvoice.user || '').trim();
      const newSupplierCodeVal = String(
        sanitizedInvoice.code_user || oldInvoice.code_user || sanitizedInvoice.user || oldInvoice.user || ''
      ).trim();

      const purchasePartyName = await StockHistory.resolvePartyName(connection, {
        invoiceType: 'PURCHASE',
        partyIdentifier: sanitizedInvoice.user || sanitizedInvoice.code_user || oldInvoice.user || oldInvoice.code_user
      });

      const allStockCodes = new Set([...oldAgg.byCode.keys(), ...newAgg.byCode.keys()]);

      // Keep existing stock_history invoice_number / movement_date / party_name synced when non-empty invoice number changes
      const metaChanged =
        oldInvNum &&
        ((newInvNum && newInvNum !== oldInvNum) ||
          toDateOnlyStr(finalIssueDate) !== toDateOnlyStr(oldInvoice.issue_date) ||
          (newSupplierCodeVal && newSupplierCodeVal !== oldSupplierCodeVal));
      if (metaChanged && allStockCodes.size > 0) {
        try {
          const setPartySql = StockHistory.hasPartyColumn() ? ', party_name = ?' : '';
          await connection.query(
            `UPDATE stock_history
             SET invoice_number = ?, movement_date = ?${setPartySql}
             WHERE invoice_type = 'PURCHASE'
               AND invoice_number = ?
               AND item_code IN (?)`,
            [
              newInvNum || oldInvNum,
              finalIssueDate,
              ...(StockHistory.hasPartyColumn() ? [purchasePartyName] : []),
              oldInvNum,
              Array.from(allStockCodes),
            ]
          );
        } catch (syncErr) {
          console.warn('Purchase stock_history metadata sync skipped:', syncErr.message);
        }
      }

      for (const itemCode of allStockCodes) {
        const oldStock = oldAgg.byCode.get(itemCode) || { pcs: 0, kg: 0, boxQty: 0, wtQty: 0 };
        const newStock = newAgg.byCode.get(itemCode) || { pcs: 0, kg: 0, boxQty: 0, wtQty: 0 };

        await applyPurchaseStockAdjustments(connection, {
          itemCode,
          deltaPcs: newStock.pcs - oldStock.pcs,
          deltaKg: newStock.kg - oldStock.kg,
          deltaBoxQty: newStock.boxQty - oldStock.boxQty,
          deltaWtQty: newStock.wtQty - oldStock.wtQty,
          invoiceNumber: newInvNum || null,
          partyName: purchasePartyName,
          movementDate: finalIssueDate,
          note: oldAgg.byCode.has(itemCode)
            ? 'Purchase invoice update stock adjustment'
            : 'Added item on purchase invoice edit',
          userId: invoiceData.updated_by || null,
        });
      }

      const supplierSame = oldSupplierCodeVal === newSupplierCodeVal;
      if (supplierSame) {
        if (newSupplierCodeVal) {
          const allInvKeys = new Set([...oldAgg.byInvTarget.keys(), ...newAgg.byInvTarget.keys()]);
          for (const key of allInvKeys) {
            const oldEntry = oldAgg.byInvTarget.get(key) || { pcs: 0, kg: 0 };
            const newEntry = newAgg.byInvTarget.get(key) || { pcs: 0, kg: 0 };
            const meta = newAgg.byInvTarget.get(key) || oldAgg.byInvTarget.get(key);
            await syncSupplierInventoryDelta(connection, {
              supplierCode: newSupplierCodeVal,
              itemCode: meta.itemCode,
              rawItemCode: meta.rawItemCode,
              finish: meta.finish,
              description: meta.description,
              deltaPcs: newEntry.pcs - oldEntry.pcs,
              deltaKg: newEntry.kg - oldEntry.kg,
              userId: invoiceData.updated_by || null,
            });
          }
        }
      } else {
        for (const oldEntry of oldAgg.byInvTarget.values()) {
          await syncSupplierInventoryDelta(connection, {
            supplierCode: oldSupplierCodeVal,
            itemCode: oldEntry.itemCode,
            rawItemCode: oldEntry.rawItemCode,
            finish: oldEntry.finish,
            description: oldEntry.description,
            deltaPcs: -oldEntry.pcs,
            deltaKg: -oldEntry.kg,
            userId: invoiceData.updated_by || null,
          });
        }
        for (const newEntry of newAgg.byInvTarget.values()) {
          await syncSupplierInventoryDelta(connection, {
            supplierCode: newSupplierCodeVal,
            itemCode: newEntry.itemCode,
            rawItemCode: newEntry.rawItemCode,
            finish: newEntry.finish,
            description: newEntry.description,
            deltaPcs: newEntry.pcs,
            deltaKg: newEntry.kg,
            userId: invoiceData.updated_by || null,
          });
        }
      }

      // Step 5: Recalculate total_amount and balance_due on purchase_invoices (using Total = Amount + GST)
      const [totalRows] = await connection.query(
        'SELECT COALESCE(SUM(COALESCE(total_amount, amount)), 0) as total FROM purchase_invoice_items WHERE invoice_id = ?',
        [invoiceId]
      );
      const newTotal = parseFloat(totalRows[0].total) || 0;

      const [invRows] = await connection.query(
        'SELECT total_amount, balance_due, code_user, user FROM purchase_invoices WHERE id = ?',
        [invoiceId]
      );

      if (invRows.length > 0) {
        const oldTotal = parseFloat(invRows[0].total_amount) || 0;
        const oldBalance = parseFloat(invRows[0].balance_due) || 0;
        const amountPaid = Math.max(0, oldTotal - oldBalance);
        const newBalance = Math.max(0, newTotal - amountPaid);

        const calcUpdateNetKg = isPcsInvoice
          ? 0
          : (lineItems || []).reduce((sum, itm) => sum + (parseFloat(itm.net_kg) || 0), 0);
        await connection.query(
          'UPDATE purchase_invoices SET total_amount = ?, total_net_kg = ? WHERE id = ?',
          [newTotal, calcUpdateNetKg, invoiceId]
        );

        // Recalculate supplier balances and FIFO allocation across all PIs
        const oldSupplierCodeVal = String(invRows[0].code_user || invRows[0].user || '').trim();
        const rawSupplierCode = sanitizedInvoice.code_user || invRows[0].code_user || sanitizedInvoice.user || invRows[0].user || '';
        const supplierCodeVal = String(rawSupplierCode).trim();
        if (supplierCodeVal) {
          try {
            await recalculateSupplierPIBalances(supplierCodeVal, connection);
            await recalculateSupplierKGBalances(supplierCodeVal, connection);
          } catch (supplierErr) {
            console.error('Supplier total update error on PI update:', supplierErr.message);
          }
        }
        if (oldSupplierCodeVal && oldSupplierCodeVal !== supplierCodeVal) {
          try {
            await recalculateSupplierPIBalances(oldSupplierCodeVal, connection);
            await recalculateSupplierKGBalances(oldSupplierCodeVal, connection);
          } catch (oldSupErr) {
            console.error('Old supplier update error on PI update:', oldSupErr.message);
          }
        }
      }

      await connection.commit();
      const updatedItems = await connection.query('SELECT * FROM purchase_invoice_items WHERE invoice_id = ?', [invoiceId]);
      return { id: invoiceId, ...sanitizedInvoice, line_items: updatedItems[0] };

    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  findAll: async () => {
    await ensurePurchaseInvoicePcsColumns();
    const [rows] = await db.query(`
      SELECT *,
        CASE
          WHEN balance_due = 0 AND total_amount > 0 THEN 'Paid'
          WHEN balance_due > 0 AND balance_due < total_amount THEN 'Partial'
          ELSE 'Pending'
        END AS status
      FROM purchase_invoices ORDER BY issue_date DESC
    `);
    return rows;
  },

  // Paginated search with multi-term support
  // Paginated search with multi-field and multi-term support
  findAllPaginated: async ({ page = 1, limit = 10, search = '' }) => {
    await ensurePurchaseInvoicePcsColumns();
    const offset = (page - 1) * limit;

    let whereConditions = [];
    let queryParams = [];

    if (search && search.trim()) {
      const terms = search.trim().split(/\s+/).filter(Boolean);
      if (terms.length > 0) {
        const termConditions = terms.map(term => {
          const pattern = `%${term}%`;
          queryParams.push(
            pattern, // pi.invoice_number
            pattern, // pi.code_user
            pattern, // pi.user
            pattern, // c.contact_name
            pattern, // DATE_FORMAT %d-%m-%Y
            pattern, // DATE_FORMAT %d-%m-%y
            pattern, // DATE_FORMAT %d/%m/%Y
            pattern, // DATE_FORMAT %d/%m/%y
            pattern, // DATE_FORMAT %Y-%m-%d
            pattern, // DATE_FORMAT %d-%m
            pattern, // DATE_FORMAT %d/%m
            pattern, // CAST pi.issue_date
            pattern, // CAST pi.total_amount
            pattern, // CAST pi.balance_due
            pattern, // pii.item_code
            pattern, // pii.finish
            pattern, // pii.description
            pattern, // pii.code
            pattern, // pii.notes
            pattern, // CAST pii.rate_pcr
            pattern, // CAST pii.amount
            pattern, // CAST pii.total_amount
            pattern, // CAST pii.net_kg
            pattern, // CAST pii.total_psc
            pattern, // pii.peti_Type
            pattern, // status
            pattern, // pi.material_type
            pattern  // sd.material_type
          );
          return `(
            pi.invoice_number LIKE ?
            OR pi.code_user LIKE ?
            OR pi.user LIKE ?
            OR c.contact_name LIKE ?
            OR DATE_FORMAT(pi.issue_date, '%d-%m-%Y') LIKE ?
            OR DATE_FORMAT(pi.issue_date, '%d-%m-%y') LIKE ?
            OR DATE_FORMAT(pi.issue_date, '%d/%m/%Y') LIKE ?
            OR DATE_FORMAT(pi.issue_date, '%d/%m/%y') LIKE ?
            OR DATE_FORMAT(pi.issue_date, '%Y-%m-%d') LIKE ?
            OR DATE_FORMAT(pi.issue_date, '%d-%m') LIKE ?
            OR DATE_FORMAT(pi.issue_date, '%d/%m') LIKE ?
            OR CAST(pi.issue_date AS CHAR) LIKE ?
            OR CAST(pi.total_amount AS CHAR) LIKE ?
            OR CAST(pi.balance_due AS CHAR) LIKE ?
            OR EXISTS (
              SELECT 1 FROM purchase_invoice_items pii
              WHERE pii.invoice_id = pi.id
              AND (
                pii.item_code LIKE ?
                OR pii.finish LIKE ?
                OR pii.description LIKE ?
                OR pii.code LIKE ?
                OR pii.notes LIKE ?
                OR CAST(pii.rate_pcr AS CHAR) LIKE ?
                OR CAST(pii.amount AS CHAR) LIKE ?
                OR CAST(pii.total_amount AS CHAR) LIKE ?
                OR CAST(pii.net_kg AS CHAR) LIKE ?
                OR CAST(pii.total_psc AS CHAR) LIKE ?
                OR pii.peti_Type LIKE ?
              )
            )
            OR (
              CASE
                WHEN pi.balance_due = 0 AND pi.total_amount > 0 THEN 'Paid'
                WHEN pi.balance_due > 0 AND pi.balance_due < pi.total_amount THEN 'Partial'
                ELSE 'Pending'
              END
            ) LIKE ?
            OR pi.material_type LIKE ?
            OR sd.material_type LIKE ?
          )`;
        });

        whereConditions.push(`(${termConditions.join(' AND ')})`);
      }
    }

    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

    const countQuery = `
      SELECT COUNT(DISTINCT pi.id) as total
      FROM purchase_invoices pi
      LEFT JOIN contacts c ON (c.code = pi.code_user OR c.code = pi.user OR c.code = SUBSTRING_INDEX(pi.code_user, '_', 1))
      LEFT JOIN supplier_details sd ON sd.contact_id = c.id
      ${whereClause}
    `;
    const [countResult] = await db.query(countQuery, queryParams);
    const total = countResult[0].total;

    const dataQuery = `
      SELECT pi.*,
        c.contact_name AS supplier_contact_name,
        COALESCE(NULLIF(pi.material_type, ''), sd.material_type) AS material_type,
        CASE
          WHEN pi.balance_due = 0 AND pi.total_amount > 0 THEN 'Paid'
          WHEN pi.balance_due > 0 AND pi.balance_due < pi.total_amount THEN 'Partial'
          ELSE 'Pending'
        END AS status
      FROM purchase_invoices pi
      LEFT JOIN contacts c ON (c.code = pi.code_user OR c.code = pi.user OR c.code = SUBSTRING_INDEX(pi.code_user, '_', 1))
      LEFT JOIN supplier_details sd ON sd.contact_id = c.id
      ${whereClause}
      ORDER BY pi.issue_date DESC, pi.id DESC
      LIMIT ? OFFSET ?
    `;
    const [rows] = await db.query(dataQuery, [...queryParams, limit, offset]);

    return {
      data: rows,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  },

  findById: async (id) => {
    const [rows] = await db.query(`
      SELECT *,
        CASE
          WHEN balance_due = 0 AND total_amount > 0 THEN 'Paid'
          WHEN balance_due > 0 AND balance_due < total_amount THEN 'Partial'
          ELSE 'Pending'
        END AS status
      FROM purchase_invoices WHERE id = ?
    `, [id]);
    return rows.length > 0 ? rows[0] : null;
  },

  findAllWithTotalAmount: async () => {
    const query = `
      SELECT
        pi.id,
        pi.code_user,
        pi.invoice_number,
        pi.issue_date,
        COALESCE(SUM(COALESCE(pii.total_amount, pii.amount)), 0.00) AS total_amount
      FROM
        purchase_invoices AS pi
      LEFT JOIN
        purchase_invoice_items AS pii ON pi.id = pii.invoice_id
      GROUP BY
        pi.id
      ORDER BY
        pi.issue_date DESC;
    `;
    const [rows] = await db.query(query);
    return rows;
  },

  findItemsByInvoiceId: async (invoiceId) => {
    const [rows] = await db.query('SELECT * FROM purchase_invoice_items WHERE invoice_id = ?', [invoiceId]);
    return rows;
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

      // 1. Get the purchase invoice details
      const [invoiceRows] = await connection.query(
        `SELECT id, invoice_number, issue_date, code_user, user, total_amount, balance_due
         FROM purchase_invoices WHERE id = ? LIMIT 1 FOR UPDATE`,
        [id]
      );

      if (invoiceRows.length === 0) {
        if (shouldManageTransaction) await connection.rollback();
        return { success: false, message: 'Purchase invoice not found' };
      }

      const invoice = invoiceRows[0];
      const totalAmount = parseFloat(invoice.total_amount) || 0;
      const balanceDue = parseFloat(invoice.balance_due) || 0;

      // Check if payment was made against this invoice
      if (totalAmount > 0 && balanceDue < totalAmount) {
        if (shouldManageTransaction) await connection.rollback();
        throw new Error('Cannot undo: A payment has already been recorded against this purchase invoice.');
      }

      // 2. Get all line items for this invoice
      const [items] = await connection.query(
        `SELECT id, item_code, code, finish, total_psc, net_kg, total_kg, stock_kg
         FROM purchase_invoice_items WHERE invoice_id = ? FOR UPDATE`,
        [id]
      );

      const isPcsInvoice = Boolean(invoice.is_pcs);

      // 3. Reverse stock for each item (remove stock that was added during invoice creation)
      for (const item of items) {
        const itemCode = item.code || item.item_code;
        const totalPcs = parseFloat(item.total_psc) || 0;
        const totalKg = isPcsInvoice ? 0 : (parseFloat(item.net_kg || item.total_kg || item.stock_kg) || 0);

        if (!itemCode || (totalPcs <= 0 && totalKg <= 0)) continue;

        // 3.1 Reverse Master Items Stock
        await connection.query(
          `UPDATE master_items
           SET stock_quantity = stock_quantity - ?,
               stock_kg = COALESCE(stock_kg, 0) - ?
           WHERE item_code = ?`,
          [totalPcs, totalKg, itemCode]
        );

        // 3.2 Insert Stock History (DEBIT - stock reversed via undo purchase invoice)
        try {
          const [mRows] = await connection.query(
            'SELECT item_code FROM master_items WHERE item_code = ? LIMIT 1',
            [itemCode]
          );
          if (mRows.length > 0) {
            const undoSupplierName = await StockHistory.resolvePartyName(connection, {
              invoiceType: 'PURCHASE',
              partyIdentifier: invoice.user || invoice.code_user
            });
            await StockHistory.insertWithConnection(connection, {
              item_code: itemCode,
              transaction_type: 'DEBIT',
              invoice_type: 'PURCHASE',
              invoice_number: invoice.invoice_number || null,
              party_name: undoSupplierName,
              quantity_pcs: totalPcs,
              quantity_kg: totalKg,
              movement_date: new Date(),
              note: undoReason || `Undo purchase invoice #${invoice.invoice_number || id}`,
              user_id: undoByUserId || null
            });
          }
        } catch (historyErr) {
          console.log('Stock history undo insert skipped:', historyErr.message);
        }

        // 3.3 Reverse Box Inventory
        try {
          const boxQty = totalPcs > 0 ? totalPcs : totalKg;
          await connection.query(
            'UPDATE box_inventory SET box_quantity = box_quantity - ? WHERE box_name = ?',
            [boxQty, itemCode]
          );
        } catch (boxErr) {
          console.log('Box inventory reversal skipped:', boxErr.message);
        }

        // 3.4 Reverse Shrink Inventory & 3.5 Reverse LD Inventory - skip in Pcs-only mode
        if (!isPcsInvoice) {
          try {
            const shrinkQty = totalKg > 0 ? totalKg : totalPcs;
            await connection.query(
              'UPDATE shrink_inventory SET shrink_quantity = shrink_quantity - ? WHERE shrink_name = ?',
              [shrinkQty, itemCode]
            );
          } catch (shrinkErr) {
            console.log('Shrink inventory reversal skipped:', shrinkErr.message);
          }

          // 3.5 Reverse LD Inventory
          try {
            const ldQty = totalKg > 0 ? totalKg : totalPcs;
            await connection.query(
              'UPDATE ld_inventory SET ld_quantity = ld_quantity - ? WHERE ld_name = ?',
              [ldQty, itemCode]
            );
          } catch (ldErr) {
            console.log('LD inventory reversal skipped:', ldErr.message);
          }
        }

        // 3.6 Reverse Supplier Inventory Items (inventory_items - direct without finish split)
        const userVal = invoice.code_user || invoice.user;
        if (userVal) {
          try {
            await connection.query(
              `UPDATE inventory_items 
               SET stock_quantity = stock_quantity - ?,
                   total_kg = total_kg - ?
               WHERE (code_user = ? OR (item_code = ? AND user = ?))`,
              [totalPcs, totalKg, `${itemCode}${userVal}`, itemCode, userVal]
            );
          } catch (invErr) {
            console.log('Supplier inventory items reversal skipped:', invErr.message);
          }
        }
      }

      // 4. Reverse supplier's total amount in supplier_details
      const rawSupplierCode = invoice.code_user || invoice.user || '';
      const supplierCodeVal = String(rawSupplierCode).trim();
      const baseCode = supplierCodeVal.split('_')[0].trim();

      if (supplierCodeVal && totalAmount > 0) {
        try {
          const [contactRows] = await connection.query(
            'SELECT id FROM contacts WHERE code = ? OR code = ? OR contact_name = ? OR contact_name = ? LIMIT 1',
            [supplierCodeVal, baseCode, supplierCodeVal, baseCode]
          );

          if (contactRows.length > 0) {
            const contactId = contactRows[0].id;
            await connection.query(
              `UPDATE supplier_details
               SET total_amount = COALESCE(total_amount, 0) - ?
               WHERE contact_id = ?`,
              [totalAmount, contactId]
            );
            console.log(`Reverted supplier_details total_amount by -${totalAmount} for contact_id ${contactId}`);
          }
        } catch (supplierError) {
          console.log('Supplier details total reversal skipped:', supplierError.message);
        }
      }

      // 5. Delete line items first, then the purchase invoice
      await connection.query('DELETE FROM purchase_invoice_items WHERE invoice_id = ?', [id]);
      const [deleteResult] = await connection.query('DELETE FROM purchase_invoices WHERE id = ?', [id]);

      // 6. Recalculate remaining supplier invoices and total balance
      if (supplierCodeVal) {
        try {
          await recalculateSupplierPIBalances(supplierCodeVal, connection);
          await recalculateSupplierKGBalances(supplierCodeVal, connection);
        } catch (supErr) {
          console.error('Supplier balance recalculation on undo error:', supErr.message);
        }
      }

      if (shouldManageTransaction) {
        await connection.commit();
      }

      return {
        success: true,
        deletedCount: deleteResult.affectedRows,
        reversedItems: items.length,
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

  deleteInvoice: async (id) => {
    const [invRows] = await db.query('SELECT code_user, user FROM purchase_invoices WHERE id = ?', [id]);
    const supplierCode = invRows[0]?.code_user || invRows[0]?.user;
    const [result] = await db.query('DELETE FROM purchase_invoices WHERE id = ?', [id]);
    if (supplierCode) {
      try {
        await recalculateSupplierPIBalances(supplierCode);
        await recalculateSupplierKGBalances(supplierCode);
      } catch (err) {
        console.error('Recalculate balance on deleteInvoice error:', err.message);
      }
    }
    return result.affectedRows;
  },

  getDetailsByCodeUser: async (input) => {
    const opts = typeof input === 'string' ? { code_user: input } : (input || {});
    const codeUser = String(opts.code_user || opts.item_code || '').trim();
    const itemCodeHint = opts.item_code ? String(opts.item_code).trim() : '';
    const supplierHint = opts.supplier_code ? String(opts.supplier_code).trim() : '';
    const normalizedFinish = opts.finish !== undefined && opts.finish !== null ? String(opts.finish).trim() : '';
    const cleanFinish = normalizedFinish ? normalizedFinish.replace(/\s+/g, '') : '';

    if (!codeUser && !itemCodeHint) return null;

    const lookupCode = codeUser || itemCodeHint;
    const seedQuery = `
      SELECT item_code, user
      FROM inventory_items
      WHERE code_user = ?
         OR code_user LIKE CONCAT(?, '_%')
         OR CONCAT(item_code, user) = ?
         OR item_code = ?
         OR code_user LIKE CONCAT(?, '%')
      ORDER BY (code_user = ?) DESC, (code_user LIKE CONCAT(?, '_%')) DESC, (CONCAT(item_code, user) = ?) DESC, (item_code = ?) DESC, id DESC
      LIMIT 1
    `;
    const [seedRows] = await db.query(seedQuery, [
      lookupCode, lookupCode, lookupCode, lookupCode, lookupCode,
      lookupCode, lookupCode, lookupCode, lookupCode
    ]);

    const resolvedItemCode = itemCodeHint || String(seedRows[0]?.item_code || '').trim();
    let resolvedSupplier = supplierHint;
    if (!resolvedSupplier && resolvedItemCode && lookupCode.toUpperCase().startsWith(resolvedItemCode.toUpperCase())) {
      const remainder = lookupCode.slice(resolvedItemCode.length);
      resolvedSupplier = remainder.split('_')[0].trim();
    }
    if (!resolvedSupplier && seedRows[0]?.user) {
      resolvedSupplier = String(seedRows[0].user).trim();
    }

    if (!resolvedItemCode && !seedRows.length) {
      return null;
    }

    let availableFinishes = [];
    if (resolvedItemCode) {
      const finishSql = resolvedSupplier
        ? `SELECT DISTINCT TRIM(finish) AS finish
           FROM inventory_items
           WHERE item_code = ?
             AND UPPER(TRIM(COALESCE(user, ''))) = UPPER(TRIM(?))
             AND finish IS NOT NULL
             AND TRIM(finish) != ''
           ORDER BY finish ASC`
        : `SELECT DISTINCT TRIM(finish) AS finish
           FROM inventory_items
           WHERE item_code = ?
             AND finish IS NOT NULL
             AND TRIM(finish) != ''
           ORDER BY finish ASC`;
      const finishParams = resolvedSupplier
        ? [resolvedItemCode, resolvedSupplier]
        : [resolvedItemCode];
      const [finishRows] = await db.query(finishSql, finishParams);
      availableFinishes = finishRows.map((r) => r.finish).filter(Boolean);
    }

    let rows = [];
    if (resolvedItemCode) {
      if (normalizedFinish) {
        const targetCodeUser = `${resolvedItemCode}${resolvedSupplier || ''}_${cleanFinish}`;
        const finishQuery = `
          SELECT item_code, scrap, labour, kg_dzn, total_kg, description, finish, rate_pcs, box_name, shrink_name, ld_name, pic_or_kg
          FROM inventory_items
          WHERE item_code = ?
             OR code_user = ?
             OR code_user LIKE CONCAT(?, '_%')
          ORDER BY
            (code_user = ?) DESC,
            (item_code = ? AND UPPER(TRIM(COALESCE(user, ''))) = UPPER(TRIM(?)) AND LOWER(TRIM(COALESCE(finish, ''))) = LOWER(?)) DESC,
            (item_code = ? AND UPPER(TRIM(COALESCE(user, ''))) = UPPER(TRIM(?)) AND COALESCE(TRIM(finish), '') = '') DESC,
            (item_code = ? AND UPPER(TRIM(COALESCE(user, ''))) = UPPER(TRIM(?))) DESC,
            (code_user = ?) DESC,
            (item_code = ? AND LOWER(TRIM(COALESCE(finish, ''))) = LOWER(?)) DESC,
            (item_code = ? AND COALESCE(TRIM(finish), '') = '') DESC,
            id DESC
          LIMIT 1
        `;
        [rows] = await db.query(finishQuery, [
          resolvedItemCode,
          lookupCode,
          lookupCode,
          targetCodeUser,
          resolvedItemCode,
          resolvedSupplier || '',
          normalizedFinish,
          resolvedItemCode,
          resolvedSupplier || '',
          resolvedItemCode,
          resolvedSupplier || '',
          lookupCode,
          resolvedItemCode,
          normalizedFinish,
          resolvedItemCode,
        ]);
      } else {
        const defaultCodeUser = `${resolvedItemCode}${resolvedSupplier || ''}`;
        const defaultQuery = `
          SELECT item_code, scrap, labour, kg_dzn, total_kg, description, finish, rate_pcs, box_name, shrink_name, ld_name, pic_or_kg
          FROM inventory_items
          WHERE item_code = ?
             OR code_user = ?
             OR code_user LIKE CONCAT(?, '_%')
          ORDER BY
            (code_user = ?) DESC,
            (item_code = ? AND UPPER(TRIM(COALESCE(user, ''))) = UPPER(TRIM(?)) AND COALESCE(TRIM(finish), '') = '') DESC,
            (item_code = ? AND UPPER(TRIM(COALESCE(user, ''))) = UPPER(TRIM(?))) DESC,
            (code_user = ?) DESC,
            (item_code = ? AND COALESCE(TRIM(finish), '') = '') DESC,
            id DESC
          LIMIT 1
        `;
        [rows] = await db.query(defaultQuery, [
          resolvedItemCode,
          lookupCode,
          lookupCode,
          defaultCodeUser,
          resolvedItemCode,
          resolvedSupplier || '',
          resolvedItemCode,
          resolvedSupplier || '',
          lookupCode,
          resolvedItemCode,
        ]);
      }
    } else {
      const fallbackQuery = `
        SELECT item_code, scrap, labour, kg_dzn, total_kg, description, finish, rate_pcs, box_name, shrink_name, ld_name, pic_or_kg
        FROM inventory_items
        WHERE code_user = ?
           OR code_user LIKE CONCAT(?, '_%')
           OR CONCAT(item_code, user) = ?
           OR item_code = ?
           OR code_user LIKE CONCAT(?, '%')
        ORDER BY (code_user = ?) DESC, (code_user LIKE CONCAT(?, '_%')) DESC, (CONCAT(item_code, user) = ?) DESC, (item_code = ?) DESC, id DESC
        LIMIT 1
      `;
      [rows] = await db.query(fallbackQuery, [
        lookupCode, lookupCode, lookupCode, lookupCode, lookupCode,
        lookupCode, lookupCode, lookupCode, lookupCode
      ]);
    }

    if (!rows.length) return null;

    return {
      ...rows[0],
      available_finishes: availableFinishes,
    };
  },

  findImagesByInvoiceId: async (invoiceId) => {
    const [rows] = await db.query('SELECT image_url FROM purchase_invoices WHERE id = ?', [invoiceId]);
    return rows.filter(r => r.image_url).map(r => ({ image_url: r.image_url }));
  },
  findCodeUserByUser: async (user) => {
    const [rows] = await db.query('SELECT code_user FROM inventory_items WHERE user = ?', [user]);
    return rows.map(row => row.code_user);
  },
};

module.exports = PurchaseInvoice;