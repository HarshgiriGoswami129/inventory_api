const { recalculateSupplierPIBalances } = require('../utils/supplier_balance_helper');
const { recalculateCustomerBalances } = require('../utils/customer_balance_helper');
const db = require('../config/db');

let receiptExtraColsPromise = null;
const ensureReceiptColumn = async (columnName, alterSql) => {
  try {
    const [cols] = await db.query("SHOW COLUMNS FROM receipts LIKE ?", [columnName]);
    if (cols && cols.length > 0) return true;
    await db.query(alterSql);
    return true;
  } catch (err) {
    if (
      err &&
      (err.code === "ER_DUP_FIELDNAME" ||
        String(err.message || "").includes("Duplicate column"))
    ) {
      return true;
    }
    console.warn(`Could not ensure receipts.${columnName} column:`, err.message);
    return false;
  }
};

const ensureReceiptExtraColumns = async () => {
  if (!receiptExtraColsPromise) {
    receiptExtraColsPromise = (async () => {
      const [hasAccountTypeCol, hasLinkedPaymentCol] = await Promise.all([
        ensureReceiptColumn(
          "account_type",
          "ALTER TABLE receipts ADD COLUMN account_type VARCHAR(20) DEFAULT NULL AFTER account_id",
        ),
        ensureReceiptColumn(
          "linked_payment_id",
          "ALTER TABLE receipts ADD COLUMN linked_payment_id INT DEFAULT NULL AFTER account_type",
        ),
      ]);
      if (!hasAccountTypeCol || !hasLinkedPaymentCol) {
        receiptExtraColsPromise = null;
      }
      return { hasAccountTypeCol, hasLinkedPaymentCol };
    })();
  }
  return receiptExtraColsPromise;
};

const ensureAccountTypeColumn = async () => {
  const { hasAccountTypeCol } = await ensureReceiptExtraColumns();
  return hasAccountTypeCol;
};

const findPairedTransferPayment = async (connection, receipt, hasLinkedPaymentCol) => {
  if (!receipt) return null;
  if (hasLinkedPaymentCol && receipt.linked_payment_id) {
    const [linkedRows] = await connection.query(
      "SELECT * FROM payments WHERE id = ? LIMIT 1 FOR UPDATE",
      [receipt.linked_payment_id]
    );
    if (linkedRows.length > 0) return linkedRows[0];
  }

  const amt = parseFloat(receipt.amount) || 0;
  const [fallbackRows] = await connection.query(
    `SELECT * FROM payments
     WHERE account_id IS NULL
       AND amount = ?
       AND DATE(date) = DATE(?)
       AND (
         (reference IS NOT NULL AND ? IS NOT NULL AND reference = ?)
         OR ABS(TIMESTAMPDIFF(SECOND, created_at, ?)) <= 5
       )
     ORDER BY id DESC LIMIT 1 FOR UPDATE`,
    [amt, receipt.date, receipt.reference, receipt.reference, receipt.created_at]
  );
  return fallbackRows.length > 0 ? fallbackRows[0] : null;
};

// Best-effort schema check on module load
ensureReceiptExtraColumns().catch(() => {});

