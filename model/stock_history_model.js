const db = require('../config/db');

let partyColPromise = null;
let hasPartyCol = false;

const ensurePartyColumn = async () => {
  if (!partyColPromise) {
    partyColPromise = (async () => {
      try {
        const [found] = await db.query("SHOW COLUMNS FROM stock_history LIKE 'party_name'");
        if (found && found.length > 0) {
          hasPartyCol = true;
          return true;
        }
        await db.query(
          'ALTER TABLE stock_history ADD COLUMN party_name VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL AFTER invoice_number'
        );
        hasPartyCol = true;
        return true;
      } catch (err) {
        if (err && (err.code === 'ER_DUP_FIELDNAME' || String(err.message || '').includes('Duplicate column'))) {
          hasPartyCol = true;
          return true;
        }
        partyColPromise = null;
        return false;
      }
    })();
  }
  return partyColPromise;
};

ensurePartyColumn().catch(() => {});

const resolvePartyName = async (conn, { invoiceType, partyIdentifier }) => {
  const cleanId = partyIdentifier !== undefined && partyIdentifier !== null
    ? String(partyIdentifier).trim()
    : '';
  if (!cleanId) return null;

  const runner = conn || db;
  const preferredType = invoiceType === 'SALES' ? 'Customer' : 'Supplier';
  try {
    const [rows] = await runner.query(
      `SELECT contact_name, code
       FROM contacts
       WHERE code COLLATE utf8mb4_general_ci = CONVERT(? USING utf8mb4) COLLATE utf8mb4_general_ci
          OR contact_name COLLATE utf8mb4_general_ci = CONVERT(? USING utf8mb4) COLLATE utf8mb4_general_ci
          OR CAST(id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_general_ci = CONVERT(? USING utf8mb4) COLLATE utf8mb4_general_ci
       ORDER BY (type = ?) DESC, id DESC
       LIMIT 1`,
      [cleanId, cleanId, cleanId, preferredType]
    );
    if (rows && rows.length > 0) {
      const name = rows[0].contact_name && String(rows[0].contact_name).trim();
      const code = rows[0].code && String(rows[0].code).trim();
      return name || code || cleanId;
    }
  } catch (err) {
    // Fallback to raw identifier if lookup fails
  }
  return cleanId;
};

const getPartyNameSelectExpr = () => {
  const C = 'COLLATE utf8mb4_general_ci';
  const lookupExpr = `
    CASE
      WHEN sh.invoice_type = 'SALES' AND NULLIF(TRIM(sh.invoice_number), '') IS NOT NULL THEN (
        SELECT COALESCE(
          NULLIF(TRIM((
            SELECT c.contact_name ${C}
            FROM contacts c
            WHERE c.code ${C} = i.customer_id ${C}
               OR c.contact_name ${C} = i.customer_id ${C}
               OR CAST(c.id AS CHAR CHARACTER SET utf8mb4) ${C} = i.customer_id ${C}
            ORDER BY (c.type = 'Customer') DESC, c.id DESC
            LIMIT 1
          ) ${C}), ''),
          NULLIF(TRIM(i.customer_id ${C}), '')
        )
        FROM invoices i
        WHERE i.invoice_number ${C} = sh.invoice_number ${C}
        ORDER BY i.id DESC
        LIMIT 1
      )
      WHEN sh.invoice_type = 'PURCHASE' AND NULLIF(TRIM(sh.invoice_number), '') IS NOT NULL THEN (
        SELECT COALESCE(
          NULLIF(TRIM((
            SELECT c.contact_name ${C}
            FROM contacts c
            WHERE c.code ${C} = pi.user ${C}
               OR c.contact_name ${C} = pi.user ${C}
               OR c.code ${C} = pi.code_user ${C}
               OR c.contact_name ${C} = pi.code_user ${C}
            ORDER BY (c.type = 'Supplier') DESC, c.id DESC
            LIMIT 1
          ) ${C}), ''),
          NULLIF(TRIM(pi.user ${C}), ''),
          NULLIF(TRIM(pi.code_user ${C}), '')
        )
        FROM purchase_invoices pi
        WHERE pi.invoice_number ${C} = sh.invoice_number ${C}
        ORDER BY pi.id DESC
        LIMIT 1
      )
      ELSE NULL
    END
  `;
  return hasPartyCol
    ? `COALESCE(NULLIF(TRIM(sh.party_name ${C}), ''), ${lookupExpr}) AS party_name`
    : `(${lookupExpr}) AS party_name`;
};

