const db = require('../config/db');
const { recalculateCustomerBalances } = require('../utils/customer_balance_helper');

let returnPetiColsPromise = null;
const ensureJobWorkReturnPetiColumns = async () => {
  if (!returnPetiColsPromise) {
    returnPetiColsPromise = (async () => {
      const cols = [
        { name: 'return_peti', ddl: 'ALTER TABLE job_work ADD COLUMN return_peti INT(11) DEFAULT NULL' },
        { name: 'return_peti_wt', ddl: 'ALTER TABLE job_work ADD COLUMN return_peti_wt DECIMAL(10,3) DEFAULT NULL' },
        { name: 'customer_id', ddl: 'ALTER TABLE job_work ADD COLUMN customer_id INT(11) DEFAULT NULL' },
        { name: 'customer_name', ddl: 'ALTER TABLE job_work ADD COLUMN customer_name VARCHAR(255) DEFAULT NULL' },
        { name: 'description', ddl: 'ALTER TABLE job_work ADD COLUMN description VARCHAR(500) DEFAULT NULL' },
      ];
      for (const col of cols) {
        try {
          const [found] = await db.query(`SHOW COLUMNS FROM job_work LIKE '${col.name}'`);
          if (!found || found.length === 0) {
            await db.query(col.ddl);
          }
        } catch (err) {
          if (!(err && (err.code === 'ER_DUP_FIELDNAME' || String(err.message || '').includes('Duplicate column')))) {
            returnPetiColsPromise = null;
            return false;
          }
        }
      }
      return true;
    })();
  }
  return returnPetiColsPromise;
};

ensureJobWorkReturnPetiColumns().catch(() => {});

