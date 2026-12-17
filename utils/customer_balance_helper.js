const db = require('../config/db');

const toNum = (val) => {
  const n = parseFloat(val);
  return isNaN(n) ? 0 : n;
};

const round2 = (val) => parseFloat((toNum(val)).toFixed(2));

const classifyReceiptTag = (receipt) => {
  const storedAccountType = String(receipt.account_type || '').toUpperCase().trim();
  const accNameUpper = String(receipt.account_name || '').toUpperCase().trim();
  const accId = Number(receipt.account_id);

  const isNo1 =
    storedAccountType === 'NO_1' ||
    accNameUpper.includes('NO_1') ||
    accNameUpper.includes('NO 1') ||
    accNameUpper.includes('NO.1') ||
    accNameUpper.includes('NO1') ||
    accId === 1;

  if (isNo1) return 'NO_1';

  const isNo2 =
    storedAccountType === 'NO_2' ||
    accNameUpper.includes('NO_2') ||
    accNameUpper.includes('NO 2') ||
    accNameUpper.includes('NO.2') ||
    accNameUpper.includes('NO2') ||
    accId === 2;

  if (isNo2) return 'NO_2';
  return 'GENERAL';
};

/**
 * Recalculate customer ledger balances (total_amount, no_1, no_2) and FIFO invoice
 * remaining_amount directly from Opening Balance + Sales Invoices - Receipts.
 *
 * Ensures Customers table (Due / Total, No1, No2) and CustomerStatement (No1, No2, Combined)
 * always agree without incremental counter drift.
 *
 * @param {number|string} identifier - contact_id, customer code, or contact_name
 * @param {object} [existingConnection] - Optional MySQL connection inside an active transaction
 */