const StockHistory = {
  ensurePartyColumn,
  hasPartyColumn: () => hasPartyCol,
  resolvePartyName,

  insertWithConnection: async (connection, data) => {
    const runner = connection || db;
    const {
      item_code,
      transaction_type,
      invoice_type,
      invoice_number,
      party_name,
      quantity_pcs,
      quantity_kg,
      movement_date,
      note,
      user_id
    } = data;

    if (hasPartyCol) {
      const query = `
        INSERT INTO stock_history
        (item_code, transaction_type, invoice_type, invoice_number, party_name,
         quantity_pcs, quantity_kg, movement_date, note, user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;
      const values = [
        item_code,
        transaction_type,
        invoice_type,
        invoice_number || null,
        party_name || null,
        quantity_pcs || 0,
        quantity_kg || 0,
        movement_date,
        note || null,
        user_id || null
      ];
      const [result] = await runner.query(query, values);
      return result.insertId;
    }

    const query = `
      INSERT INTO stock_history
      (item_code, transaction_type, invoice_type, invoice_number,
       quantity_pcs, quantity_kg, movement_date, note, user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;
    const values = [
      item_code,
      transaction_type,
      invoice_type,
      invoice_number || null,
      quantity_pcs || 0,
      quantity_kg || 0,
      movement_date,
      note || null,
      user_id || null
    ];
    const [result] = await runner.query(query, values);
    return result.insertId;
  },

  create: async (data) => {
    await ensurePartyColumn();
    const insertId = await StockHistory.insertWithConnection(db, data);
    return { id: insertId, ...data };
  },

  findByItemCode: async (itemCode, filters = {}) => {
    await ensurePartyColumn();
    let whereClause = ' WHERE sh.item_code = ?';
    const values = [itemCode];

    if (filters.start_date) {
      whereClause += ' AND sh.movement_date >= ?';
      values.push(filters.start_date);
    }

    if (filters.end_date) {
      whereClause += ' AND sh.movement_date <= ?';
      values.push(filters.end_date);
    }

    if (filters.transaction_type) {
      whereClause += ' AND sh.transaction_type = ?';
      values.push(filters.transaction_type);
    }

    if (filters.invoice_type) {
      whereClause += ' AND sh.invoice_type = ?';
      values.push(filters.invoice_type);
    }

    // Count query for pagination
    const [countResult] = await db.query('SELECT COUNT(*) as total FROM stock_history sh' + whereClause, values);
    const total = countResult[0].total;

    let query = `SELECT sh.*, ${getPartyNameSelectExpr()} FROM stock_history sh${whereClause} ORDER BY sh.movement_date DESC, sh.created_at DESC`;
    const dataValues = [...values];

    if (filters.limit) {
      query += ' LIMIT ?';
      dataValues.push(parseInt(filters.limit));

      if (filters.offset !== undefined) {
        query += ' OFFSET ?';
        dataValues.push(parseInt(filters.offset));
      }
    }

    const [rows] = await db.query(query, dataValues);
    return { rows, total };
  },

  findAll: async (filters = {}) => {
    await ensurePartyColumn();
    let query = `SELECT sh.*, ${getPartyNameSelectExpr()} FROM stock_history sh WHERE 1=1`;
    const values = [];

    if (filters.item_code) {
      query += ' AND sh.item_code = ?';
      values.push(filters.item_code);
    }

    if (filters.start_date) {
      query += ' AND sh.movement_date >= ?';
      values.push(filters.start_date);
    }

    if (filters.end_date) {
      query += ' AND sh.movement_date <= ?';
      values.push(filters.end_date);
    }

    if (filters.transaction_type) {
      query += ' AND sh.transaction_type = ?';
      values.push(filters.transaction_type);
    }

    if (filters.invoice_type) {
      query += ' AND sh.invoice_type = ?';
      values.push(filters.invoice_type);
    }

    query += ' ORDER BY sh.movement_date DESC, sh.created_at DESC';

    if (filters.limit) {
      query += ' LIMIT ?';
      values.push(parseInt(filters.limit));

      if (filters.offset) {
        query += ' OFFSET ?';
        values.push(parseInt(filters.offset));
      }
    }

    const [rows] = await db.query(query, values);
    return rows;
  },

  getSummaryByItemCode: async (itemCode, filters = {}) => {
    let query = `
      SELECT
        item_code,
        SUM(CASE WHEN transaction_type = 'CREDIT' THEN quantity_pcs ELSE 0 END) AS total_credit_pcs,
        SUM(CASE WHEN transaction_type = 'DEBIT'  THEN quantity_pcs ELSE 0 END) AS total_debit_pcs,
        SUM(CASE WHEN transaction_type = 'CREDIT' THEN quantity_kg  ELSE 0 END) AS total_credit_kg,
        SUM(CASE WHEN transaction_type = 'DEBIT'  THEN quantity_kg  ELSE 0 END) AS total_debit_kg,
        COUNT(*) AS total_transactions,
        MIN(movement_date) AS first_movement_date,
        MAX(movement_date) AS last_movement_date
      FROM stock_history
      WHERE item_code = ?
    `;

    const values = [itemCode];

    if (filters.start_date) {
      query += ' AND movement_date >= ?';
      values.push(filters.start_date);
    }

    if (filters.end_date) {
      query += ' AND movement_date <= ?';
      values.push(filters.end_date);
    }

    const [rows] = await db.query(query, values);
    return rows[0] || null;
  },

  getCurrentStockByItemCode: async (itemCode) => {
    const [rows] = await db.query(
      'SELECT stock_quantity, stock_kg FROM master_items WHERE item_code = ? LIMIT 1',
      [itemCode]
    );

    if (!rows || rows.length === 0) {
      return {
        current_stock_pcs: 0,
        current_stock_kg: 0
      };
    }

    return {
      current_stock_pcs: parseFloat(rows[0].stock_quantity || 0),
      current_stock_kg: parseFloat(rows[0].stock_kg || 0)
    };
  }
};

module.exports = StockHistory;

