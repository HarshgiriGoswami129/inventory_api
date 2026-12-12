const db = require('../config/db');
const { recalculateSupplierKGBalances, recalculateSupplierPIBalances } = require('../utils/supplier_balance_helper');
const { recalculateCustomerBalances } = require('../utils/customer_balance_helper');

const sanitizeDate = (val) => {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  return val;
};
const dateFields = new Set(['date', 'due_date', 'note_date', 'opening_due_date']);

const validContactColumns = new Set([
  'contact_name', 'type', 'code', 'email', 'image_url', 'address', 'category_type', 'updated_by'
]);

const validCustomerDetailColumns = new Set([
  'credit_period', 'billing_address', 'delivery_address', 'gstin', 'pan',
  'place_of_supply', 'reverse_charge', 'type_of_registration', 'total_amount',
  'notes', 'payment', 'date', 'order_follow_up', 'no_1', 'no_2', 'category_type',
  'opening_no_1', 'opening_no_2', 'opening_balance', 'opening_due_date',
  'transport', 'flies', 'b2b', 'sales_type', 'brand_codes', 'is_job_work'
]);

const validSupplierDetailColumns = new Set([
  'credit_limit', 'division', 'due_date', 'payment_status', 'note', 'total_amount',
  'notes', 'payment', 'date', 'order_follow_up', 'note_date', 'category_type',
  'no_1', 'no_2', 'opening_no_1', 'opening_no_2', 'opening_balance', 'opening_due_date',
  'material_type', 'opening_net_kg', 'total_net_kg'
]);

const CUSTOMER_TEXT_EXTRA_COLS = ['transport', 'flies', 'b2b', 'sales_type', 'brand_codes'];

const normalizeBrandCodesValue = (val) => {
  if (val === undefined || val === null || val === '') return null;
  let arr = [];
  if (Array.isArray(val)) {
    arr = val;
  } else if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) arr = parsed;
      } catch (e) {
        arr = trimmed.split(',');
      }
    } else {
      arr = trimmed.split(',');
    }
  }
  const seen = new Set();
  const cleaned = [];
  for (const item of arr) {
    const s = String(item ?? '').trim();
    if (s && !seen.has(s.toLowerCase())) {
      seen.add(s.toLowerCase());
      cleaned.push(s);
    }
  }
  return cleaned.length > 0 ? JSON.stringify(cleaned) : null;
};

let contactExtraColPromise = null;
const ensureTableColumn = async (tableName, columnName, alterSql) => {
  try {
    const [cols] = await db.query(`SHOW COLUMNS FROM ${tableName} LIKE ?`, [columnName]);
    if (cols && cols.length > 0) return true;
    await db.query(alterSql);
    return true;
  } catch (err) {
    if (err && (err.code === 'ER_DUP_FIELDNAME' || String(err.message || '').includes('Duplicate column'))) {
      return true;
    }
    console.warn(`Could not ensure ${tableName}.${columnName}:`, err.message);
    return false;
  }
};

const ensureContactExtraColumns = async () => {
  if (!contactExtraColPromise) {
    contactExtraColPromise = (async () => {
      const [
        customerHasOpeningDueDate,
        supplierHasOpeningDueDate,
        receiptsHasAccountType,
        customerHasIsJobWork,
        jobWorkHasCustomerId,
        transport,
        flies,
        b2b,
        sales_type,
        brand_codes,
      ] = await Promise.all([
        ensureTableColumn(
          'customer_details',
          'opening_due_date',
          'ALTER TABLE customer_details ADD COLUMN opening_due_date DATE DEFAULT NULL AFTER opening_balance'
        ),
        ensureTableColumn(
          'supplier_details',
          'opening_due_date',
          'ALTER TABLE supplier_details ADD COLUMN opening_due_date DATE DEFAULT NULL AFTER opening_balance'
        ),
        ensureTableColumn(
          'receipts',
          'account_type',
          'ALTER TABLE receipts ADD COLUMN account_type VARCHAR(20) DEFAULT NULL AFTER account_id'
        ),
        ensureTableColumn(
          'customer_details',
          'is_job_work',
          'ALTER TABLE customer_details ADD COLUMN is_job_work TINYINT(1) NOT NULL DEFAULT 0'
        ),
        ensureTableColumn(
          'job_work',
          'customer_id',
          'ALTER TABLE job_work ADD COLUMN customer_id INT(11) DEFAULT NULL'
        ),
        ...CUSTOMER_TEXT_EXTRA_COLS.map((col) =>
          ensureTableColumn(
            'customer_details',
            col,
            col === 'brand_codes'
              ? 'ALTER TABLE customer_details ADD COLUMN brand_codes TEXT DEFAULT NULL'
              : `ALTER TABLE customer_details ADD COLUMN ${col} VARCHAR(255) DEFAULT NULL`
          )
        ),
      ]);

      const customerExtraCols = { transport, flies, b2b, sales_type, brand_codes };
      const allReady =
        customerHasOpeningDueDate &&
        supplierHasOpeningDueDate &&
        receiptsHasAccountType &&
        customerHasIsJobWork &&
        jobWorkHasCustomerId &&
        CUSTOMER_TEXT_EXTRA_COLS.every((col) => customerExtraCols[col]);
      if (!allReady) {
        contactExtraColPromise = null;
      }
      return {
        customerHasOpeningDueDate,
        supplierHasOpeningDueDate,
        receiptsHasAccountType,
        customerHasIsJobWork,
        jobWorkHasCustomerId,
        customerExtraCols,
      };
    })();
  }
  return contactExtraColPromise;
};

