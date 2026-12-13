const db = require('../config/db');

let extraColsPromise = null;
const ensureSalesOrderExtraColumns = async () => {
  if (!extraColsPromise) {
    extraColsPromise = (async () => {
      const cols = [
        { name: 'brand_code', ddl: 'ALTER TABLE sales_orders ADD COLUMN brand_code VARCHAR(255) DEFAULT NULL' },
        { name: 'is_urgent', ddl: 'ALTER TABLE sales_orders ADD COLUMN is_urgent TINYINT(1) NOT NULL DEFAULT 0' },
        { name: 'is_mw', ddl: 'ALTER TABLE sales_orders ADD COLUMN is_mw TINYINT(1) NOT NULL DEFAULT 0' },
      ];
      for (const col of cols) {
        try {
          const [found] = await db.query(`SHOW COLUMNS FROM sales_orders LIKE '${col.name}'`);
          if (!found || found.length === 0) {
            await db.query(col.ddl);
          }
        } catch (err) {
          if (!(err && (err.code === 'ER_DUP_FIELDNAME' || String(err.message || '').includes('Duplicate column')))) {
            extraColsPromise = null;
            return false;
          }
        }
      }
      return true;
    })();
  }
  return extraColsPromise;
};

ensureSalesOrderExtraColumns().catch(() => {});
const ensureSalesOrderBrandCodeColumn = ensureSalesOrderExtraColumns;

