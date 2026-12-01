const { recalculateSupplierPIBalances } = require('../utils/supplier_balance_helper');
const db = require('../config/db');

let accountTypeColumnPromise = null;
const ensureAccountTypeColumn = async () => {
  if (!accountTypeColumnPromise) {
    accountTypeColumnPromise = (async () => {
      try {
        const [cols] = await db.query("SHOW COLUMNS FROM receipts LIKE 'account_type'");
        if (cols && cols.length > 0) return true;
        await db.query(
          "ALTER TABLE receipts ADD COLUMN account_type VARCHAR(20) DEFAULT NULL AFTER account_id",
        );
        return true;
      } catch (err) {
        if (
          err &&
          (err.code === "ER_DUP_FIELDNAME" ||
            String(err.message || "").includes("Duplicate column"))
        ) {
          return true;
        }
        console.warn("Could not ensure receipts.account_type column:", err.message);
        accountTypeColumnPromise = null;
        return false;
      }
    })();
  }
  return accountTypeColumnPromise;
};

// Best-effort schema check on module load
ensureAccountTypeColumn().catch(() => {});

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

      // Step 3: Handle customer-related updates
      if (contact_id && numAmount !== 0 && account_id) {
        const [contactRows] = await connection.query(
          'SELECT type FROM contacts WHERE id = ? LIMIT 1',
          [contact_id]
        );

        if (contactRows.length > 0 && contactRows[0].type === 'Customer') {
          // Update customer total_amount (deducts absAmount from customer due)
          const updateCustomerTotalQuery = `
          UPDATE customer_details 
          SET total_amount = COALESCE(total_amount, 0) - ? 
          WHERE contact_id = ?
        `;
          await connection.query(updateCustomerTotalQuery, [absAmount, contact_id]);

          // Get account name to check if it's NO_1 or NO_2
          const [accountRows] = await connection.query(
            'SELECT account_name FROM accounts WHERE id = ? LIMIT 1',
            [account_id]
          );

          if (accountRows.length > 0) {
            const accountName = accountRows[0].account_name;

            if (accountName === 'NO_1') {
              const updateNo1Query = `
              UPDATE customer_details 
              SET no_1 = COALESCE(no_1, 0) - ? 
              WHERE contact_id = ?
            `;
              await connection.query(updateNo1Query, [absAmount, contact_id]);
            } else if (accountName === 'NO_2') {
              const updateNo2Query = `
              UPDATE customer_details 
              SET no_2 = COALESCE(no_2, 0) - ? 
              WHERE contact_id = ?
            `;
              await connection.query(updateNo2Query, [absAmount, contact_id]);
            }
          }
        }
      }

      // Step 4: OPENING DUE & INVOICE CASCADING SETTLEMENT LOGIC
      if ((customer_id || contact_id) && numAmount !== 0) {
        let remainingAmount = absAmount;

        // Resolve customer code
        let customerCode = customer_id;
        if (!customerCode && contact_id) {
          const [cRows] = await connection.query('SELECT code FROM contacts WHERE id = ? LIMIT 1', [contact_id]);
          if (cRows.length > 0) customerCode = cRows[0].code;
        }

        if (customerCode) {
          // Get customer total balance before this receipt (Step 3 already subtracted amount)
          const [cDetailRows] = await connection.query(
            'SELECT cd.total_amount FROM contacts c LEFT JOIN customer_details cd ON c.id = cd.contact_id WHERE c.code = ? LIMIT 1',
            [customerCode]
          );
          const currentTotal = parseFloat(cDetailRows[0]?.total_amount) || 0;
          const previousTotal = currentTotal + absAmount;

          // Get total remaining balance on all unpaid invoices
          const [invSumRows] = await connection.query(
            'SELECT COALESCE(SUM(remaining_amount), 0) AS total_inv_due FROM invoices WHERE customer_id = ? AND remaining_amount > 0',
            [customerCode]
          );
          const totalInvoiceDue = parseFloat(invSumRows[0]?.total_inv_due) || 0;

          // Unsettled Opening Due is the portion of customer balance not covered by invoices
          const unsettledOpeningDue = Math.max(0, previousTotal - totalInvoiceDue);

          // 1. Settle Opening Due FIRST
          if (unsettledOpeningDue > 0) {
            const openingSettled = Math.min(remainingAmount, unsettledOpeningDue);
            remainingAmount -= openingSettled;
          }

          // 2. Only remaining payment amount goes to invoices in FIFO order (oldest first)
          if (remainingAmount > 0) {
            const [invoices] = await connection.query(
              `SELECT id, remaining_amount 
               FROM invoices 
               WHERE customer_id = ? AND remaining_amount > 0 
               ORDER BY invoice_date ASC, id ASC`,
              [customerCode]
            );

            for (const invoice of invoices) {
              if (remainingAmount <= 0) break;

              const invoiceRemaining = parseFloat(invoice.remaining_amount);

              if (remainingAmount >= invoiceRemaining) {
                await connection.query(
                  'UPDATE invoices SET remaining_amount = 0 WHERE id = ?',
                  [invoice.id]
                );
                remainingAmount -= invoiceRemaining;
              } else {
                await connection.query(
                  'UPDATE invoices SET remaining_amount = remaining_amount - ? WHERE id = ?',
                  [remainingAmount, invoice.id]
                );
                remainingAmount = 0;
              }
            }
          }
        }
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
    const [rows] = await db.query('SELECT * FROM receipts');
    return rows;
  },
  update: async (id, updateData) => {
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      // Build dynamic SET clause
      const fields = [];
      const values = [];
      for (const [key, value] of Object.entries(updateData)) {
        if (key !== 'id' && value !== undefined) {
          fields.push(`${key} = ?`);
          values.push(value);
        }
      }
      values.push(id);

      const updateQuery = `UPDATE receipts SET ${fields.join(', ')} WHERE id = ?`;
      await connection.query(updateQuery, values);

      const [rows] = await connection.query('SELECT * FROM receipts WHERE id = ?', [id]);
      await connection.commit();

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

      // Retrieve receipt details to reverse balances
      const [receiptRows] = await connection.query('SELECT * FROM receipts WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (receiptRows.length > 0) {
        const receipt = receiptRows[0];
        const numAmount = parseFloat(receipt.amount) || 0;
        const absAmount = Math.abs(numAmount);

        // Reverse account balance (subtract what was added, i.e., - numAmount)
        if (receipt.account_id) {
          await connection.query('UPDATE accounts SET balance = balance - ? WHERE id = ?', [numAmount, receipt.account_id]);
        }

        // Delete from account_history
        await connection.query('DELETE FROM account_history WHERE receipt_id = ?', [id]);

        // Reverse customer_details
        if (receipt.contact_id && numAmount !== 0) {
          const [contactRows] = await connection.query('SELECT type FROM contacts WHERE id = ? LIMIT 1', [receipt.contact_id]);
          if (contactRows.length > 0 && contactRows[0].type === 'Customer') {
            await connection.query('UPDATE customer_details SET total_amount = COALESCE(total_amount, 0) + ? WHERE contact_id = ?', [absAmount, receipt.contact_id]);

            if (receipt.account_id) {
              const [accountRows] = await connection.query('SELECT account_name FROM accounts WHERE id = ? LIMIT 1', [receipt.account_id]);
              if (accountRows.length > 0) {
                const accName = accountRows[0].account_name;
                if (accName === 'NO_1') {
                  await connection.query('UPDATE customer_details SET no_1 = COALESCE(no_1, 0) + ? WHERE contact_id = ?', [absAmount, receipt.contact_id]);
                } else if (accName === 'NO_2') {
                  await connection.query('UPDATE customer_details SET no_2 = COALESCE(no_2, 0) + ? WHERE contact_id = ?', [absAmount, receipt.contact_id]);
                }
              }
            } else if (receipt.account_type === 'NO_1') {
              await connection.query('UPDATE customer_details SET no_1 = COALESCE(no_1, 0) + ? WHERE contact_id = ?', [absAmount, receipt.contact_id]);
            } else if (receipt.account_type === 'NO_2') {
              await connection.query('UPDATE customer_details SET no_2 = COALESCE(no_2, 0) + ? WHERE contact_id = ?', [absAmount, receipt.contact_id]);
            }
          }
        }
      }

      const [result] = await connection.query('DELETE FROM receipts WHERE id = ?', [id]);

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

    const dataQuery = `
      SELECT r.*, c.contact_name, c.code as contact_code, a.account_name,
        CASE WHEN r.account_id IS NULL THEN 1 ELSE 0 END as is_direct_supplier,
        (
          SELECT p.contact_id 
          FROM payments p 
          WHERE p.account_id IS NULL 
            AND p.amount = r.amount 
            AND (
              (p.reference IS NOT NULL AND r.reference IS NOT NULL AND p.reference = r.reference)
              OR ABS(TIMESTAMPDIFF(SECOND, p.created_at, r.created_at)) <= 120
              OR DATE(p.date) = DATE(r.date)
            )
          ORDER BY p.id DESC LIMIT 1
        ) as transfer_supplier_id,
        (
          SELECT sup.contact_name 
          FROM contacts sup 
          WHERE sup.id = (
            SELECT p.contact_id 
            FROM payments p 
            WHERE p.account_id IS NULL 
              AND p.amount = r.amount 
              AND (
                (p.reference IS NOT NULL AND r.reference IS NOT NULL AND p.reference = r.reference)
                OR ABS(TIMESTAMPDIFF(SECOND, p.created_at, r.created_at)) <= 120
                OR DATE(p.date) = DATE(r.date)
              )
            ORDER BY p.id DESC LIMIT 1
          )
        ) as transfer_supplier_name
      FROM receipts r
      LEFT JOIN contacts c ON r.contact_id = c.id
      LEFT JOIN accounts a ON r.account_id = a.id
      ${whereClause}
      ORDER BY r.id DESC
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
    const hasAccountTypeCol = await ensureAccountTypeColumn();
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

      // Step 3: Update customer_details total_amount
      await connection.query(
        `UPDATE customer_details 
         SET total_amount = COALESCE(total_amount, 0) - ? 
         WHERE contact_id = ?`,
        [transferAmount, customer_id]
      );

      // Optional: deduct from NO_1 or NO_2 if specified
      if (account_type === "NO_1") {
        await connection.query(
          `UPDATE customer_details 
           SET no_1 = COALESCE(no_1, 0) - ? 
           WHERE contact_id = ?`,
          [transferAmount, customer_id]
        );
      } else if (account_type === "NO_2") {
        await connection.query(
          `UPDATE customer_details 
           SET no_2 = COALESCE(no_2, 0) - ? 
           WHERE contact_id = ?`,
          [transferAmount, customer_id]
        );
      }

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
    const hasAccountTypeCol = await ensureAccountTypeColumn();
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

      // Step 2: Find paired payment for this transfer
      const [existingPaymentRows] = await connection.query(
        `SELECT * FROM payments 
         WHERE account_id IS NULL 
           AND (
             (reference IS NOT NULL AND ? IS NOT NULL AND reference = ?)
             OR ABS(TIMESTAMPDIFF(SECOND, created_at, ?)) <= 120
             OR (amount = ? AND DATE(date) = DATE(?))
           )
         ORDER BY id DESC LIMIT 1 FOR UPDATE`,
        [existingReceipt.reference, existingReceipt.reference, existingReceipt.created_at, oldAmount, existingReceipt.date]
      );
      const existingPayment = existingPaymentRows.length > 0 ? existingPaymentRows[0] : null;
      const oldSupplierId = existingPayment ? existingPayment.contact_id : null;

      // Step 3: Reverse previous customer & supplier balance adjustments
      if (oldCustomerId) {
        await connection.query(
          `UPDATE customer_details 
           SET total_amount = COALESCE(total_amount, 0) + ? 
           WHERE contact_id = ?`,
          [oldAmount, oldCustomerId]
        );
        if (existingReceipt.account_type === "NO_1") {
          await connection.query(
            `UPDATE customer_details 
             SET no_1 = COALESCE(no_1, 0) + ? 
             WHERE contact_id = ?`,
            [oldAmount, oldCustomerId]
          );
        } else if (existingReceipt.account_type === "NO_2") {
          await connection.query(
            `UPDATE customer_details 
             SET no_2 = COALESCE(no_2, 0) + ? 
             WHERE contact_id = ?`,
            [oldAmount, oldCustomerId]
          );
        }
      }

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

      // Step 7: Apply new customer deduction
      await connection.query(
        `UPDATE customer_details 
         SET total_amount = COALESCE(total_amount, 0) - ? 
         WHERE contact_id = ?`,
        [newTransferAmount, customer_id]
      );

      if (account_type === "NO_1") {
        await connection.query(
          `UPDATE customer_details 
           SET no_1 = COALESCE(no_1, 0) - ? 
           WHERE contact_id = ?`,
          [newTransferAmount, customer_id]
        );
      } else if (account_type === "NO_2") {
        await connection.query(
          `UPDATE customer_details 
           SET no_2 = COALESCE(no_2, 0) - ? 
           WHERE contact_id = ?`,
          [newTransferAmount, customer_id]
        );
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