const Receipt = {
  create: async (receiptData) => {
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      const { date, amount, contact_id, account_id, description, reference, note, image_url, user_id, customer_id } = receiptData;

      const numAmount = parseFloat(amount) || 0;
      const isNegative = numAmount < 0;
      const absAmount = Math.abs(numAmount);

      // Step 1: Insert the new receipt (stores actual signed value, e.g. -2000)
      const receiptQuery = 'INSERT INTO receipts (date, amount, contact_id, account_id, description, reference, note, image_url, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)';
      const [receiptResult] = await connection.query(receiptQuery, [date, numAmount, contact_id, account_id, description, reference, note, image_url, user_id]);

      // Step 2: Update the bank account balance
      // If amount is negative (-2000), balance = balance + (-2000) -> balance decreases by 2000 (cut from account)
      const updateAccountQuery = 'UPDATE accounts SET balance = balance + ? WHERE id = ?';
      await connection.query(updateAccountQuery, [numAmount, account_id]);

      // Step 2.5: Get updated balance and contact info for account history
      const [accountRows] = await connection.query('SELECT balance FROM accounts WHERE id = ?', [account_id]);
      const balanceAfter = accountRows[0]?.balance || 0;

      // Get contact information if contact_id exists
      let contactName = null;
      let contactType = null;
      if (contact_id) {
        const [contactRows] = await connection.query('SELECT contact_name, type FROM contacts WHERE id = ?', [contact_id]);
        if (contactRows.length > 0) {
          contactName = contactRows[0].contact_name;
          contactType = contactRows[0].type;
        }
      }

      // Step 2.6: Insert account history record (CREDIT if positive, DEBIT if negative cut)
      const transType = isNegative ? 'DEBIT' : 'CREDIT';
      const historyQuery = `
      INSERT INTO account_history 
      (account_id, transaction_type, amount, contact_id, contact_name, contact_type, 
       date, description, reference, receipt_id, balance_after, user_id) 
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;
      await connection.query(historyQuery, [
        account_id,
        transType,
        absAmount,
        contact_id || null,
        contactName,
        contactType,
        date,
        description || null,
        reference || null,
        receiptResult.insertId,
        balanceAfter,
        user_id || null
      ]);

      // Step 3 & 4: Deterministically recalculate customer balances (total_amount, no_1, no_2)
      // and FIFO invoice remaining_amount (opening due first, then invoices chronologically)
      const customerIdentifier = contact_id || customer_id;
      if (customerIdentifier && numAmount !== 0) {
        await recalculateCustomerBalances(customerIdentifier, connection);
      }

      await connection.commit();
      return { id: receiptResult.insertId, ...receiptData };

    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },
  findAll: async () => {
    const [rows] = await db.query('SELECT * FROM receipts ORDER BY date DESC, id DESC');
    return rows;
  },
  update: async (id, updateData) => {
    const hasAccountTypeCol = await ensureAccountTypeColumn();
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      // 1. Lock and load existing receipt so we can reverse account & customer effects
      const [existingRows] = await connection.query(
        'SELECT * FROM receipts WHERE id = ? LIMIT 1 FOR UPDATE',
        [id]
      );
      if (existingRows.length === 0) {
        throw new Error('Receipt not found');
      }
      const existing = existingRows[0];
      const oldAmount = parseFloat(existing.amount) || 0;
      const oldContactId = existing.contact_id;
      const oldAccountId = existing.account_id;

      // 2. Reverse old account balance & remove old account_history entry
      if (oldAccountId && oldAmount !== 0) {
        await connection.query(
          'UPDATE accounts SET balance = balance - ? WHERE id = ?',
          [oldAmount, oldAccountId]
        );
      }
      await connection.query('DELETE FROM account_history WHERE receipt_id = ?', [id]);

      // 3. Build whitelisted UPDATE SET clause for receipts
      const validReceiptColumns = new Set([
        'date', 'amount', 'contact_id', 'account_id',
        ...(hasAccountTypeCol ? ['account_type'] : []),
        'description', 'reference', 'note', 'image_url', 'user_id'
      ]);

      const fields = [];
      const values = [];
      for (const [key, rawValue] of Object.entries(updateData)) {
        if (!validReceiptColumns.has(key) || rawValue === undefined) continue;
        let val = rawValue;
        if (key === 'account_id' || key === 'contact_id') {
          val = val === '' || val === null ? null : parseInt(val, 10);
          if (Number.isNaN(val)) val = null;
        } else if (key === 'amount') {
          val = parseFloat(val) || 0;
        } else if (key === 'account_type') {
          const upper = String(val || '').toUpperCase().trim();
          val = upper === 'NO_1' || upper === 'NO_2' ? upper : null;
        }
        fields.push(`${key} = ?`);
        values.push(val);
      }

      if (fields.length > 0) {
        values.push(id);
        await connection.query(`UPDATE receipts SET ${fields.join(', ')} WHERE id = ?`, values);
      }

      const [rows] = await connection.query('SELECT * FROM receipts WHERE id = ? LIMIT 1', [id]);
      const updated = rows[0];

      // 4. Re-apply new account balance & re-insert account_history
      const newAmount = parseFloat(updated.amount) || 0;
      const newContactId = updated.contact_id;
      const newAccountId = updated.account_id;

      if (newAccountId) {
        await connection.query(
          'UPDATE accounts SET balance = balance + ? WHERE id = ?',
          [newAmount, newAccountId]
        );
        const [accRows] = await connection.query(
          'SELECT balance FROM accounts WHERE id = ? LIMIT 1',
          [newAccountId]
        );
        const balanceAfter = accRows[0]?.balance || 0;

        let contactName = null;
        let contactType = null;
        if (newContactId) {
          const [cRows] = await connection.query(
            'SELECT contact_name, type FROM contacts WHERE id = ? LIMIT 1',
            [newContactId]
          );
          if (cRows.length > 0) {
            contactName = cRows[0].contact_name;
            contactType = cRows[0].type;
          }
        }

        const isNegative = newAmount < 0;
        const absAmount = Math.abs(newAmount);
        await connection.query(
          `INSERT INTO account_history
           (account_id, transaction_type, amount, contact_id, contact_name, contact_type,
            date, description, reference, receipt_id, balance_after, user_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            newAccountId,
            isNegative ? 'DEBIT' : 'CREDIT',
            absAmount,
            newContactId || null,
            contactName,
            contactType,
            updated.date,
            updated.description || null,
            updated.reference || null,
            id,
            balanceAfter,
            updated.user_id || null
          ]
        );
      }

      // 5. Recalculate affected customers deterministically
      if (oldContactId) {
        await recalculateCustomerBalances(oldContactId, connection);
      }
      if (newContactId && Number(newContactId) !== Number(oldContactId)) {
        await recalculateCustomerBalances(newContactId, connection);
      }

      await connection.commit();
      return updated;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  delete: async (id) => {
    const { hasLinkedPaymentCol } = await ensureReceiptExtraColumns();
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      // Retrieve receipt details to reverse balances
      const [receiptRows] = await connection.query('SELECT * FROM receipts WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      const deletedContactId = receiptRows.length > 0 ? receiptRows[0].contact_id : null;
      let pairedSupplierId = null;

      if (receiptRows.length > 0) {
        const receipt = receiptRows[0];
        const numAmount = parseFloat(receipt.amount) || 0;

        // Reverse account balance (subtract what was added, i.e., - numAmount)
        if (receipt.account_id) {
          await connection.query('UPDATE accounts SET balance = balance - ? WHERE id = ?', [numAmount, receipt.account_id]);
        } else {
          // Direct supplier transfer: remove paired payment row too so supplier ledger stays synced
          const pairedPayment = await findPairedTransferPayment(connection, receipt, hasLinkedPaymentCol);
          if (pairedPayment) {
            pairedSupplierId = pairedPayment.contact_id;
            await connection.query('DELETE FROM payments WHERE id = ?', [pairedPayment.id]);
          }
        }

        // Delete from account_history
        await connection.query('DELETE FROM account_history WHERE receipt_id = ?', [id]);
      }

      const [result] = await connection.query('DELETE FROM receipts WHERE id = ?', [id]);

      if (deletedContactId) {
        await recalculateCustomerBalances(deletedContactId, connection);
      }
      if (pairedSupplierId) {
        try {
          await recalculateSupplierPIBalances(pairedSupplierId, connection);
        } catch (sErr) {
          console.error('Error recalculating supplier balance on direct transfer delete:', sErr.message);
        }
      }

      await connection.commit();
      return result.affectedRows;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  // Delete all receipts
  deleteAll: async () => {
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      // Get count before deleting
      const [countResult] = await connection.query('SELECT COUNT(*) as count FROM receipts');
      const count = countResult[0].count;

      // Delete all receipts
      await connection.query('DELETE FROM receipts');

      await connection.commit();
      return { deletedCount: count };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  deleteByContactId: async (contactId) => {
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      const [contactRows] = await connection.query(
        'SELECT code FROM contacts WHERE id = ? LIMIT 1',
        [contactId]
      );
      const contactCode = contactRows.length > 0 ? contactRows[0].code : null;

      const [receiptCountResult] = await connection.query(
        'SELECT COUNT(*) as count FROM receipts WHERE contact_id = ?',
        [contactId]
      );
      const deletedReceipts = receiptCountResult[0].count;

      let deletedSalesInvoices = 0;
      if (contactCode) {
        const [invoiceCountResult] = await connection.query(
          'SELECT COUNT(*) as count FROM invoices WHERE customer_id = ?',
          [contactCode]
        );
        deletedSalesInvoices = invoiceCountResult[0].count;
      }

      await connection.query('DELETE FROM receipts WHERE contact_id = ?', [contactId]);

      if (contactCode) {
        await connection.query('DELETE FROM invoices WHERE customer_id = ?', [contactCode]);
      }

      await recalculateCustomerBalances(contactId, connection);

      await connection.commit();
      return {
        deletedCount: deletedReceipts,
        deletedReceipts,
        deletedSalesInvoices,
        contactCode
      };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  // Paginated search with multi-term support
  findAllPaginated: async ({ page = 1, limit = 10, search = '', contact_id = null }) => {
    const { hasLinkedPaymentCol } = await ensureReceiptExtraColumns();
    const offset = (page - 1) * limit;

    let whereConditions = [];
    let queryParams = [];

    if (contact_id) {
      whereConditions.push('(r.contact_id = ?)');
      queryParams.push(contact_id);
    }

    if (search && search.trim()) {
      const terms = search.trim().split(/\s+/).filter(t => t.length > 0);
      if (terms.length > 0) {
        const searchFields = [
          'r.description', 'r.reference', 'r.note', 'r.amount',
          'c.contact_name', 'c.code', 'a.account_name',
          "DATE_FORMAT(r.date, '%d-%m-%Y')",
          "DATE_FORMAT(r.date, '%d-%m-%y')",
          "DATE_FORMAT(r.date, '%d/%m/%Y')",
          "DATE_FORMAT(r.date, '%d/%m/%y')",
          "DATE_FORMAT(r.date, '%Y-%m-%d')",
          "DATE_FORMAT(r.date, '%d-%m')",
          "DATE_FORMAT(r.date, '%d/%m')",
          "CAST(r.date AS CHAR)",
          "CAST(r.amount AS CHAR)",
          "CAST(r.id AS CHAR)"
        ];

        const termConditions = terms.map(term => {
          const fieldConditions = searchFields.map(field => {
            queryParams.push(`%${term}%`);
            return `${field} LIKE ?`;
          }).join(' OR ');
          return `(${fieldConditions})`;
        });

        whereConditions.push(`(${termConditions.join(' AND ')})`);
      }
    }

    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

    const countQuery = `
      SELECT COUNT(*) as total 
      FROM receipts r
      LEFT JOIN contacts c ON r.contact_id = c.id
      LEFT JOIN accounts a ON r.account_id = a.id
      ${whereClause}
    `;
    const [countResult] = await db.query(countQuery, queryParams);
    const total = countResult[0].total;

    const pairedPaymentSubquery = hasLinkedPaymentCol
      ? `COALESCE(
          (SELECT p.contact_id FROM payments p WHERE p.id = r.linked_payment_id LIMIT 1),
          (
            SELECT p.contact_id
            FROM payments p
            WHERE r.account_id IS NULL
              AND p.account_id IS NULL
              AND p.amount = r.amount
              AND DATE(p.date) = DATE(r.date)
              AND (
                (p.reference IS NOT NULL AND r.reference IS NOT NULL AND p.reference = r.reference)
                OR ABS(TIMESTAMPDIFF(SECOND, p.created_at, r.created_at)) <= 5
              )
            ORDER BY p.id DESC LIMIT 1
          )
        )`
      : `(
          SELECT p.contact_id
          FROM payments p
          WHERE r.account_id IS NULL
            AND p.account_id IS NULL
            AND p.amount = r.amount
            AND DATE(p.date) = DATE(r.date)
            AND (
              (p.reference IS NOT NULL AND r.reference IS NOT NULL AND p.reference = r.reference)
              OR ABS(TIMESTAMPDIFF(SECOND, p.created_at, r.created_at)) <= 5
            )
          ORDER BY p.id DESC LIMIT 1
        )`;

    const dataQuery = `
      SELECT r.*, c.contact_name, c.code as contact_code, a.account_name,
        CASE WHEN r.account_id IS NULL THEN 1 ELSE 0 END as is_direct_supplier,
        (${pairedPaymentSubquery}) as transfer_supplier_id,
        (
          SELECT sup.contact_name
          FROM contacts sup
          WHERE sup.id = (${pairedPaymentSubquery})
        ) as transfer_supplier_name
      FROM receipts r
      LEFT JOIN contacts c ON r.contact_id = c.id
      LEFT JOIN accounts a ON r.account_id = a.id
      ${whereClause}
      ORDER BY r.date DESC, r.id DESC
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

  createDirectSupplierTransfer: async (transferData) => {
    const { hasAccountTypeCol, hasLinkedPaymentCol } = await ensureReceiptExtraColumns();
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      const {
        date,
        amount,
        customer_id,
        supplier_id,
        account_type,
        reference,
        description,
        note,
        user_id,
      } = transferData;

      const transferAmount = parseFloat(amount) || 0;
      if (!transferAmount || transferAmount <= 0) {
        throw new Error("Amount must be greater than zero");
      }
      if (!customer_id) {
        throw new Error("Customer is required");
      }
      if (!supplier_id) {
        throw new Error("Supplier is required");
      }

      // Fetch customer & supplier info from contacts
      const [customerRows] = await connection.query(
        "SELECT id, contact_name, code FROM contacts WHERE id = ?",
        [customer_id]
      );
      const [supplierRows] = await connection.query(
        "SELECT id, contact_name, code FROM contacts WHERE id = ?",
        [supplier_id]
      );

      const customerName =
        customerRows[0]?.contact_name || `Customer #${customer_id}`;
      const supplierName =
        supplierRows[0]?.contact_name || `Supplier #${supplier_id}`;
      const supplierCode = supplierRows[0]?.code;

      const receiptDesc =
        description && description.trim()
          ? description.trim()
          : `Direct Transfer to Supplier: ${supplierName}`;
      const paymentDesc = `Direct Payment from Customer: ${customerName}`;
      const txnRef = reference && reference.trim() ? reference.trim() : null;
      const txnNote = note && note.trim() ? note.trim() : null;
      const txnDate =
        date && date.trim()
          ? date.trim()
          : new Date().toISOString().split("T")[0];

      // Step 1: Insert into receipts (contact_id = customer_id, account_id = NULL)
      const normalizedAccountType =
        account_type === "NO_1" || account_type === "NO_2" ? account_type : null;
      const receiptQuery = hasAccountTypeCol
        ? `
        INSERT INTO receipts (date, amount, contact_id, account_id, account_type, description, reference, note, user_id)
        VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)
      `
        : `
        INSERT INTO receipts (date, amount, contact_id, account_id, description, reference, note, user_id)
        VALUES (?, ?, ?, NULL, ?, ?, ?, ?)
      `;
      const receiptParams = hasAccountTypeCol
        ? [
            txnDate,
            transferAmount,
            customer_id,
            normalizedAccountType,
            receiptDesc,
            txnRef,
            txnNote,
            user_id || null,
          ]
        : [
            txnDate,
            transferAmount,
            customer_id,
            receiptDesc,
            txnRef,
            txnNote,
            user_id || null,
          ];
      const [receiptResult] = await connection.query(receiptQuery, receiptParams);

      // Step 2: Insert into payments (contact_id = supplier_id, account_id = NULL)
      const paymentQuery = `
        INSERT INTO payments (date, amount, contact_id, account_id, description, reference, note, user_id)
        VALUES (?, ?, ?, NULL, ?, ?, ?, ?)
      `;
      const [paymentResult] = await connection.query(paymentQuery, [
        txnDate,
        transferAmount,
        supplier_id,
        paymentDesc,
        txnRef,
        txnNote,
        user_id || null,
      ]);

      if (hasLinkedPaymentCol && paymentResult.insertId) {
        await connection.query(
          "UPDATE receipts SET linked_payment_id = ? WHERE id = ?",
          [paymentResult.insertId, receiptResult.insertId]
        );
      }

      // Step 3: Recalculate customer balance (total_amount, no_1, no_2 & FIFO remaining_amount)
      await recalculateCustomerBalances(customer_id, connection);

      // Step 4 & 5: Recalculate supplier balance and FIFO settle purchase invoices
      try {
        await recalculateSupplierPIBalances(supplier_id, connection);
      } catch (tErr) {
        console.error('Error recalculating supplier balance on transfer:', tErr.message);
      }

      await connection.commit();
      return {
        success: true,
        receipt_id: receiptResult.insertId,
        payment_id: paymentResult.insertId,
        amount: transferAmount,
        customer_id,
        customer_name: customerName,
        supplier_id,
        supplier_name: supplierName,
        date: txnDate,
        reference: txnRef,
      };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  updateDirectSupplierTransfer: async (id, transferData) => {
    const { hasAccountTypeCol, hasLinkedPaymentCol } = await ensureReceiptExtraColumns();
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      const {
        date,
        amount,
        customer_id,
        supplier_id,
        account_type,
        reference,
        description,
        note,
        user_id,
      } = transferData;

      const newTransferAmount = parseFloat(amount) || 0;
      if (!newTransferAmount || newTransferAmount <= 0) {
        throw new Error("Amount must be greater than zero");
      }
      if (!customer_id) {
        throw new Error("Customer is required");
      }
      if (!supplier_id) {
        throw new Error("Supplier is required");
      }

      // Step 1: Fetch existing receipt
      const [existingReceiptRows] = await connection.query(
        "SELECT * FROM receipts WHERE id = ? LIMIT 1 FOR UPDATE",
        [id]
      );
      if (existingReceiptRows.length === 0) {
        throw new Error("Receipt not found");
      }
      const existingReceipt = existingReceiptRows[0];
      const oldAmount = parseFloat(existingReceipt.amount) || 0;
      const oldCustomerId = existingReceipt.contact_id;

      // Step 2: Find paired payment for this transfer (prefer exact linked_payment_id)
      const existingPayment = await findPairedTransferPayment(connection, existingReceipt, hasLinkedPaymentCol);
      const oldSupplierId = existingPayment ? existingPayment.contact_id : null;

      // Step 3: Reverse supplier balance adjustment if needed
      if (oldSupplierId) {
        await connection.query(
          `UPDATE supplier_details 
           SET total_amount = COALESCE(total_amount, 0) + ? 
           WHERE contact_id = ?`,
          [oldAmount, oldSupplierId]
        );
      }

      // Step 4: Fetch new customer & supplier info
      const [customerRows] = await connection.query(
        "SELECT id, contact_name, code FROM contacts WHERE id = ?",
        [customer_id]
      );
      const [supplierRows] = await connection.query(
        "SELECT id, contact_name, code FROM contacts WHERE id = ?",
        [supplier_id]
      );

      const customerName =
        customerRows[0]?.contact_name || `Customer #${customer_id}`;
      const supplierName =
        supplierRows[0]?.contact_name || `Supplier #${supplier_id}`;

      const receiptDesc =
        description && description.trim()
          ? description.trim()
          : `Direct Transfer to Supplier: ${supplierName}`;
      const paymentDesc = `Direct Payment from Customer: ${customerName}`;
      const txnRef = reference && reference.trim() ? reference.trim() : null;
      const txnNote = note && note.trim() ? note.trim() : null;
      const txnDate =
        date && date.trim()
          ? date.trim()
          : new Date().toISOString().split("T")[0];

      // Step 5: Update receipt
      const normalizedAccountType =
        account_type === "NO_1" || account_type === "NO_2" ? account_type : null;
      if (hasAccountTypeCol) {
        await connection.query(
          `UPDATE receipts 
           SET date = ?, amount = ?, contact_id = ?, account_type = ?, description = ?, reference = ?, note = ?, user_id = COALESCE(?, user_id)
           WHERE id = ?`,
          [txnDate, newTransferAmount, customer_id, normalizedAccountType, receiptDesc, txnRef, txnNote, user_id, id]
        );
      } else {
        await connection.query(
          `UPDATE receipts 
           SET date = ?, amount = ?, contact_id = ?, description = ?, reference = ?, note = ?, user_id = COALESCE(?, user_id)
           WHERE id = ?`,
          [txnDate, newTransferAmount, customer_id, receiptDesc, txnRef, txnNote, user_id, id]
        );
      }

      // Step 6: Update paired payment (or insert if not found)
      let paymentId = existingPayment?.id;
      if (existingPayment) {
        await connection.query(
          `UPDATE payments 
           SET date = ?, amount = ?, contact_id = ?, description = ?, reference = ?, note = ?, user_id = COALESCE(?, user_id)
           WHERE id = ?`,
          [txnDate, newTransferAmount, supplier_id, paymentDesc, txnRef, txnNote, user_id, existingPayment.id]
        );
      } else {
        const [newPaymentResult] = await connection.query(
          `INSERT INTO payments (date, amount, contact_id, account_id, description, reference, note, user_id)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?)`,
          [txnDate, newTransferAmount, supplier_id, paymentDesc, txnRef, txnNote, user_id || null]
        );
        paymentId = newPaymentResult.insertId;
      }

      if (hasLinkedPaymentCol && paymentId) {
        await connection.query(
          "UPDATE receipts SET linked_payment_id = ? WHERE id = ?",
          [paymentId, id]
        );
      }

      // Step 7: Deterministically recalculate affected customer balances
      await recalculateCustomerBalances(customer_id, connection);
      if (oldCustomerId && Number(oldCustomerId) !== Number(customer_id)) {
        await recalculateCustomerBalances(oldCustomerId, connection);
      }

      // Step 8: Recalculate supplier balances
      try {
        await recalculateSupplierPIBalances(supplier_id, connection);
        if (oldSupplierId && oldSupplierId !== supplier_id) {
          await recalculateSupplierPIBalances(oldSupplierId, connection);
        }
      } catch (tErr) {
        console.error('Error recalculating supplier balance on transfer update:', tErr.message);
      }

      await connection.commit();
      return {
        success: true,
        receipt_id: id,
        payment_id: paymentId,
        amount: newTransferAmount,
        customer_id,
        customer_name: customerName,
        supplier_id,
        supplier_name: supplierName,
        date: txnDate,
        reference: txnRef,
      };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

};
module.exports = Receipt;