const toJobWorkFlag = (val) =>
  val === true || val === 1 || val === '1' || val === 'true' ? 1 : 0;

const getCustomerLedgerTotalSql = ({ jobWorkHasCustomerId } = {}) => {
  const jwAddSql = jobWorkHasCustomerId
    ? "\n                  + COALESCE((SELECT SUM(COALESCE(jw.total_rs, 0)) FROM job_work jw WHERE jw.customer_id = c.id), 0)"
    : '';
  return `
            CASE 
              WHEN c.type = 'Customer' THEN 
                ROUND(
                  COALESCE(cd.opening_balance, COALESCE(cd.opening_no_1, 0) + COALESCE(cd.opening_no_2, 0), 0)
                  + COALESCE((SELECT SUM(COALESCE(i.grand_total, 0)) FROM invoices i WHERE i.customer_id = c.code), 0)${jwAddSql}
                  - COALESCE((SELECT SUM(ABS(COALESCE(r.amount, 0))) FROM receipts r WHERE r.contact_id = c.id), 0),
                  2
                )
              ELSE COALESCE(sd.total_amount, 0)
            END AS total_amount`;
};

const getCustomerLedgerSplitSql = ({ receiptsHasAccountType, jobWorkHasCustomerId } = {}) => {
  const accountTypeExpr = receiptsHasAccountType
    ? "UPPER(TRIM(COALESCE(r.account_type, '')))"
    : "''";
  const isNo1Cond = `(
    ${accountTypeExpr} = 'NO_1'
    OR r.account_id = 1
    OR UPPER(COALESCE(a.account_name, '')) LIKE '%NO_1%'
    OR UPPER(COALESCE(a.account_name, '')) LIKE '%NO 1%'
    OR UPPER(COALESCE(a.account_name, '')) LIKE '%NO.1%'
    OR UPPER(COALESCE(a.account_name, '')) LIKE '%NO1%'
  )`;
  const isNo2Cond = `(
    ${accountTypeExpr} = 'NO_2'
    OR r.account_id = 2
    OR UPPER(COALESCE(a.account_name, '')) LIKE '%NO_2%'
    OR UPPER(COALESCE(a.account_name, '')) LIKE '%NO 2%'
    OR UPPER(COALESCE(a.account_name, '')) LIKE '%NO.2%'
    OR UPPER(COALESCE(a.account_name, '')) LIKE '%NO2%'
  )`;

  return `
            CASE
              WHEN c.type = 'Customer' THEN
                ROUND(
                  COALESCE(cd.opening_no_1, 0)
                  + COALESCE((SELECT SUM(COALESCE(i.reference_no_1, 0)) FROM invoices i WHERE i.customer_id = c.code), 0)
                  - COALESCE((
                      SELECT SUM(ABS(COALESCE(r.amount, 0)))
                      FROM receipts r
                      LEFT JOIN accounts a ON r.account_id = a.id
                      WHERE r.contact_id = c.id AND ${isNo1Cond}
                    ), 0),
                  2
                )
              ELSE COALESCE(sd.no_1, 0)
            END AS no_1,
            CASE
              WHEN c.type = 'Customer' THEN
                ROUND(
                  COALESCE(cd.opening_no_2, 0)
                  + COALESCE((SELECT SUM(COALESCE(i.reference_no_2, 0)) FROM invoices i WHERE i.customer_id = c.code), 0)${
                    jobWorkHasCustomerId
                      ? "\n                  + COALESCE((SELECT SUM(COALESCE(jw.total_rs, 0)) FROM job_work jw WHERE jw.customer_id = c.id), 0)"
                      : ''
                  }
                  - COALESCE((
                      SELECT SUM(ABS(COALESCE(r.amount, 0)))
                      FROM receipts r
                      LEFT JOIN accounts a ON r.account_id = a.id
                      WHERE r.contact_id = c.id AND NOT ${isNo1Cond} AND ${isNo2Cond}
                    ), 0),
                  2
                )
              ELSE COALESCE(sd.no_2, 0)
            END AS no_2`;
};