const parseOptionalCustomerId = (val) => {
  if (val === undefined || val === null || val === '') return null;
  const parsed = parseInt(val, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

const calculateJobWorkFields = (data) => {
  const avakKg = parseFloat(data.avak_kg) || 0;
  const noOfPeti = parseInt(data.no_of_peti) || 0;
  const petiWt = parseFloat(data.peti_wt) || 0;
  const netKg = Math.round((avakKg - petiWt) * 1000) / 1000;

  const ratePerKg = parseFloat(data.rate_per_kg) || 0;
  const totalRs = Math.round(netKg * ratePerKg * 100) / 100;

  const customerId = parseOptionalCustomerId(data.customer_id);
  const rawCustName = data.customer_name !== undefined && data.customer_name !== null ? String(data.customer_name).trim() : '';
  const customerName = customerId ? (rawCustName || null) : null;

  const rawDesc = data.description !== undefined && data.description !== null ? String(data.description).trim() : '';
  const description = rawDesc ? rawDesc : null;

  const hasReturnPeti = data.return_peti !== undefined && data.return_peti !== null && data.return_peti !== '';
  const returnPeti = hasReturnPeti ? (parseInt(data.return_peti, 10) || 0) : null;

  const hasReturnPetiWt = data.return_peti_wt !== undefined && data.return_peti_wt !== null && data.return_peti_wt !== '';
  const returnPetiWt = hasReturnPetiWt ? (Math.round((parseFloat(data.return_peti_wt) || 0) * 1000) / 1000) : null;

  let ghati = 0;
  let status = 'Pending';

  const hasReturnKg = data.return_kg !== undefined && data.return_kg !== null && data.return_kg !== '';
  if (hasReturnKg) {
    const returnKg = parseFloat(data.return_kg) || 0;
    const effectiveReturnPetiWt = hasReturnPetiWt ? returnPetiWt : petiWt;
    const netReturnedKg = returnKg - effectiveReturnPetiWt;
    ghati = Math.round((netKg - netReturnedKg) * 1000) / 1000;
    if (ghati === 0) {
      status = 'OK'; // right mark
    } else if (ghati > 0 && ghati <= 0.300) {
      status = 'Warning'; // up to 300g dash mark
    } else {
      status = 'Danger'; // more than 300g cross mark
    }
  } else {
    ghati = 0;
    status = 'Pending';
  }

  return {
    ...data,
    customer_id: customerId,
    customer_name: customerName,
    description,
    no_of_peti: noOfPeti,
    net_kg: netKg,
    total_rs: totalRs,
    return_peti: returnPeti,
    return_peti_wt: returnPetiWt,
    ghati: ghati,
    status: status,
    return_kg: hasReturnKg ? parseFloat(data.return_kg) : null,
  };
};

const JobWork = {
  ensureReturnPetiColumns: ensureJobWorkReturnPetiColumns,

  create: async (jobWorkData) => {
    await ensureJobWorkReturnPetiColumns();
    const calculated = calculateJobWorkFields(jobWorkData);

    if (calculated.customer_id && !calculated.customer_name) {
      try {
        const [cRows] = await db.query('SELECT contact_name FROM contacts WHERE id = ? LIMIT 1', [calculated.customer_id]);
        if (cRows.length > 0) calculated.customer_name = cRows[0].contact_name;
      } catch {}
    }

    const fields = [
      'date', 'customer_id', 'customer_name', 'item_code', 'finish', 'description',
      'avak_kg', 'no_of_peti', 'peti_wt', 'net_kg', 'rate_per_kg', 'total_rs',
      'return_kg', 'return_peti', 'return_peti_wt', 'ghati', 'status', 'created_by'
    ];
    const placeholders = fields.map(() => '?').join(', ');
    const values = fields.map(field => (calculated[field] !== undefined ? calculated[field] : null));

    const query = `INSERT INTO job_work (${fields.join(', ')}) VALUES (${placeholders})`;
    const [result] = await db.query(query, values);

    if (calculated.customer_id) {
      await recalculateCustomerBalances(calculated.customer_id);
    }

    return { id: result.insertId, ...calculated };
  },

  findAll: async () => {
    await ensureJobWorkReturnPetiColumns();
    const query = `
      SELECT jw.*, COALESCE(c.contact_name, jw.customer_name) AS customer_name, c.code AS customer_code
      FROM job_work jw
      LEFT JOIN contacts c ON jw.customer_id = c.id
      ORDER BY jw.id DESC
    `;
    const [rows] = await db.query(query);
    return rows;
  },

  findById: async (id) => {
    await ensureJobWorkReturnPetiColumns();
    const query = `
      SELECT jw.*, COALESCE(c.contact_name, jw.customer_name) AS customer_name, c.code AS customer_code
      FROM job_work jw
      LEFT JOIN contacts c ON jw.customer_id = c.id
      WHERE jw.id = ?
    `;
    const [rows] = await db.query(query, [id]);
    return rows[0];
  },

  findAllPaginated: async ({ page = 1, limit = 50, search = '' }) => {
    await ensureJobWorkReturnPetiColumns();
    const offset = (page - 1) * limit;

    let whereConditions = [];
    let queryParams = [];

    if (search && search.trim() !== '') {
      const searchTerms = search.trim().split(/\s+/).filter(Boolean);
      searchTerms.forEach(term => {
        const likeTerm = `%${term}%`;
        whereConditions.push(`(
          jw.item_code LIKE ? OR
          jw.finish LIKE ? OR
          jw.date LIKE ? OR
          jw.status LIKE ? OR
          COALESCE(c.contact_name, jw.customer_name, '') LIKE ? OR
          COALESCE(c.code, '') LIKE ? OR
          COALESCE(jw.description, '') LIKE ? OR
          CAST(jw.avak_kg AS CHAR) LIKE ? OR
          CAST(jw.net_kg AS CHAR) LIKE ? OR
          CAST(jw.rate_per_kg AS CHAR) LIKE ? OR
          CAST(jw.total_rs AS CHAR) LIKE ? OR
          CAST(jw.return_kg AS CHAR) LIKE ? OR
          CAST(jw.return_peti AS CHAR) LIKE ? OR
          CAST(jw.return_peti_wt AS CHAR) LIKE ? OR
          CAST(jw.ghati AS CHAR) LIKE ?
        )`);
        queryParams.push(
          likeTerm, likeTerm, likeTerm, likeTerm, likeTerm,
          likeTerm, likeTerm, likeTerm, likeTerm, likeTerm,
          likeTerm, likeTerm, likeTerm, likeTerm, likeTerm
        );
      });
    }

    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

    const countQuery = `
      SELECT COUNT(*) as total
      FROM job_work jw
      LEFT JOIN contacts c ON jw.customer_id = c.id
      ${whereClause}
    `;
    const [countResult] = await db.query(countQuery, queryParams);
    const totalRecords = countResult[0].total;

    const dataQuery = `
      SELECT jw.*, COALESCE(c.contact_name, jw.customer_name) AS customer_name, c.code AS customer_code
      FROM job_work jw
      LEFT JOIN contacts c ON jw.customer_id = c.id
      ${whereClause}
      ORDER BY jw.id DESC
      LIMIT ? OFFSET ?
    `;
    const [rows] = await db.query(dataQuery, [...queryParams, limit, offset]);

    return {
      data: rows,
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(totalRecords / limit) || 1,
        totalRecords,
        limit
      }
    };
  },

  update: async (id, jobWorkData) => {
    await ensureJobWorkReturnPetiColumns();
    const [rawExistingRows] = await db.query('SELECT * FROM job_work WHERE id = ? LIMIT 1', [id]);
    const existing = rawExistingRows[0];
    if (!existing) return 0;

    const merged = { ...existing, ...jobWorkData };
    // Avoid keeping stale customer_name if customer_id was explicitly changed/cleared without matching customer_name
    if (Object.prototype.hasOwnProperty.call(jobWorkData, 'customer_id')) {
      const nextCid = parseOptionalCustomerId(jobWorkData.customer_id);
      if (!nextCid) {
        merged.customer_id = null;
        merged.customer_name = null;
      } else if (!Object.prototype.hasOwnProperty.call(jobWorkData, 'customer_name') && Number(existing.customer_id) !== nextCid) {
        merged.customer_name = null;
      }
    }

    const calculated = calculateJobWorkFields(merged);
    if (calculated.customer_id && !calculated.customer_name) {
      try {
        const [cRows] = await db.query('SELECT contact_name FROM contacts WHERE id = ? LIMIT 1', [calculated.customer_id]);
        if (cRows.length > 0) calculated.customer_name = cRows[0].contact_name;
      } catch {}
    }

    const allowedFields = [
      'date', 'customer_id', 'customer_name', 'item_code', 'finish', 'description',
      'avak_kg', 'no_of_peti', 'peti_wt', 'net_kg', 'rate_per_kg', 'total_rs',
      'return_kg', 'return_peti', 'return_peti_wt', 'ghati', 'status'
    ];

    const fieldsToUpdate = allowedFields.filter(field => calculated[field] !== undefined);
    if (fieldsToUpdate.length === 0) return 0;

    const setClauses = fieldsToUpdate.map(field => `${field} = ?`).join(', ');
    const values = fieldsToUpdate.map(field => calculated[field]);

    const query = `UPDATE job_work SET ${setClauses} WHERE id = ?`;
    const [result] = await db.query(query, [...values, id]);

    const customerIdsToSync = new Set(
      [parseOptionalCustomerId(existing.customer_id), calculated.customer_id].filter(Boolean)
    );
    for (const cid of customerIdsToSync) {
      await recalculateCustomerBalances(cid);
    }

    return result.affectedRows;
  },

  delete: async (id) => {
    await ensureJobWorkReturnPetiColumns();
    const [existingRows] = await db.query('SELECT customer_id FROM job_work WHERE id = ? LIMIT 1', [id]);
    const oldCustomerId = parseOptionalCustomerId(existingRows[0]?.customer_id);

    const [result] = await db.query('DELETE FROM job_work WHERE id = ?', [id]);
    if (result.affectedRows > 0 && oldCustomerId) {
      await recalculateCustomerBalances(oldCustomerId);
    }
    return result.affectedRows;
  },

  batchUpdate: async (items) => {
    if (!Array.isArray(items) || items.length === 0) return 0;
    let updatedCount = 0;
    for (const item of items) {
      if (item && item.id) {
        const { id, ...data } = item;
        const affected = await JobWork.update(id, data);
        if (affected > 0) updatedCount++;
      }
    }
    return updatedCount;
  },

  batchDelete: async (ids) => {
    if (!Array.isArray(ids) || ids.length === 0) return 0;
    await ensureJobWorkReturnPetiColumns();
    const placeholders = ids.map(() => '?').join(',');
    const [existingRows] = await db.query(
      `SELECT DISTINCT customer_id FROM job_work WHERE id IN (${placeholders}) AND customer_id IS NOT NULL`,
      ids
    );
    const affectedCustomerIds = existingRows
      .map(r => parseOptionalCustomerId(r.customer_id))
      .filter(Boolean);

    const [result] = await db.query(`DELETE FROM job_work WHERE id IN (${placeholders})`, ids);
    if (result.affectedRows > 0) {
      for (const cid of affectedCustomerIds) {
        await recalculateCustomerBalances(cid);
      }
    }
    return result.affectedRows;
  },

  getJobWorkCustomers: async () => {
    const [hasCol] = await db.query("SHOW COLUMNS FROM customer_details LIKE 'is_job_work'");
    if (!hasCol || hasCol.length === 0) {
      return [];
    }
    const [rows] = await db.query(
      `SELECT c.id, c.contact_name, c.code
       FROM contacts c
       INNER JOIN customer_details cd ON cd.contact_id = c.id
       WHERE c.type = 'Customer' AND COALESCE(cd.is_job_work, 0) = 1
       ORDER BY c.contact_name ASC, c.id ASC`
    );
    return rows;
  },

  getJWQty: async (itemCode, finish) => {
    await ensureJobWorkReturnPetiColumns();
    const query = `
      SELECT ROUND(COALESCE(SUM(COALESCE(return_kg, 0) - COALESCE(return_peti_wt, peti_wt, 0)), 0), 3) AS jw_qty
      FROM job_work
      WHERE item_code = ? AND finish = ? AND return_kg IS NOT NULL
    `;
    const [rows] = await db.query(query, [itemCode, finish]);
    return rows[0] ? parseFloat(rows[0].jw_qty) || 0 : 0;
  }
};

module.exports = JobWork;
