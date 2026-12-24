const db = require('../config/db');
const { recalculateSupplierKGBalances } = require('../utils/supplier_balance_helper');

let kgTransferColsPromise = null;
const ensureKgTransferColumn = async (columnName, alterSql) => {
  try {
    const [cols] = await db.query('SHOW COLUMNS FROM supplier_kg_deductions LIKE ?', [columnName]);
    if (cols && cols.length > 0) return true;
    await db.query(alterSql);
    return true;
  } catch (err) {
    if (
      err &&
      (err.code === 'ER_DUP_FIELDNAME' ||
        String(err.message || '').includes('Duplicate column'))
    ) {
      return true;
    }
    console.warn(`Could not ensure supplier_kg_deductions.${columnName} column:`, err.message);
    return false;
  }
};

const normalizeEntryType = (val, fallback = 'CR') => {
  const clean = String(val ?? '').trim().toUpperCase();
  if (clean === 'DR' || clean === 'DEBIT') return 'DR';
  if (clean === 'CR' || clean === 'CREDIT') return 'CR';
  return fallback;
};

const ensureKgTransferColumns = async () => {
  if (!kgTransferColsPromise) {
    kgTransferColsPromise = (async () => {
      const [hasLinkedCol, hasTransferCol, hasEntryTypeCol] = await Promise.all([
        ensureKgTransferColumn(
          'linked_deduction_id',
          'ALTER TABLE supplier_kg_deductions ADD COLUMN linked_deduction_id INT DEFAULT NULL'
        ),
        ensureKgTransferColumn(
          'transfer_contact_id',
          'ALTER TABLE supplier_kg_deductions ADD COLUMN transfer_contact_id INT DEFAULT NULL'
        ),
        ensureKgTransferColumn(
          'entry_type',
          "ALTER TABLE supplier_kg_deductions ADD COLUMN entry_type VARCHAR(10) NOT NULL DEFAULT 'CR'"
        ),
      ]);
      if (!hasLinkedCol || !hasTransferCol || !hasEntryTypeCol) {
        kgTransferColsPromise = null;
      }
      return { hasLinkedCol, hasTransferCol, hasEntryTypeCol };
    })();
  }
  return kgTransferColsPromise;
};

ensureKgTransferColumns().catch(() => {});

const getMaterialTypeForSupplier = async (connection, contactId, fallback = 'SC') => {
  const [suppRows] = await connection.query(
    'SELECT material_type FROM supplier_details WHERE contact_id = ? LIMIT 1',
    [contactId]
  );
  return suppRows[0]?.material_type || fallback || 'SC';
};

const recalcUniqueSuppliers = async (connection, supplierIds) => {
  const uniqueIds = Array.from(
    new Set(
      (supplierIds || [])
        .map((id) => parseInt(id, 10))
        .filter((id) => Number.isFinite(id) && id > 0)
    )
  );
  const results = [];
  for (const cid of uniqueIds) {
    const res = await recalculateSupplierKGBalances(cid, connection);
    results.push({ contact_id: cid, ...res });
  }
  return results;
};