const getOpeningDueDateSelectSql = ({
  customerHasOpeningDueDate,
  supplierHasOpeningDueDate,
  customerHasIsJobWork,
  customerExtraCols = {},
}) => {
  const openingDateSql =
    customerHasOpeningDueDate && supplierHasOpeningDueDate
      ? "COALESCE(DATE_FORMAT(cd.opening_due_date, '%Y-%m-%d'), DATE_FORMAT(sd.opening_due_date, '%Y-%m-%d')) AS opening_due_date"
      : customerHasOpeningDueDate
      ? "DATE_FORMAT(cd.opening_due_date, '%Y-%m-%d') AS opening_due_date"
      : supplierHasOpeningDueDate
      ? "DATE_FORMAT(sd.opening_due_date, '%Y-%m-%d') AS opening_due_date"
      : 'NULL AS opening_due_date';

  const textExtraSql = CUSTOMER_TEXT_EXTRA_COLS.map((col) =>
    customerExtraCols[col] ? `cd.${col} AS ${col}` : `NULL AS ${col}`
  ).join(', ');

  const isJobWorkSql = customerHasIsJobWork
    ? 'COALESCE(cd.is_job_work, 0) AS is_job_work'
    : '0 AS is_job_work';

  return `${openingDateSql}, ${textExtraSql}, ${isJobWorkSql}`;
};

ensureContactExtraColumns().catch(() => {});