const SalesOrder = {
  create: async (orderData) => {
    await ensureSalesOrderExtraColumns();
    // Auto-set initial_qty to same value as quantity_pcs
    orderData.initial_qty = orderData.quantity_pcs || null;
    const toTinyBool = (v) =>
      v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0;
    const rawUrgent = orderData.is_urgent ?? orderData.isUrgent;
    orderData.is_urgent = toTinyBool(rawUrgent);
    const rawMw = orderData.is_mw ?? orderData.isMw;
    orderData.is_mw = toTinyBool(rawMw);

    const round2 = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;
    const round3 = (n) => Math.round((parseFloat(n) || 0) * 1000) / 1000;
    if (orderData.kg_dzn !== undefined && orderData.kg_dzn !== null && orderData.kg_dzn !== '') {
      orderData.kg_dzn = round3(orderData.kg_dzn);
    }
    if (orderData.rate_pcs !== undefined && orderData.rate_pcs !== null && orderData.rate_pcs !== '') {
      orderData.rate_pcs = round2(orderData.rate_pcs);
    }
    if (orderData.total_kg !== undefined && orderData.total_kg !== null && orderData.total_kg !== '') {
      orderData.total_kg = round3(orderData.total_kg);
    }

    if (orderData.total_rs === undefined || orderData.total_rs === null || orderData.total_rs === '' || Number(orderData.total_rs) === 0) {
      const isPerKg = Number(orderData.pic_or_kg) === 1;
      const qty = parseFloat(orderData.initial_qty || orderData.quantity_pcs) || 0;
      const ratePcs = round2(orderData.rate_pcs);
      let totalKg = parseFloat(orderData.total_kg) || 0;
      if (totalKg === 0 && orderData.quantity_pcs && orderData.kg_dzn) {
        totalKg = round3((round3(orderData.kg_dzn) / 12) * parseFloat(orderData.quantity_pcs));
      }
      const rateKz = parseFloat(orderData.rate_kz) || 0;
      const calcTotal = isPerKg
        ? Math.round(totalKg * rateKz * 100) / 100
        : Math.round(qty * ratePcs * 100) / 100;
      if (calcTotal > 0) {
        orderData.total_rs = calcTotal;
      }
    }

    const fields = [
      'order_number', 'order_date', 'customer_id', 'item_code', 'finish',
      'stock_qty', 'jw_qty', 'initial_qty', 'scrap', 'labour', 'kg_dzn', 'pcs_box', 'box_ctn',
      'pcs_ctn', 'kg_box', 'qty_ctn', 'total_kg', 'quantity_pcs',
      'order_stock', 'manufacturer_name', 'po_vr', 'note', 'invoice_status',
      'created_by', 'customer_code', 'customer_name', 'brand_code', 'rate_pcs', 'rate_kz',
      'pic_or_kg', 'total_rs', 'is_urgent', 'is_mw'
    ];
    const placeholders = fields.map(() => '?').join(', ');
    const values = fields.map(field => (orderData[field] !== undefined && orderData[field] !== null) ? orderData[field] : null);

    const query = `INSERT INTO sales_orders (${fields.join(', ')}) VALUES (${placeholders})`;
    const [result] = await db.query(query, values);
    return { id: result.insertId, ...orderData };
  },

  findAll: async () => {
    await ensureSalesOrderExtraColumns();
    const query = `
      SELECT so.*, c.contact_name as customer_name,
        CASE
          WHEN so.initial_qty IS NULL THEN 'Uninvoiced'
          WHEN so.quantity_pcs = so.initial_qty THEN 'Uninvoiced'
          WHEN so.quantity_pcs > 0 AND so.quantity_pcs < so.initial_qty THEN 'Partial'
          WHEN so.quantity_pcs = 0 THEN 'Invoiced'
          ELSE 'Uninvoiced'
        END AS invoice_status
      FROM sales_orders so
      LEFT JOIN contacts c ON so.customer_id = c.id
      ORDER BY 
        COALESCE(so.is_urgent, 0) DESC,
        CASE
          WHEN so.initial_qty IS NULL THEN 1
          WHEN so.quantity_pcs = so.initial_qty THEN 1
          WHEN so.quantity_pcs > 0 AND so.quantity_pcs < so.initial_qty THEN 2
          WHEN so.quantity_pcs = 0 THEN 3
          ELSE 1
        END ASC,
        COALESCE(NULLIF(so.order_date, ''), '1970-01-01') DESC,
        so.id DESC
    `;
    const [rows] = await db.query(query);
    return rows;
  },

  findById: async (id) => {
    await ensureSalesOrderExtraColumns();
    const query = `
      SELECT so.*, c.contact_name as customer_name,
        CASE
          WHEN so.initial_qty IS NULL THEN 'Uninvoiced'
          WHEN so.quantity_pcs = so.initial_qty THEN 'Uninvoiced'
          WHEN so.quantity_pcs > 0 AND so.quantity_pcs < so.initial_qty THEN 'Partial'
          WHEN so.quantity_pcs = 0 THEN 'Invoiced'
          ELSE 'Uninvoiced'
        END AS invoice_status
      FROM sales_orders so
      LEFT JOIN contacts c ON so.customer_id = c.id
      WHERE so.id = ?
    `;
    const [rows] = await db.query(query, [id]);
    return rows.length > 0 ? rows[0] : null;
  },

  update: async (id, orderData) => {
    await ensureSalesOrderExtraColumns();
    const round2 = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;
    const round3 = (n) => Math.round((parseFloat(n) || 0) * 1000) / 1000;
    if (orderData.kg_dzn !== undefined && orderData.kg_dzn !== null && orderData.kg_dzn !== '') {
      orderData.kg_dzn = round3(orderData.kg_dzn);
    }
    if (orderData.rate_pcs !== undefined && orderData.rate_pcs !== null && orderData.rate_pcs !== '') {
      orderData.rate_pcs = round2(orderData.rate_pcs);
    }
    if (orderData.total_kg !== undefined && orderData.total_kg !== null && orderData.total_kg !== '') {
      orderData.total_kg = round3(orderData.total_kg);
    }
    if (orderData.is_urgent !== undefined || orderData.isUrgent !== undefined) {
      const rawUrgent = orderData.is_urgent ?? orderData.isUrgent;
      orderData.is_urgent = (rawUrgent === true || rawUrgent === 1 || rawUrgent === '1' || rawUrgent === 'true') ? 1 : 0;
      delete orderData.isUrgent;
    }
    if (orderData.is_mw !== undefined || orderData.isMw !== undefined) {
      const rawMw = orderData.is_mw ?? orderData.isMw;
      orderData.is_mw = (rawMw === true || rawMw === 1 || rawMw === '1' || rawMw === 'true') ? 1 : 0;
      delete orderData.isMw;
    }
    // If initial_qty is provided, validate against already invoiced quantity
    if (orderData.initial_qty !== undefined && orderData.initial_qty !== null && orderData.initial_qty !== '') {
      const [existingRows] = await db.query(
        'SELECT initial_qty, quantity_pcs, invoice_status, pic_or_kg, kg_dzn, rate_pcs, rate_kz, pcs_ctn FROM sales_orders WHERE id = ?',
        [id]
      );
      if (existingRows.length > 0) {
        const existing = existingRows[0];
        const currentRemaining = parseFloat(existing.quantity_pcs) || 0;
        const currentInit = existing.initial_qty == null
          ? currentRemaining
          : (parseFloat(existing.initial_qty) || 0);
        const alreadyInvoiced = Math.max(0, currentInit - currentRemaining);
        const newInit = parseFloat(orderData.initial_qty) || 0;

        if (newInit < alreadyInvoiced) {
          throw new Error(`Initial Qty cannot be less than ${alreadyInvoiced} (${alreadyInvoiced} pcs already invoiced/dispatched)`);
        }

        orderData.initial_qty = newInit;
        const newRemaining = Math.max(0, newInit - alreadyInvoiced);
        orderData.quantity_pcs = newRemaining;

        if (newRemaining === 0) {
          orderData.invoice_status = 'Invoiced';
        } else if (newRemaining < newInit) {
          orderData.invoice_status = 'Partial';
        } else {
          orderData.invoice_status = 'Uninvoiced';
        }

        const effectiveKgDzn = orderData.kg_dzn !== undefined ? round3(orderData.kg_dzn) : round3(existing.kg_dzn);
        if ((orderData.total_kg === undefined || orderData.total_kg === null || orderData.total_kg === '') && effectiveKgDzn > 0) {
          orderData.total_kg = round3((effectiveKgDzn / 12) * newRemaining);
        }

        const effectivePcsCtn = orderData.pcs_ctn !== undefined ? (parseFloat(orderData.pcs_ctn) || 0) : (parseFloat(existing.pcs_ctn) || 0);
        if ((orderData.qty_ctn === undefined || orderData.qty_ctn === null || orderData.qty_ctn === '') && effectivePcsCtn > 0) {
          orderData.qty_ctn = newRemaining / effectivePcsCtn;
        }

        if (orderData.total_rs === undefined || orderData.total_rs === null || orderData.total_rs === '') {
          const isPerKg = Number(orderData.pic_or_kg ?? existing.pic_or_kg) === 1;
          const effRatePcs = round2(orderData.rate_pcs ?? existing.rate_pcs);
          const effRateKz = parseFloat(orderData.rate_kz ?? existing.rate_kz) || 0;
          const effTotalKg = round3(orderData.total_kg) || (effectiveKgDzn > 0 ? round3((effectiveKgDzn / 12) * newRemaining) : 0);
          orderData.total_rs = isPerKg
            ? Math.round(effTotalKg * effRateKz * 100) / 100
            : Math.round(newInit * effRatePcs * 100) / 100;
        }
      }
    } else {
      delete orderData.initial_qty;
      delete orderData.invoice_status;
    }

    // Recalculate total_rs if 0 or missing and quantity/rates are available
    if (orderData.total_rs === undefined || orderData.total_rs === null || orderData.total_rs === '' || Number(orderData.total_rs) === 0) {
      const isPerKg = Number(orderData.pic_or_kg) === 1;
      const qty = parseFloat(orderData.quantity_pcs) || 0;
      const ratePcs = round2(orderData.rate_pcs);
      let totalKg = parseFloat(orderData.total_kg) || 0;
      if (totalKg === 0 && orderData.quantity_pcs && orderData.kg_dzn) {
        totalKg = round3((round3(orderData.kg_dzn) / 12) * parseFloat(orderData.quantity_pcs));
      }
      const rateKz = parseFloat(orderData.rate_kz) || 0;
      const calcTotal = isPerKg
        ? Math.round(totalKg * rateKz * 100) / 100
        : Math.round(qty * ratePcs * 100) / 100;
      if (calcTotal > 0) {
        orderData.total_rs = calcTotal;
      }
    }

    // Filter out undefined keys so we never accidentally overwrite existing DB values with NULL
    const cleanData = {};
    for (const [key, val] of Object.entries(orderData)) {
      if (val !== undefined) {
        cleanData[key] = val;
      }
    }

    const fields = Object.keys(cleanData);
    if (fields.length === 0) {
      return 0; // Nothing to update
    }

    const setClause = fields.map(field => `${field} = ?`).join(', ');
    const values = [...fields.map(field => cleanData[field]), id];

    const query = `UPDATE sales_orders SET ${setClause}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`;
    const [result] = await db.query(query, values);
    return result.affectedRows;
  },

  delete: async (id) => {
    const query = 'DELETE FROM sales_orders WHERE id = ?';
    const [result] = await db.query(query, [id]);
    return result.affectedRows;
  },
  searchByUserIds: async (userIds) => {
    const query = `
      SELECT so.*, c.contact_name as customer_name,
        CASE
          WHEN so.initial_qty IS NULL THEN 'Uninvoiced'
          WHEN so.quantity_pcs = so.initial_qty THEN 'Uninvoiced'
          WHEN so.quantity_pcs > 0 AND so.quantity_pcs < so.initial_qty THEN 'Partial'
          WHEN so.quantity_pcs = 0 THEN 'Invoiced'
          ELSE 'Uninvoiced'
        END AS invoice_status
      FROM sales_orders so 
      LEFT JOIN contacts c ON so.customer_id = c.id 
      WHERE so.created_by IN (?)
    `;
    const [rows] = await db.query(query, [userIds]);
    return rows;
  },

  getValidCodeUserList: async () => {
    const query = `
      SELECT DISTINCT
        CONCAT(i.item_code, i.user) as code_user,
        i.user,
        c.contact_name,
        c.code,
        i.item_code,
        cd.brand_codes
      FROM inventory_items i
      INNER JOIN contacts c ON i.user = c.code
      LEFT JOIN customer_details cd ON c.id = cd.contact_id
      WHERE c.type = 'Customer'
      AND i.code_user IS NOT NULL
      AND i.code_user != ''
      ORDER BY code_user ASC
    `;
    const [rows] = await db.query(query);
    return rows;
  },

  getValidCodeUserListForSalesInvoices: async () => {
    await ensureSalesOrderExtraColumns();
    const query = `
      SELECT
        CONCAT(i.item_code, i.user) as code_user,
        i.user,
        c.contact_name,
        c.code,
        i.item_code,
        MAX(NULLIF(so.brand_code, '')) as brand_code
      FROM inventory_items i
      INNER JOIN contacts c ON i.user = c.code
      INNER JOIN sales_orders so ON so.item_code = i.item_code
        AND (
          so.customer_code = i.user
          OR so.customer_id = i.user
        )
      WHERE c.type = 'Customer'
        AND i.code_user IS NOT NULL
        AND i.code_user != ''
        AND so.quantity_pcs > 0
      GROUP BY CONCAT(i.item_code, i.user), i.user, c.contact_name, c.code, i.item_code
      ORDER BY code_user ASC
    `;
    const [rows] = await db.query(query);
    return rows;
  },

  getValidCodeUserListForSuppliers: async () => {
    const query = `
      SELECT DISTINCT CONCAT(i.item_code, i.user) as code_user, user, i.item_code
      FROM inventory_items i
      INNER JOIN contacts c ON i.user = c.code
      WHERE c.type = 'Supplier'
      AND i.code_user IS NOT NULL
      AND i.code_user != ''
      ORDER BY code_user ASC
    `;
    const [rows] = await db.query(query);
    return rows.map(row => ({ code_user: row.code_user, user: row.user, item_code: row.item_code }));
  },

  getInventoryByCodeUser: async (codeUser) => {
    const query = `
      SELECT
        i.finish,
        i.scrap,
        i.labour,
        i.kg_dzn,
        i.pcs_box,
        i.box_ctn,
        i.pcs_ctn,
        i.kg_box,
        i.rate_pcs,
        i.rate_adjustment,
        i.base_rate_pcs,
        i.pic_or_kg
      FROM inventory_items i
      WHERE i.code_user = ? OR i.code_user LIKE CONCAT(?, '_%')
      ORDER BY i.id DESC
      LIMIT 1
    `;
    const [rows] = await db.query(query, [codeUser, codeUser]);
    return rows[0] || null;
  },

  getSuppliersCodeAndName: async () => {
    const query = `SELECT code, contact_name FROM contacts WHERE type = 'Supplier' ORDER BY contact_name ASC`;
    const [rows] = await db.query(query);
    return rows.map(row => ({
      code: row.code.toString(),
      contact_name: row.contact_name.toString()
    }));
  },

  findStockByItemCode: async (itemCode) => {
    const query = 'SELECT stock_quantity FROM master_items WHERE item_code = ?';
    const [rows] = await db.query(query, [itemCode]);
    return rows[0];
  },

  findJWQtyByItemCodeAndFinish: async (itemCode, finish) => {
    const JobWork = require('./job_work_model');
    if (JobWork.ensureReturnPetiColumns) {
      await JobWork.ensureReturnPetiColumns();
    }
    const query = `
      SELECT ROUND(COALESCE(SUM(COALESCE(return_kg, 0) - COALESCE(return_peti_wt, peti_wt, 0)), 0), 3) AS jw_qty
      FROM job_work
      WHERE item_code = ? AND finish = ? AND return_kg IS NOT NULL
    `;
    const [rows] = await db.query(query, [itemCode, finish]);
    return rows[0] ? parseFloat(rows[0].jw_qty) || 0 : 0;
  },

  // Paginated search with multi-term support
  findAllPaginated: async ({ page = 1, limit = 10, search = '' }) => {
    const isAll = limit === 'all' || Number(limit) >= 100000;
    const numLimit = isAll ? 1000000 : (parseInt(limit, 10) || 10);
    const numPage = isAll ? 1 : (parseInt(page, 10) || 1);
    const offset = (numPage - 1) * numLimit;

    let whereConditions = [];
    let queryParams = [];

    // Multi-term search - split by whitespace/commas, strip surrounding punctuation, must match ALL terms (AND logic)
    if (search && search.trim()) {
      const terms = search
        .trim()
        .split(/[\s,;]+/)
        .map(t => t.replace(/^[()[\]{}'"`.,;:\s]+|[()[\]{}'"`.,;:\s]+$/g, '').trim())
        .filter(t => t.length > 0);
      if (terms.length > 0) {
        const dynamicStatusExpr = `(CASE
          WHEN so.initial_qty IS NULL THEN 'Uninvoiced'
          WHEN so.quantity_pcs = so.initial_qty THEN 'Uninvoiced'
          WHEN so.quantity_pcs > 0 AND so.quantity_pcs < so.initial_qty THEN 'Partial'
          WHEN so.quantity_pcs = 0 THEN 'Invoiced'
          ELSE 'Uninvoiced'
        END)`;

        const termConditions = terms.map(term => {
          const lowerTerm = term.toLowerCase();
          const fieldConds = [];

          // 1. Precise status matching to prevent 'Uninvoiced' matching 'invoiced'
          if (lowerTerm === 'invoiced' || lowerTerm === 'invoice' || lowerTerm === 'inv') {
            fieldConds.push(`${dynamicStatusExpr} = 'Invoiced'`);
          } else if (lowerTerm === 'uninvoiced' || lowerTerm === 'uninv' || lowerTerm === 'un-invoiced') {
            fieldConds.push(`${dynamicStatusExpr} = 'Uninvoiced'`);
          } else if (lowerTerm === 'partial' || lowerTerm === 'part') {
            fieldConds.push(`${dynamicStatusExpr} = 'Partial'`);
          }

          // 2. Numeric matching across all numeric columns
          const numVal = parseFloat(term);
          if (!isNaN(numVal) && !term.endsWith('.')) {
            const numericColumns = [
              'so.kg_dzn',
              'so.quantity_pcs',
              'so.initial_qty',
              'so.stock_qty',
              'so.jw_qty',
              'so.scrap',
              'so.labour',
              'so.pcs_box',
              'so.box_ctn',
              'so.pcs_ctn',
              'so.kg_box',
              'so.qty_ctn',
              'so.total_kg',
              'so.rate_pcs',
              'so.rate_kz',
              'so.order_number',
              'so.total_rs',
            ];
            numericColumns.forEach(col => {
              fieldConds.push(`ABS(${col} - ?) < 0.005`);
              queryParams.push(numVal);
            });
            fieldConds.push('ABS(ROUND(so.quantity_pcs * so.rate_pcs, 2) - ?) < 0.01');
            queryParams.push(numVal);
            fieldConds.push('ABS(ROUND(so.total_kg * so.rate_kz, 2) - ?) < 0.01');
            queryParams.push(numVal);
          }

          // 3. Text and formatted string matching across all fields
          const searchFields = [
            'so.order_number',
            'so.customer_id',
            'so.customer_code',
            'so.customer_name',
            'so.brand_code',
            'c.contact_name',
            'c.code',
            'so.item_code',
            'so.finish',
            'so.manufacturer_name',
            'so.invoice_status',
            `${dynamicStatusExpr}`,
            'so.po_vr',
            'so.note',
            'so.order_stock',
            "DATE_FORMAT(so.order_date, '%d-%m-%Y')",
            "DATE_FORMAT(so.order_date, '%d-%m-%y')",
            "DATE_FORMAT(so.order_date, '%d/%m/%Y')",
            "DATE_FORMAT(so.order_date, '%d/%m/%y')",
            "DATE_FORMAT(so.order_date, '%Y-%m-%d')",
            "DATE_FORMAT(so.order_date, '%d-%m')",
            "DATE_FORMAT(so.order_date, '%d/%m')",
            "CAST(so.order_date AS CHAR)",
            "CAST(so.stock_qty AS CHAR)",
            "CAST(ROUND(so.stock_qty) AS CHAR)",
            "CAST(so.jw_qty AS CHAR)",
            "FORMAT(so.jw_qty, 3)",
            "CAST(so.initial_qty AS CHAR)",
            "CAST(so.scrap AS CHAR)",
            "CAST(ROUND(so.scrap) AS CHAR)",
            "CAST(so.labour AS CHAR)",
            "CAST(ROUND(so.labour) AS CHAR)",
            "CAST(so.kg_dzn AS CHAR)",
            "FORMAT(so.kg_dzn, 3)",
            "FORMAT(so.kg_dzn, 2)",
            "CAST(so.pcs_box AS CHAR)",
            "CAST(so.box_ctn AS CHAR)",
            "CAST(so.pcs_ctn AS CHAR)",
            "CAST(so.kg_box AS CHAR)",
            "CAST(so.qty_ctn AS CHAR)",
            "CAST(so.quantity_pcs AS CHAR)",
            "CAST(so.rate_pcs AS CHAR)",
            "CAST(so.rate_kz AS CHAR)",
            "CAST(so.total_kg AS CHAR)",
            "CAST(so.total_rs AS CHAR)",
            "CAST(ROUND(so.quantity_pcs * so.rate_pcs, 2) AS CHAR)",
            "CAST(ROUND(so.total_kg * so.rate_kz, 2) AS CHAR)",
          ];

          searchFields.forEach(field => {
            fieldConds.push(`${field} LIKE ?`);
            queryParams.push(`%${term}%`);
          });

          return `(${fieldConds.join(' OR ')})`;
        });

        whereConditions.push(`(${termConditions.join(' AND ')})`);
      }
    }

    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

    await ensureSalesOrderExtraColumns();
    // Count query
    const countQuery = `
      SELECT COUNT(DISTINCT so.id) as total 
      FROM sales_orders so
      LEFT JOIN contacts c ON c.id = (
        SELECT c2.id FROM contacts c2
        WHERE (NULLIF(so.customer_code, '') IS NOT NULL AND c2.code = so.customer_code)
           OR (c2.code = so.customer_id)
           OR (so.customer_id REGEXP '^[0-9]+$' AND c2.id = CAST(so.customer_id AS UNSIGNED))
        ORDER BY 
          CASE 
            WHEN NULLIF(so.customer_code, '') IS NOT NULL AND c2.code = so.customer_code THEN 1
            WHEN c2.code = so.customer_id THEN 2
            ELSE 3
          END ASC
        LIMIT 1
      )
      ${whereClause}
    `;
    const [countResult] = await db.query(countQuery, queryParams);
    const total = countResult[0].total;

    // Data query
    const dataQuery = `
      SELECT so.*, COALESCE(NULLIF(so.customer_name, ''), c.contact_name, so.customer_name) as customer_name,
        CASE
          WHEN so.initial_qty IS NULL THEN 'Uninvoiced'
          WHEN so.quantity_pcs = so.initial_qty THEN 'Uninvoiced'
          WHEN so.quantity_pcs > 0 AND so.quantity_pcs < so.initial_qty THEN 'Partial'
          WHEN so.quantity_pcs = 0 THEN 'Invoiced'
          ELSE 'Uninvoiced'
        END AS invoice_status
      FROM sales_orders so
      LEFT JOIN contacts c ON c.id = (
        SELECT c2.id FROM contacts c2
        WHERE (NULLIF(so.customer_code, '') IS NOT NULL AND c2.code = so.customer_code)
           OR (c2.code = so.customer_id)
           OR (so.customer_id REGEXP '^[0-9]+$' AND c2.id = CAST(so.customer_id AS UNSIGNED))
        ORDER BY 
          CASE 
            WHEN NULLIF(so.customer_code, '') IS NOT NULL AND c2.code = so.customer_code THEN 1
            WHEN c2.code = so.customer_id THEN 2
            ELSE 3
          END ASC
        LIMIT 1
      )
      ${whereClause}
      ORDER BY 
        COALESCE(so.is_urgent, 0) DESC,
        CASE
          WHEN so.initial_qty IS NULL THEN 1
          WHEN so.quantity_pcs = so.initial_qty THEN 1
          WHEN so.quantity_pcs > 0 AND so.quantity_pcs < so.initial_qty THEN 2
          WHEN so.quantity_pcs = 0 THEN 3
          ELSE 1
        END ASC,
        COALESCE(NULLIF(so.order_date, ''), '1970-01-01') DESC,
        so.id DESC
      LIMIT ? OFFSET ?
    `;
    const [rows] = await db.query(dataQuery, [...queryParams, numLimit, offset]);

    return {
      data: rows,
      pagination: {
        page: numPage,
        limit: isAll ? total : numLimit,
        total,
        totalPages: isAll ? 1 : Math.ceil(total / numLimit)
      }
    };
  },

  reconcileOrders: async (isFix = false) => {
    const [orders] = await db.query(`
      SELECT id, order_number, customer_code, customer_id, item_code, finish, initial_qty, quantity_pcs, invoice_status
      FROM sales_orders
      ORDER BY id ASC
    `);

    const [invoiceItems] = await db.query(`
      SELECT ii.id, ii.invoice_id, ii.item_code, ii.item_finish, ii.total_pcs, i.invoice_number, i.customer_id
      FROM invoice_items ii
      JOIN invoices i ON ii.invoice_id = i.id
      ORDER BY i.id ASC, ii.id ASC
    `);

    const discrepancies = [];
    let fixedCount = 0;

    for (const so of orders) {
      const initialQty = parseFloat(so.initial_qty) || 0;
      const currentRemaining = parseFloat(so.quantity_pcs) || 0;
      const custCode = String(so.customer_code || '').trim();
      const custId = String(so.customer_id || '').trim();
      const itemCode = String(so.item_code || '').trim();
      const finish = String(so.finish || '').trim();

      const matchingInvoices = invoiceItems.filter((ii) => {
        const iiItem = String(ii.item_code || '').trim();
        const iiFinish = String(ii.item_finish || '').replace(/\s*\(Scrap:.*?\)\s*/gi, '').trim();
        const iiCust = String(ii.customer_id || '').trim();

        const itemMatches = (iiItem === itemCode || itemCode.startsWith(iiItem) || iiItem.startsWith(itemCode));
        const custMatches = (iiCust === custCode || custId.includes(iiCust) || iiCust.includes(custCode));
        const finishMatches = !finish || !iiFinish || iiFinish.toLowerCase() === finish.toLowerCase();

        return itemMatches && custMatches && finishMatches;
      });

      const totalInvoicedPcs = matchingInvoices.reduce((sum, inv) => sum + (parseFloat(inv.total_pcs) || 0), 0);
      const expectedRemaining = Math.max(0, initialQty - totalInvoicedPcs);

      if (Math.abs(currentRemaining - expectedRemaining) > 0.001) {
        let expectedStatus = 'Uninvoiced';
        if (expectedRemaining <= 0) {
          expectedStatus = 'Invoiced';
        } else if (expectedRemaining < initialQty) {
          expectedStatus = 'Partial';
        }

        discrepancies.push({
          so_id: so.id,
          customer: custCode || custId,
          item: itemCode,
          finish: finish,
          initial_qty: initialQty,
          total_invoiced_pcs: totalInvoicedPcs,
          current_qty: currentRemaining,
          expected_qty: expectedRemaining,
          current_status: so.invoice_status,
          expected_status: expectedStatus,
          invoices: matchingInvoices.map((m) => `${m.invoice_number} (${m.total_pcs} pcs)`).join(', ') || 'None',
        });

        if (isFix) {
          await db.query(
            'UPDATE sales_orders SET quantity_pcs = ?, invoice_status = ? WHERE id = ?',
            [expectedRemaining, expectedStatus, so.id]
          );
          fixedCount++;
        }
      }
    }

    return {
      total_orders_checked: orders.length,
      discrepancy_count: discrepancies.length,
      fixed_count: fixedCount,
      is_fixed: isFix,
      discrepancies,
    };
  },
};

module.exports = SalesOrder;