const SupplierKGDeduction = {
  create: async (data) => {
    const { hasLinkedCol, hasTransferCol, hasEntryTypeCol } = await ensureKgTransferColumns();
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      const { contact_id, supplier2_id, transfer_contact_id, date, net_kg, notes } = data;
      const supplier1Id = parseInt(contact_id, 10);
      const rawSupplier2 = supplier2_id ?? transfer_contact_id ?? null;
      const supplier2Id =
        rawSupplier2 !== null && rawSupplier2 !== undefined && rawSupplier2 !== ''
          ? parseInt(rawSupplier2, 10)
          : null;
      const numKg = parseFloat(net_kg) || 0;
      const txnDate = date || new Date().toISOString().split('T')[0];
      const txnNotes = notes && String(notes).trim() ? String(notes).trim() : null;
      const entryType1 = normalizeEntryType(data.entry_type, 'CR');
      const entryType2 = normalizeEntryType(data.supplier2_entry_type ?? data.transfer_entry_type, 'CR');

      if (!supplier1Id || Number.isNaN(supplier1Id)) {
        throw new Error('Supplier (contact_id) is required');
      }
      if (numKg <= 0) {
        throw new Error('Net KG must be greater than 0');
      }
      if (supplier2Id !== null) {
        if (Number.isNaN(supplier2Id) || supplier2Id <= 0) {
          throw new Error('Invalid second supplier');
        }
        if (supplier2Id === supplier1Id) {
          throw new Error('Please select two different suppliers for Net KG transfer');
        }
      }

      const materialType1 = await getMaterialTypeForSupplier(connection, supplier1Id, data.material_type);

      if (supplier2Id && hasLinkedCol && hasTransferCol) {
        const materialType2 = await getMaterialTypeForSupplier(connection, supplier2Id, 'SC');

        const [res1] = hasEntryTypeCol
          ? await connection.query(
              `INSERT INTO supplier_kg_deductions (contact_id, date, net_kg, material_type, notes, transfer_contact_id, entry_type)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [supplier1Id, txnDate, numKg, materialType1, txnNotes, supplier2Id, entryType1]
            )
          : await connection.query(
              `INSERT INTO supplier_kg_deductions (contact_id, date, net_kg, material_type, notes, transfer_contact_id)
               VALUES (?, ?, ?, ?, ?, ?)`,
              [supplier1Id, txnDate, numKg, materialType1, txnNotes, supplier2Id]
            );
        const [res2] = hasEntryTypeCol
          ? await connection.query(
              `INSERT INTO supplier_kg_deductions (contact_id, date, net_kg, material_type, notes, linked_deduction_id, transfer_contact_id, entry_type)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              [supplier2Id, txnDate, numKg, materialType2, txnNotes, res1.insertId, supplier1Id, entryType2]
            )
          : await connection.query(
              `INSERT INTO supplier_kg_deductions (contact_id, date, net_kg, material_type, notes, linked_deduction_id, transfer_contact_id)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [supplier2Id, txnDate, numKg, materialType2, txnNotes, res1.insertId, supplier1Id]
            );
        await connection.query(
          'UPDATE supplier_kg_deductions SET linked_deduction_id = ? WHERE id = ?',
          [res2.insertId, res1.insertId]
        );

        const balanceResults = await recalcUniqueSuppliers(connection, [supplier1Id, supplier2Id]);
        await connection.commit();

        return {
          id: res1.insertId,
          linked_deduction_id: res2.insertId,
          contact_id: supplier1Id,
          transfer_contact_id: supplier2Id,
          is_transfer: true,
          entry_type: entryType1,
          transfer_entry_type: entryType2,
          date: txnDate,
          net_kg: numKg,
          material_type: materialType1,
          notes: txnNotes,
          balanceResults
        };
      }

      const [insertResult] = hasEntryTypeCol
        ? await connection.query(
            `INSERT INTO supplier_kg_deductions (contact_id, date, net_kg, material_type, notes, entry_type)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [supplier1Id, txnDate, numKg, materialType1, txnNotes, entryType1]
          )
        : await connection.query(
            `INSERT INTO supplier_kg_deductions (contact_id, date, net_kg, material_type, notes)
             VALUES (?, ?, ?, ?, ?)`,
            [supplier1Id, txnDate, numKg, materialType1, txnNotes]
          );

      const balanceResult = await recalculateSupplierKGBalances(supplier1Id, connection);
      await connection.commit();

      return {
        id: insertResult.insertId,
        contact_id: supplier1Id,
        is_transfer: false,
        entry_type: entryType1,
        date: txnDate,
        net_kg: numKg,
        material_type: materialType1,
        notes: txnNotes,
        balanceResult
      };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  getAll: async (options = {}) => {
    const { hasLinkedCol, hasTransferCol, hasEntryTypeCol } = await ensureKgTransferColumns();
    const { contact_id, page = 1, limit = 100, search = '' } = options;
    const offset = (page - 1) * limit;

    let whereClause = '1=1';
    const params = [];

    if (contact_id) {
      whereClause += ' AND d.contact_id = ?';
      params.push(contact_id);
    }

    if (search && search.trim()) {
      const s = `%${search.trim()}%`;
      if (hasTransferCol) {
        whereClause += ' AND (c.contact_name LIKE ? OR c.code LIKE ? OR d.notes LIKE ? OR pc.contact_name LIKE ? OR pc.code LIKE ?)';
        params.push(s, s, s, s, s);
      } else {
        whereClause += ' AND (c.contact_name LIKE ? OR c.code LIKE ? OR d.notes LIKE ?)';
        params.push(s, s, s);
      }
    }

    const partnerJoin = hasTransferCol ? 'LEFT JOIN contacts pc ON pc.id = d.transfer_contact_id' : '';
    const linkedRowJoin = hasLinkedCol ? 'LEFT JOIN supplier_kg_deductions pd ON pd.id = d.linked_deduction_id' : '';
    const linkedSelect = hasLinkedCol
      ? ', (d.linked_deduction_id IS NOT NULL) AS is_transfer'
      : ', 0 AS is_transfer';
    const partnerSelect = hasTransferCol
      ? ', pc.contact_name AS transfer_supplier_name, pc.code AS transfer_supplier_code'
      : ', NULL AS transfer_supplier_name, NULL AS transfer_supplier_code';
    const entryTypeSelect = hasEntryTypeCol
      ? hasLinkedCol
        ? ", COALESCE(d.entry_type, 'CR') AS entry_type, pd.entry_type AS transfer_entry_type"
        : ", COALESCE(d.entry_type, 'CR') AS entry_type, NULL AS transfer_entry_type"
      : ", 'CR' AS entry_type, NULL AS transfer_entry_type";

    const countQuery = `
      SELECT COUNT(*) as total 
      FROM supplier_kg_deductions d
      LEFT JOIN contacts c ON c.id = d.contact_id
      ${partnerJoin}
      WHERE ${whereClause}
    `;
    const [countRows] = await db.query(countQuery, params);
    const total = countRows[0]?.total || 0;

    const dataQuery = `
      SELECT 
        d.*,
        c.contact_name,
        c.code AS supplier_code
        ${partnerSelect}
        ${linkedSelect}
        ${entryTypeSelect}
      FROM supplier_kg_deductions d
      LEFT JOIN contacts c ON c.id = d.contact_id
      ${partnerJoin}
      ${linkedRowJoin}
      WHERE ${whereClause}
      ORDER BY d.date DESC, d.id DESC
      LIMIT ? OFFSET ?
    `;
    const [rows] = await db.query(dataQuery, [...params, parseInt(limit, 10), parseInt(offset, 10)]);

    return {
      data: rows,
      total,
      page: parseInt(page, 10),
      totalPages: Math.ceil(total / limit)
    };
  },

  getById: async (id) => {
    const { hasLinkedCol, hasTransferCol, hasEntryTypeCol } = await ensureKgTransferColumns();
    const partnerJoin = hasTransferCol ? 'LEFT JOIN contacts pc ON pc.id = d.transfer_contact_id' : '';
    const linkedRowJoin = hasLinkedCol ? 'LEFT JOIN supplier_kg_deductions pd ON pd.id = d.linked_deduction_id' : '';
    const linkedSelect = hasLinkedCol
      ? ', (d.linked_deduction_id IS NOT NULL) AS is_transfer'
      : ', 0 AS is_transfer';
    const partnerSelect = hasTransferCol
      ? ', pc.contact_name AS transfer_supplier_name, pc.code AS transfer_supplier_code'
      : ', NULL AS transfer_supplier_name, NULL AS transfer_supplier_code';
    const entryTypeSelect = hasEntryTypeCol
      ? hasLinkedCol
        ? ", COALESCE(d.entry_type, 'CR') AS entry_type, pd.entry_type AS transfer_entry_type"
        : ", COALESCE(d.entry_type, 'CR') AS entry_type, NULL AS transfer_entry_type"
      : ", 'CR' AS entry_type, NULL AS transfer_entry_type";

    const query = `
      SELECT 
        d.*,
        c.contact_name,
        c.code AS supplier_code
        ${partnerSelect}
        ${linkedSelect}
        ${entryTypeSelect}
      FROM supplier_kg_deductions d
      LEFT JOIN contacts c ON c.id = d.contact_id
      ${partnerJoin}
      ${linkedRowJoin}
      WHERE d.id = ?
    `;
    const [rows] = await db.query(query, [id]);
    return rows.length > 0 ? rows[0] : null;
  },

  update: async (id, data) => {
    const { hasLinkedCol, hasTransferCol, hasEntryTypeCol } = await ensureKgTransferColumns();
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      // 1. Lock existing record (same transactional pattern as Payment.update)
      const [existingRows] = await connection.query(
        'SELECT * FROM supplier_kg_deductions WHERE id = ? LIMIT 1 FOR UPDATE',
        [id]
      );
      if (existingRows.length === 0) {
        throw new Error('Deduction not found');
      }
      const existing = existingRows[0];

      let pairedRow = null;
      if (hasLinkedCol && existing.linked_deduction_id) {
        const [pairedRows] = await connection.query(
          'SELECT * FROM supplier_kg_deductions WHERE id = ? LIMIT 1 FOR UPDATE',
          [existing.linked_deduction_id]
        );
        if (pairedRows.length > 0) {
          pairedRow = pairedRows[0];
        }
      }

      const affectedSupplierIds = [
        existing.contact_id,
        pairedRow?.contact_id,
        existing.transfer_contact_id,
      ];

      const supplier1Id = parseInt(data.contact_id ?? existing.contact_id, 10);
      const rawSupplier2 = data.supplier2_id !== undefined ? data.supplier2_id : data.transfer_contact_id;
      const supplier2Id =
        rawSupplier2 !== undefined
          ? rawSupplier2 !== null && rawSupplier2 !== ''
            ? parseInt(rawSupplier2, 10)
            : null
          : existing.transfer_contact_id
            ? parseInt(existing.transfer_contact_id, 10)
            : null;

      const numKg =
        data.net_kg !== undefined ? parseFloat(data.net_kg) || 0 : parseFloat(existing.net_kg) || 0;
      const txnDate = data.date || existing.date || new Date().toISOString().split('T')[0];
      const txnNotes =
        data.notes !== undefined
          ? data.notes && String(data.notes).trim()
            ? String(data.notes).trim()
            : null
          : existing.notes;

      if (!supplier1Id || Number.isNaN(supplier1Id)) {
        throw new Error('Supplier (contact_id) is required');
      }
      if (numKg <= 0) {
        throw new Error('Net KG must be greater than 0');
      }
      if (supplier2Id !== null) {
        if (Number.isNaN(supplier2Id) || supplier2Id <= 0) {
          throw new Error('Invalid second supplier');
        }
        if (supplier2Id === supplier1Id) {
          throw new Error('Please select two different suppliers for Net KG transfer');
        }
      }

      const materialType1 = await getMaterialTypeForSupplier(connection, supplier1Id, existing.material_type);
      const entryType1 = normalizeEntryType(
        data.entry_type !== undefined ? data.entry_type : existing.entry_type,
        'CR'
      );
      const rawEntryType2 =
        data.supplier2_entry_type !== undefined
          ? data.supplier2_entry_type
          : data.transfer_entry_type !== undefined
            ? data.transfer_entry_type
            : pairedRow?.entry_type;
      const entryType2 = normalizeEntryType(rawEntryType2, 'CR');
      const entryColSql = hasEntryTypeCol ? ', entry_type = ?' : '';
      const entryVal1 = hasEntryTypeCol ? [entryType1] : [];
      const entryVal2 = hasEntryTypeCol ? [entryType2] : [];

      if (supplier2Id && hasLinkedCol && hasTransferCol) {
        const materialType2 = await getMaterialTypeForSupplier(connection, supplier2Id, 'SC');

        if (pairedRow) {
          await connection.query(
            `UPDATE supplier_kg_deductions
             SET contact_id = ?, date = ?, net_kg = ?, material_type = ?, notes = ?, transfer_contact_id = ?, linked_deduction_id = ?${entryColSql}
             WHERE id = ?`,
            [supplier1Id, txnDate, numKg, materialType1, txnNotes, supplier2Id, pairedRow.id, ...entryVal1, id]
          );
          await connection.query(
            `UPDATE supplier_kg_deductions
             SET contact_id = ?, date = ?, net_kg = ?, material_type = ?, notes = ?, transfer_contact_id = ?, linked_deduction_id = ?${entryColSql}
             WHERE id = ?`,
            [supplier2Id, txnDate, numKg, materialType2, txnNotes, supplier1Id, id, ...entryVal2, pairedRow.id]
          );
        } else {
          const [res2] = hasEntryTypeCol
            ? await connection.query(
                `INSERT INTO supplier_kg_deductions (contact_id, date, net_kg, material_type, notes, linked_deduction_id, transfer_contact_id, entry_type)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [supplier2Id, txnDate, numKg, materialType2, txnNotes, id, supplier1Id, entryType2]
              )
            : await connection.query(
                `INSERT INTO supplier_kg_deductions (contact_id, date, net_kg, material_type, notes, linked_deduction_id, transfer_contact_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [supplier2Id, txnDate, numKg, materialType2, txnNotes, id, supplier1Id]
              );
          await connection.query(
            `UPDATE supplier_kg_deductions
             SET contact_id = ?, date = ?, net_kg = ?, material_type = ?, notes = ?, transfer_contact_id = ?, linked_deduction_id = ?${entryColSql}
             WHERE id = ?`,
            [supplier1Id, txnDate, numKg, materialType1, txnNotes, supplier2Id, res2.insertId, ...entryVal1, id]
          );
        }
        affectedSupplierIds.push(supplier1Id, supplier2Id);
      } else {
        if (pairedRow) {
          await connection.query('DELETE FROM supplier_kg_deductions WHERE id = ?', [pairedRow.id]);
        }
        if (hasLinkedCol && hasTransferCol) {
          await connection.query(
            `UPDATE supplier_kg_deductions
             SET contact_id = ?, date = ?, net_kg = ?, material_type = ?, notes = ?, linked_deduction_id = NULL, transfer_contact_id = NULL${entryColSql}
             WHERE id = ?`,
            [supplier1Id, txnDate, numKg, materialType1, txnNotes, ...entryVal1, id]
          );
        } else {
          await connection.query(
            `UPDATE supplier_kg_deductions
             SET contact_id = ?, date = ?, net_kg = ?, material_type = ?, notes = ?${entryColSql}
             WHERE id = ?`,
            [supplier1Id, txnDate, numKg, materialType1, txnNotes, ...entryVal1, id]
          );
        }
        affectedSupplierIds.push(supplier1Id);
      }

      // Recalculate FIFO balances for BOTH old & new suppliers
      const balanceResults = await recalcUniqueSuppliers(connection, affectedSupplierIds);
      await connection.commit();

      const updated = await SupplierKGDeduction.getById(id);
      return { ...updated, balanceResults };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  delete: async (id) => {
    const { hasLinkedCol } = await ensureKgTransferColumns();
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      const selectCols = hasLinkedCol
        ? 'SELECT id, contact_id, linked_deduction_id FROM supplier_kg_deductions WHERE id = ? LIMIT 1 FOR UPDATE'
        : 'SELECT id, contact_id FROM supplier_kg_deductions WHERE id = ? LIMIT 1 FOR UPDATE';
      const [dedRows] = await connection.query(selectCols, [id]);
      if (dedRows.length === 0) {
        throw new Error('Deduction not found');
      }
      const row = dedRows[0];
      const affectedSupplierIds = [row.contact_id];
      const idsToDelete = [row.id];

      if (hasLinkedCol && row.linked_deduction_id) {
        const [pairedRows] = await connection.query(
          'SELECT id, contact_id FROM supplier_kg_deductions WHERE id = ? LIMIT 1 FOR UPDATE',
          [row.linked_deduction_id]
        );
        if (pairedRows.length > 0) {
          idsToDelete.push(pairedRows[0].id);
          affectedSupplierIds.push(pairedRows[0].contact_id);
        }
      }

      await connection.query('DELETE FROM supplier_kg_deductions WHERE id IN (?)', [idsToDelete]);

      // Recalculate balances after deletion for all affected suppliers
      await recalcUniqueSuppliers(connection, affectedSupplierIds);

      await connection.commit();
      return { success: true, id, deletedIds: idsToDelete, contactId: row.contact_id, affectedSupplierIds };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  batchDelete: async (ids) => {
    const { hasLinkedCol } = await ensureKgTransferColumns();
    const cleanIds = Array.from(
      new Set((ids || []).map((x) => parseInt(x, 10)).filter((x) => Number.isFinite(x) && x > 0))
    );
    if (cleanIds.length === 0) {
      throw new Error('No deductions selected for deletion');
    }

    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      const selectCols = hasLinkedCol
        ? 'SELECT id, contact_id, linked_deduction_id FROM supplier_kg_deductions WHERE id IN (?) FOR UPDATE'
        : 'SELECT id, contact_id FROM supplier_kg_deductions WHERE id IN (?) FOR UPDATE';
      const [rows] = await connection.query(selectCols, [cleanIds]);

      if (rows.length === 0) {
        await connection.commit();
        return { success: true, deletedCount: 0, affectedSupplierIds: [] };
      }

      const idsSet = new Set(rows.map((r) => r.id));
      const supplierIds = rows.map((r) => r.contact_id);

      if (hasLinkedCol) {
        const partnerIds = rows
          .map((r) => r.linked_deduction_id)
          .filter((pid) => pid && !idsSet.has(pid));
        if (partnerIds.length > 0) {
          const [partnerRows] = await connection.query(
            'SELECT id, contact_id FROM supplier_kg_deductions WHERE id IN (?) FOR UPDATE',
            [partnerIds]
          );
          for (const pr of partnerRows) {
            idsSet.add(pr.id);
            supplierIds.push(pr.contact_id);
          }
        }
      }

      const allDeleteIds = Array.from(idsSet);
      const [delRes] = await connection.query(
        'DELETE FROM supplier_kg_deductions WHERE id IN (?)',
        [allDeleteIds]
      );

      await recalcUniqueSuppliers(connection, supplierIds);
      await connection.commit();

      return {
        success: true,
        deletedCount: delRes.affectedRows || allDeleteIds.length,
        deletedIds: allDeleteIds,
        affectedSupplierIds: Array.from(new Set(supplierIds)),
      };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  },

  deleteByContactId: async (contactId) => {
    const { hasLinkedCol, hasTransferCol } = await ensureKgTransferColumns();
    const cid = parseInt(contactId, 10);
    if (!cid || Number.isNaN(cid)) {
      throw new Error('Valid contact_id is required');
    }

    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      const [existingRows] = await connection.query(
        hasLinkedCol
          ? 'SELECT id, linked_deduction_id FROM supplier_kg_deductions WHERE contact_id = ? FOR UPDATE'
          : 'SELECT id FROM supplier_kg_deductions WHERE contact_id = ? FOR UPDATE',
        [cid]
      );

      if (existingRows.length === 0) {
        await connection.commit();
        return { success: true, deletedCount: 0, contactId: cid };
      }

      if (hasLinkedCol) {
        const partnerIds = existingRows.map((r) => r.linked_deduction_id).filter(Boolean);
        if (partnerIds.length > 0) {
          const clearSql = hasTransferCol
            ? 'UPDATE supplier_kg_deductions SET linked_deduction_id = NULL, transfer_contact_id = NULL WHERE id IN (?)'
            : 'UPDATE supplier_kg_deductions SET linked_deduction_id = NULL WHERE id IN (?)';
          await connection.query(clearSql, [partnerIds]);
        }
      }

      const [delRes] = await connection.query(
        'DELETE FROM supplier_kg_deductions WHERE contact_id = ?',
        [cid]
      );

      await recalculateSupplierKGBalances(cid, connection);
      await connection.commit();

      return {
        success: true,
        deletedCount: delRes.affectedRows || existingRows.length,
        contactId: cid,
      };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }
};

module.exports = SupplierKGDeduction;