const Contact = {
  // --- REWRITTEN create function ---
  create: async (contactData) => {
    const { customerHasOpeningDueDate, supplierHasOpeningDueDate, customerHasIsJobWork, customerExtraCols } = await ensureContactExtraColumns();
    const { type, ...baseData } = contactData;
    const connection = await db.getConnection();

    try {
      await connection.beginTransaction();

      // 1. Create the base contact record
      const { contact_name, code, email, image_url, address, created_by } = baseData;
      const contactQuery = 'INSERT INTO contacts (contact_name, type, code, email, image_url, address, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)';
      const [result] = await connection.query(contactQuery, [contact_name, type, code, email, image_url, address, created_by]);
      const contactId = result.insertId;

      // 2. Based on the type, insert into the correct details table
      if (type === 'Customer') {
        // Add the new fields here
        const {
          credit_period, billing_address, delivery_address, gstin, pan,
          place_of_supply, reverse_charge, type_of_registration, total_amount,
          // ADD these new fields
          notes, payment, date, order_follow_up, no_1, no_2, opening_due_date,
          transport, flies, b2b, sales_type, brand_codes, is_job_work
        } = baseData.details || {};

        // Update the INSERT query
        const opNo1 = baseData.details?.opening_no_1 !== undefined && baseData.details?.opening_no_1 !== "" ? (parseFloat(baseData.details.opening_no_1) || 0) : (parseFloat(no_1) || 0);
        const opNo2 = baseData.details?.opening_no_2 !== undefined && baseData.details?.opening_no_2 !== "" ? (parseFloat(baseData.details.opening_no_2) || 0) : (parseFloat(no_2) || 0);
        const opBal = baseData.details?.opening_balance !== undefined && baseData.details?.opening_balance !== "" ? (parseFloat(baseData.details.opening_balance) || 0) : (total_amount !== undefined && total_amount !== "" ? (parseFloat(total_amount) || 0) : (opNo1 + opNo2));
        const opDueDate = sanitizeDate(opening_due_date ?? baseData.opening_due_date);

        const extraColValues = {
          transport: (transport ?? baseData.transport ?? '') || null,
          flies: (flies ?? baseData.flies ?? '') || null,
          b2b: (b2b ?? baseData.b2b ?? '') || null,
          sales_type: (sales_type ?? baseData.sales_type ?? '') || null,
          brand_codes: normalizeBrandCodesValue(brand_codes ?? baseData.brand_codes),
        };
        const enabledExtraCols = CUSTOMER_TEXT_EXTRA_COLS.filter((col) => customerExtraCols[col]);

        const isJobWorkVal = toJobWorkFlag(is_job_work ?? baseData.is_job_work ?? baseData.isJobWork);
        const customerCols = [
          'contact_id', 'credit_period', 'billing_address', 'delivery_address', 'gstin', 'pan',
          'place_of_supply', 'reverse_charge', 'type_of_registration', 'total_amount',
          'notes', 'payment', 'date', 'order_follow_up', 'no_1', 'no_2', 'opening_no_1', 'opening_no_2', 'opening_balance',
          ...(customerHasOpeningDueDate ? ['opening_due_date'] : []),
          ...(customerHasIsJobWork ? ['is_job_work'] : []),
          ...enabledExtraCols,
        ];
        const customerVals = [
          contactId, credit_period, billing_address, delivery_address, gstin, pan,
          place_of_supply, reverse_charge, type_of_registration, total_amount !== undefined && total_amount !== "" ? total_amount : opBal,
          notes, payment, sanitizeDate(date), order_follow_up, no_1 !== undefined && no_1 !== "" ? no_1 : opNo1, no_2 !== undefined && no_2 !== "" ? no_2 : opNo2,
          opNo1, opNo2, opBal,
          ...(customerHasOpeningDueDate ? [opDueDate] : []),
          ...(customerHasIsJobWork ? [isJobWorkVal] : []),
          ...enabledExtraCols.map((col) => extraColValues[col]),
        ];
        const customerQuery = `INSERT INTO customer_details (${customerCols.join(', ')}) VALUES (${customerCols.map(() => '?').join(', ')})`;

        await connection.query(customerQuery, customerVals);
      }
      else if (type === 'Supplier') {
        // Add the new fields here
        const {
          credit_limit, division, due_date, payment_status, note, total_amount,
          // ADD these new fields
          notes, payment, date, order_follow_up, note_date,
          no_1, no_2, opening_due_date,
          material_type, opening_net_kg
        } = baseData.details || {};

        // Update the INSERT query
        const opNo1 = baseData.details?.opening_no_1 !== undefined && baseData.details?.opening_no_1 !== "" ? (parseFloat(baseData.details.opening_no_1) || 0) : (parseFloat(no_1) || 0);
        const opNo2 = baseData.details?.opening_no_2 !== undefined && baseData.details?.opening_no_2 !== "" ? (parseFloat(baseData.details.opening_no_2) || 0) : (parseFloat(no_2) || 0);
        const opBal = baseData.details?.opening_balance !== undefined && baseData.details?.opening_balance !== "" ? (parseFloat(baseData.details.opening_balance) || 0) : (total_amount !== undefined && total_amount !== "" ? (parseFloat(total_amount) || 0) : (opNo1 + opNo2));
        const opNetKg = parseFloat(opening_net_kg || baseData.details?.opening_net_kg || 0) || 0;
        const matType = material_type || baseData.details?.material_type || null;
        const opDueDate = sanitizeDate(opening_due_date ?? baseData.opening_due_date);

        const supplierCols = [
          'contact_id', 'credit_limit', 'division', 'due_date', 'payment_status', 'note', 'total_amount',
          'notes', 'payment', 'date', 'order_follow_up', 'note_date', 'no_1', 'no_2', 'opening_no_1', 'opening_no_2', 'opening_balance',
          ...(supplierHasOpeningDueDate ? ['opening_due_date'] : []),
          'material_type', 'opening_net_kg', 'total_net_kg'
        ];
        const supplierVals = [
          contactId, credit_limit, division, sanitizeDate(due_date), payment_status, note, total_amount !== undefined && total_amount !== "" ? total_amount : opBal,
          notes, payment, sanitizeDate(date), order_follow_up, sanitizeDate(note_date), no_1 !== undefined && no_1 !== "" ? no_1 : opNo1, no_2 !== undefined && no_2 !== "" ? no_2 : opNo2,
          opNo1, opNo2, opBal,
          ...(supplierHasOpeningDueDate ? [opDueDate] : []),
          matType, opNetKg, opNetKg
        ];
        const supplierQuery = `INSERT INTO supplier_details (${supplierCols.join(', ')}) VALUES (${supplierCols.map(() => '?').join(', ')})`;

        await connection.query(supplierQuery, supplierVals);
      }

      await connection.commit();
      return { id: contactId, ...contactData };

    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  // --- Find by ID function ---
  findById: async (id) => {
    const colState = await ensureContactExtraColumns();
    const openingDueDateSelect = getOpeningDueDateSelectSql(colState);
    const totalAmountSql = getCustomerLedgerTotalSql(colState);
    const splitSql = getCustomerLedgerSplitSql(colState);
    const query = `
        SELECT
            c.*,
            cd.credit_period, cd.billing_address, cd.delivery_address, cd.gstin, cd.pan, 
            cd.place_of_supply, cd.reverse_charge, cd.type_of_registration,
            ${totalAmountSql},
            cd.notes, cd.payment, cd.date, cd.order_follow_up,
            COALESCE(cd.opening_no_1, sd.opening_no_1, 0) AS opening_no_1,
            COALESCE(cd.opening_no_2, sd.opening_no_2, 0) AS opening_no_2,
            COALESCE(cd.opening_balance, sd.opening_balance, 0) AS opening_balance,
            ${openingDueDateSelect},
            ${splitSql},
            sd.credit_limit, sd.division, sd.due_date, sd.payment_status, sd.note, sd.note_date,
            sd.material_type, sd.opening_net_kg, sd.total_net_kg,
            COALESCE(
                (
                    SELECT DATEDIFF(CURDATE(), i.invoice_date)
                    FROM invoices i
                    WHERE i.customer_id = c.code
                    AND i.remaining_amount > 0
                    ORDER BY i.created_at DESC, i.id DESC
                    LIMIT 1
                ),
                0
            ) AS days_overdue
        FROM contacts c
        LEFT JOIN customer_details cd ON c.id = cd.contact_id
        LEFT JOIN supplier_details sd ON c.id = sd.contact_id
        WHERE c.id = ?
    `;
    const [rows] = await db.query(query, [id]);
    return rows.length > 0 ? rows[0] : null;
  },

  // --- REWRITTEN findAll function ---
  findAll: async () => {
    const colState = await ensureContactExtraColumns();
    const openingDueDateSelect = getOpeningDueDateSelectSql(colState);
    const totalAmountSql = getCustomerLedgerTotalSql(colState);
    const splitSql = getCustomerLedgerSplitSql(colState);
    const query = `
        SELECT
            c.*,
            cd.credit_period, cd.billing_address, cd.delivery_address, cd.gstin, cd.pan, 
            cd.place_of_supply, cd.reverse_charge, cd.type_of_registration,
            ${totalAmountSql},
            cd.notes, cd.payment, cd.date, cd.order_follow_up,
            COALESCE(cd.opening_no_1, sd.opening_no_1, 0) AS opening_no_1,
            COALESCE(cd.opening_no_2, sd.opening_no_2, 0) AS opening_no_2,
            COALESCE(cd.opening_balance, sd.opening_balance, 0) AS opening_balance,
            ${openingDueDateSelect},
            ${splitSql},
            sd.credit_limit, sd.division, sd.due_date, sd.payment_status, sd.note, sd.note_date,
            sd.material_type, sd.opening_net_kg, sd.total_net_kg,
            COALESCE(
                (
                    SELECT DATEDIFF(CURDATE(), i.invoice_date)
                    FROM invoices i
                    WHERE i.customer_id = c.code
                    AND i.remaining_amount > 0
                    ORDER BY i.created_at DESC, i.id DESC
                    LIMIT 1
                ),
                0
            ) AS overdue_days,
            (
                SELECT i.invoice_number
                FROM invoices i
                WHERE i.customer_id = c.code
                AND i.remaining_amount > 0
                ORDER BY i.created_at DESC, i.id DESC
                LIMIT 1
            ) AS invoice_number,
            (
                SELECT i.remaining_amount
                FROM invoices i
                WHERE i.customer_id = c.code
                AND i.remaining_amount > 0
                ORDER BY i.created_at DESC, i.id DESC
                LIMIT 1
            ) AS remaining_amount
        FROM contacts c
        LEFT JOIN customer_details cd ON c.id = cd.contact_id
        LEFT JOIN supplier_details sd ON c.id = sd.contact_id
        ORDER BY c.contact_name ASC, c.id ASC
    `;
    const [rows] = await db.query(query);
    return rows;
  },


  update: async (id, updateData) => {
    const colState = await ensureContactExtraColumns();
    const { customerHasOpeningDueDate, supplierHasOpeningDueDate, customerHasIsJobWork, customerExtraCols } = colState;
    const openingDueDateSelect = getOpeningDueDateSelectSql(colState);
    const connection = await db.getConnection();

    try {
      await connection.beginTransaction();

      // Update base contact data
      const { type, details, ...baseData } = updateData;

      if (Object.keys(baseData).length > 0) {
        // Build dynamic SET clause for contacts table
        const fields = [];
        const values = [];
        for (const [key, value] of Object.entries(baseData)) {
          if (value !== undefined && key !== 'id' && validContactColumns.has(key)) {
            fields.push(`${key} = ?`);
            values.push(value);
          }
        }

        if (fields.length > 0) {
          values.push(id);
          const updateContactQuery = `UPDATE contacts SET ${fields.join(', ')} WHERE id = ?`;
          await connection.query(updateContactQuery, values);
        }
      }

      // Update customer_details or supplier_details based on type
      if (type === 'Customer' && details && Object.keys(details).length > 0) {
        const customerFields = [];
        const customerValues = [];
        for (const [key, value] of Object.entries(details)) {
          if (!validCustomerDetailColumns.has(key)) continue;
          if (key === 'opening_due_date' && !customerHasOpeningDueDate) continue;
          if (key === 'is_job_work' && !customerHasIsJobWork) continue;
          if (CUSTOMER_TEXT_EXTRA_COLS.includes(key) && !customerExtraCols[key]) continue;
          const val =
            key === 'brand_codes'
              ? normalizeBrandCodesValue(value)
              : key === 'is_job_work'
                ? toJobWorkFlag(value)
                : dateFields.has(key)
                  ? sanitizeDate(value)
                  : value;

          customerFields.push(`${key} = ?`);
          customerValues.push(val);
        }
        if (customerFields.length > 0) {
          customerValues.push(id); // contact_id
          const updateCustomerQuery = `UPDATE customer_details SET ${customerFields.join(', ')} WHERE contact_id = ?`;
          await connection.query(updateCustomerQuery, customerValues);
        }

        // Deterministically sync live total_amount, no_1, no_2 & FIFO remaining_amount
        try {
          await recalculateCustomerBalances(id, connection);
        } catch (cbErr) {
          console.warn('Error recalculating customer balance on update:', cbErr.message);
        }
      } else if (type === 'Supplier' && details && Object.keys(details).length > 0) {
        const supplierFields = [];
        const supplierValues = [];

        // Auto-set note_date to current date when note is updated
        if (details.note !== undefined && !details.note_date) {
          details.note_date = new Date().toISOString().split('T')[0]; // YYYY-MM-DD format
        }

        for (const [key, value] of Object.entries(details)) {
          if (!validSupplierDetailColumns.has(key)) continue;
          if (key === 'opening_due_date' && !supplierHasOpeningDueDate) continue;
          supplierFields.push(`${key} = ?`);
          supplierValues.push(dateFields.has(key) ? sanitizeDate(value) : value);
        }
        supplierValues.push(id); // contact_id
        const updateSupplierQuery = `UPDATE supplier_details SET ${supplierFields.join(', ')} WHERE contact_id = ?`;
        await connection.query(updateSupplierQuery, supplierValues);

        // Recalculate supplier FIFO Rupee balances whenever opening balance / details change
        try {
          await recalculateSupplierPIBalances(id, connection);
        } catch (piErr) {
          console.warn('Error recalculating supplier PI balance on update:', piErr);
        }

        // If material_type or opening_net_kg was modified, recalculate FIFO Net KG
        if (details.material_type !== undefined || details.opening_net_kg !== undefined) {
          try {
            await recalculateSupplierKGBalances(id, connection);
          } catch (kgErr) {
            console.warn('Error recalculating supplier KG balance on update:', kgErr);
          }
        }
      }

      await connection.commit();

      // Return the updated contact row with joined details (optional)
      // UPDATED query to select total_amount
      const totalAmountSql = getCustomerLedgerTotalSql(colState);
      const splitSql = getCustomerLedgerSplitSql(colState);
      const [rows] = await connection.query(
        `SELECT c.*, cd.credit_period, cd.billing_address, cd.delivery_address, cd.gstin, cd.pan, 
     cd.place_of_supply, cd.reverse_charge, cd.type_of_registration,
            ${totalAmountSql},
            cd.notes, cd.payment, cd.date, cd.order_follow_up,
            COALESCE(cd.opening_no_1, sd.opening_no_1, 0) AS opening_no_1,
            COALESCE(cd.opening_no_2, sd.opening_no_2, 0) AS opening_no_2,
            COALESCE(cd.opening_balance, sd.opening_balance, 0) AS opening_balance,
            ${openingDueDateSelect},
            ${splitSql},
     sd.credit_limit, sd.division, sd.due_date, sd.payment_status, sd.note, sd.note_date,
     sd.material_type, sd.opening_net_kg, sd.total_net_kg
     FROM contacts c
     LEFT JOIN customer_details cd ON c.id = cd.contact_id
     LEFT JOIN supplier_details sd ON c.id = sd.contact_id
     WHERE c.id = ?`, [id]
      );

      return rows[0];
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },


  delete: async (id) => {
    const connection = await db.getConnection();

    try {
      await connection.beginTransaction();

      // Delete from customer_details and supplier_details if exists
      await connection.query('DELETE FROM customer_details WHERE contact_id = ?', [id]);
      await connection.query('DELETE FROM supplier_details WHERE contact_id = ?', [id]);

      // Delete from base contacts table
      await connection.query('DELETE FROM contacts WHERE id = ?', [id]);

      await connection.commit();

      return;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  findAllContactCodes: async () => {
    const [rows] = await db.query(
      "SELECT DISTINCT code, contact_name, type FROM contacts WHERE code IS NOT NULL AND code != '' ORDER BY code"
    );
    return rows;
  },

  // Delete all customers (contacts with type='Customer')
  deleteAllCustomers: async () => {
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      // Get count before deleting
      const [countResult] = await connection.query(
        "SELECT COUNT(*) as count FROM contacts WHERE type = 'Customer'"
      );
      const count = countResult[0].count;

      // Get customer IDs
      const [customerIds] = await connection.query(
        "SELECT id FROM contacts WHERE type = 'Customer'"
      );

      if (customerIds.length > 0) {
        const ids = customerIds.map(row => row.id);
        const placeholders = ids.map(() => '?').join(',');

        // Delete customer_details
        await connection.query(
          `DELETE FROM customer_details WHERE contact_id IN (${placeholders})`,
          ids
        );

        // Delete contacts
        await connection.query(
          `DELETE FROM contacts WHERE id IN (${placeholders})`,
          ids
        );
      }

      await connection.commit();
      return { deletedCount: count };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  // Delete all suppliers (contacts with type='Supplier')
  deleteAllSuppliers: async () => {
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      // Get count before deleting
      const [countResult] = await connection.query(
        "SELECT COUNT(*) as count FROM contacts WHERE type = 'Supplier'"
      );
      const count = countResult[0].count;

      // Get supplier IDs
      const [supplierIds] = await connection.query(
        "SELECT id FROM contacts WHERE type = 'Supplier'"
      );

      if (supplierIds.length > 0) {
        const ids = supplierIds.map(row => row.id);
        const placeholders = ids.map(() => '?').join(',');

        // Delete supplier_details
        await connection.query(
          `DELETE FROM supplier_details WHERE contact_id IN (${placeholders})`,
          ids
        );

        // Delete contacts
        await connection.query(
          `DELETE FROM contacts WHERE id IN (${placeholders})`,
          ids
        );
      }

      await connection.commit();
      return { deletedCount: count };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  // Paginated search with multi-term support and type filter
  findAllPaginated: async ({ page = 1, limit = 10000, search = '', type = '', sortBy = 'c.contact_name', sortOrder = 'ASC' }) => {
    const colState = await ensureContactExtraColumns();
    const openingDueDateSelect = getOpeningDueDateSelectSql(colState);
    const offset = (page - 1) * limit;

    let whereConditions = [];
    let queryParams = [];

    // Type filter
    if (type && type.trim()) {
      whereConditions.push('c.type = ?');
      queryParams.push(type.trim());
    }

    // Multi-term search - split by space, must match ALL terms (AND logic)
    // Each term can be in ANY field, but all terms must be present
    if (search && search.trim()) {
      const terms = search.trim().split(/\s+/).filter(t => t.length > 0);
      if (terms.length > 0) {
        const searchFields = [
          'c.contact_name', 'c.code', 'c.email', 'c.address', 'c.category_type',
          'cd.billing_address', 'cd.delivery_address', 'cd.gstin', 'cd.pan',
          'cd.place_of_supply', 'cd.notes',
          'CAST(cd.no_1 AS CHAR)', 'CAST(cd.no_2 AS CHAR)', 'CAST(cd.total_amount AS CHAR)',
          'sd.division', 'sd.note',
          'CAST(sd.no_1 AS CHAR)', 'CAST(sd.no_2 AS CHAR)', 'CAST(sd.total_amount AS CHAR)'
        ];

        // For each term: (field1 LIKE term OR field2 LIKE term OR ...)
        // Then join all terms with AND
        const termConditions = terms.map(term => {
          const fieldConditions = searchFields.map(field => {
            queryParams.push(`%${term}%`);
            return `${field} LIKE ?`;
          }).join(' OR ');
          return `(${fieldConditions})`;
        });

        // AND logic - must match ALL terms
        whereConditions.push(`(${termConditions.join(' AND ')})`);
      }
    }

    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

    // Count query
    const countQuery = `
      SELECT COUNT(DISTINCT c.id) as total
      FROM contacts c
      LEFT JOIN customer_details cd ON c.id = cd.contact_id
      LEFT JOIN supplier_details sd ON c.id = sd.contact_id
      ${whereClause}
    `;

    const [countResult] = await db.query(countQuery, queryParams);
    const total = countResult[0].total;

    // Data query
    const totalAmountSql = getCustomerLedgerTotalSql(colState);
    const splitSql = getCustomerLedgerSplitSql(colState);
    const dataQuery = `
      SELECT
        c.*,
        cd.credit_period, cd.billing_address, cd.delivery_address, cd.gstin, cd.pan, 
        cd.place_of_supply, cd.reverse_charge, cd.type_of_registration,
        ${totalAmountSql},
        cd.notes, cd.payment, cd.date, cd.order_follow_up,
        COALESCE(cd.opening_no_1, sd.opening_no_1, 0) AS opening_no_1,
        COALESCE(cd.opening_no_2, sd.opening_no_2, 0) AS opening_no_2,
        COALESCE(cd.opening_balance, sd.opening_balance, 0) AS opening_balance,
        ${openingDueDateSelect},
        ${splitSql},
        sd.credit_limit, sd.division, sd.due_date, sd.payment_status, sd.note, sd.note_date,
     sd.material_type, sd.opening_net_kg, sd.total_net_kg,
        COALESCE(
          (
            SELECT DATEDIFF(CURDATE(), i.invoice_date)
            FROM invoices i
            WHERE i.customer_id = c.code
            AND i.remaining_amount > 0
            ORDER BY i.created_at DESC, i.id DESC
            LIMIT 1
          ),
          0
        ) AS overdue_days,
        (
          SELECT i.invoice_number
          FROM invoices i
          WHERE i.customer_id = c.code
          AND i.remaining_amount > 0
          ORDER BY i.created_at DESC, i.id DESC
          LIMIT 1
        ) AS invoice_number,
        (
          SELECT i.remaining_amount
          FROM invoices i
          WHERE i.customer_id = c.code
          AND i.remaining_amount > 0
          ORDER BY i.created_at DESC, i.id DESC
          LIMIT 1
        ) AS remaining_amount
      FROM contacts c
      LEFT JOIN customer_details cd ON c.id = cd.contact_id
      LEFT JOIN supplier_details sd ON c.id = sd.contact_id
      ${whereClause}
      ORDER BY c.contact_name ASC, c.id ASC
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

}
module.exports = Contact;