async function recalculateCustomerBalances(identifier, existingConnection = null) {
  if (!identifier) return { success: false, message: 'No customer identifier provided' };

  const conn = existingConnection || (await db.getConnection());
  const shouldManageTransaction = !existingConnection;

  try {
    if (shouldManageTransaction) {
      await conn.beginTransaction();
    }

    // Step 1: Resolve Customer contact
    let contact = null;
    const trimmed = String(identifier).trim();
    const numId = parseInt(trimmed, 10);
    if (!isNaN(numId) && numId > 0 && String(numId) === trimmed) {
      const [rows] = await conn.query(
        "SELECT id, code, contact_name FROM contacts WHERE id = ? AND type = 'Customer' LIMIT 1",
        [numId]
      );
      if (rows.length > 0) contact = rows[0];
    }

    if (!contact && trimmed) {
      const [rows] = await conn.query(
        "SELECT id, code, contact_name FROM contacts WHERE (code = ? OR contact_name = ?) AND type = 'Customer' LIMIT 1",
        [trimmed, trimmed]
      );
      if (rows.length > 0) contact = rows[0];
    }

    if (!contact) {
      if (shouldManageTransaction) await conn.rollback();
      return { success: false, message: `Customer contact not found for: ${identifier}` };
    }

    const cId = contact.id;
    const cCode = String(contact.code || '').trim();

    // Step 2: Fetch customer opening balances
    const [cdRows] = await conn.query(
      'SELECT id, opening_no_1, opening_no_2, opening_balance FROM customer_details WHERE contact_id = ? LIMIT 1 FOR UPDATE',
      [cId]
    );
    const cd = cdRows[0] || {};
    const openingNo1 = toNum(cd.opening_no_1);
    const openingNo2 = toNum(cd.opening_no_2);
    const openingBalance =
      cd.opening_balance !== null && cd.opening_balance !== undefined
        ? toNum(cd.opening_balance)
        : round2(openingNo1 + openingNo2);

    // Step 3: Fetch all invoices for this customer in chronological FIFO order
    const [invoices] = cCode
      ? await conn.query(
          `SELECT id, invoice_number, invoice_date, reference_no_1, reference_no_2, grand_total, remaining_amount
           FROM invoices
           WHERE customer_id = ?
           ORDER BY invoice_date ASC, id ASC
           FOR UPDATE`,
          [cCode]
        )
      : [[]];

    let invNo1 = 0;
    let invNo2 = 0;
    let invTotal = 0;
    for (const inv of invoices) {
      invNo1 += toNum(inv.reference_no_1);
      invNo2 += toNum(inv.reference_no_2);
      invTotal += toNum(inv.grand_total);
    }

    // Step 4: Check if receipts.account_type exists and fetch all receipts for this customer
    let hasAccountTypeCol = true;
    try {
      const [colRows] = await conn.query("SHOW COLUMNS FROM receipts LIKE 'account_type'");
      hasAccountTypeCol = Array.isArray(colRows) && colRows.length > 0;
    } catch {
      hasAccountTypeCol = false;
    }

    const accountTypeSelect = hasAccountTypeCol ? 'r.account_type' : 'NULL AS account_type';
    const [receipts] = await conn.query(
      `SELECT r.id, r.amount, r.account_id, ${accountTypeSelect}, a.account_name
       FROM receipts r
       LEFT JOIN accounts a ON r.account_id = a.id
       WHERE r.contact_id = ?`,
      [cId]
    );

    let recNo1 = 0;
    let recNo2 = 0;
    let recTotal = 0;
    for (const r of receipts) {
      // Negative receipts (e.g. Debit Notes / Payouts) carry a minus sign and ADD to customer due balance
      const signedAmt = toNum(r.amount);
      recTotal += signedAmt;
      const tag = classifyReceiptTag(r);
      if (tag === 'NO_1') recNo1 += signedAmt;
      else if (tag === 'NO_2') recNo2 += signedAmt;
    }

    // Step 4b: Fetch Job Work charges (always posted as Debit to Customer No2 account)
    let jwTotal = 0;
    try {
      const [jwColRows] = await conn.query("SHOW COLUMNS FROM job_work LIKE 'customer_id'");
      if (Array.isArray(jwColRows) && jwColRows.length > 0) {
        const [jwRows] = await conn.query(
          'SELECT COALESCE(SUM(COALESCE(total_rs, 0)), 0) AS jw_total FROM job_work WHERE customer_id = ?',
          [cId]
        );
        jwTotal = toNum(jwRows[0]?.jw_total);
      }
    } catch {}

    // Step 5: Exact ledger closing balances matching CustomerStatement
    const calcNo1 = round2(openingNo1 + invNo1 - recNo1);
    const calcNo2 = round2(openingNo2 + invNo2 + jwTotal - recNo2);
    const calcTotal = round2(openingBalance + invTotal + jwTotal - recTotal);

    if (cdRows.length > 0) {
      await conn.query(
        'UPDATE customer_details SET total_amount = ?, no_1 = ?, no_2 = ? WHERE contact_id = ?',
        [calcTotal, calcNo1, calcNo2, cId]
      );
    }

    // Step 6: Recompute FIFO invoice remaining_amount (settle positive opening due first, then chronological invoices)
    let availablePayment = Math.max(0, recTotal);
    const positiveOpening = Math.max(0, openingBalance);
    const openingSettled = Math.min(availablePayment, positiveOpening);
    availablePayment = Math.max(0, availablePayment - openingSettled);

    for (const inv of invoices) {
      const invGrandTotal = Math.max(0, toNum(inv.grand_total));
      const deduction = Math.min(availablePayment, invGrandTotal);
      const correctRemaining = Math.max(0, round2(invGrandTotal - deduction));
      availablePayment = Math.max(0, availablePayment - deduction);

      const currentRemaining = toNum(inv.remaining_amount);
      if (Math.abs(currentRemaining - correctRemaining) > 0.001) {
        await conn.query(
          'UPDATE invoices SET remaining_amount = ? WHERE id = ?',
          [correctRemaining, inv.id]
        );
      }
    }

    if (shouldManageTransaction) {
      await conn.commit();
    }

    return {
      success: true,
      contact_id: cId,
      code: cCode,
      openingNo1,
      openingNo2,
      openingBalance,
      invNo1: round2(invNo1),
      invNo2: round2(invNo2),
      invTotal: round2(invTotal),
      recNo1: round2(recNo1),
      recNo2: round2(recNo2),
      recTotal: round2(recTotal),
      no_1: calcNo1,
      no_2: calcNo2,
      total_amount: calcTotal,
    };
  } catch (error) {
    if (shouldManageTransaction) {
      try {
        await conn.rollback();
      } catch {}
    }
    throw error;
  } finally {
    if (!existingConnection) {
      conn.release();
    }
  }
}

module.exports = {
  recalculateCustomerBalances,
  classifyReceiptTag,
};
