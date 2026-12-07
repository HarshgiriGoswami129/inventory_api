const fs = require('fs');
const path = require('path');
const Invoice = require('../model/new_sales_invoice_model');
const { logUserActivity } = require('../utils/activityLogger');
const { compareChanges } = require('../utils/compareChanges');
const SalesLock = require('../model/sales_lock_model');
const UndoAction = require('../model/undo_action_model');

const parseInvoiceRequestBody = (req) => {
  if (req.body && typeof req.body.payload === 'string') {
    try {
      return JSON.parse(req.body.payload);
    } catch (e) {
      throw new Error('Invalid invoice payload JSON');
    }
  }
  return { ...(req.body || {}) };
};

const safeRemoveUploadedFile = (relativeUrl) => {
  if (!relativeUrl || typeof relativeUrl !== 'string') return;
  const filename = path.basename(relativeUrl);
  if (!filename) return;
  const fullPath = path.join(__dirname, '..', 'uploads', filename);
  fs.unlink(fullPath, () => {});
};

const invoiceController = {
  createInvoice: async (req, res) => {
    // Unchanged
    try {
      // Check if sales invoices module is locked
      const isLocked = await SalesLock.isLocked('sales_invoices');
      if (isLocked) {
        return res.status(403).json({
          success: false,
          message: 'Sales Invoices are currently locked. Cannot create sales invoices.'
        });
      }

      const invoiceData = parseInvoiceRequestBody(req);
      if (req.file) {
        invoiceData.attachment_url = `/uploads/${req.file.filename}`;
      }

      console.log('--- Full Request Body Received in Controller ---');
      console.log(JSON.stringify(invoiceData, null, 2));
      const newInvoice = await Invoice.create(invoiceData);
      await logUserActivity(req, {
        model_name: 'invoices',
        action_type: 'CREATE',
        record_id: newInvoice.id,
        description: `Created invoice ${invoiceData.invoice_number || ''}`
      });

      const undoActionId = await UndoAction.recordAction({
        user_id: req.user?.id,
        user_name: req.user?.username || req.user?.name,
        module: 'sales_invoices',
        action_type: 'CREATE_SALES_INVOICE',
        record_id: newInvoice.id,
        record_identifier: `SI #${invoiceData.invoice_number || newInvoice.id} (${invoiceData.customer_id || ''})`,
        description: `Created Sales Invoice #${invoiceData.invoice_number || newInvoice.id}`,
        action_data: {
          invoice_id: newInvoice.id,
          invoice_number: invoiceData.invoice_number,
          customer_id: invoiceData.customer_id
        }
      });

      res.status(201).json({ success: true, message: 'Invoice created successfully', data: newInvoice, undoActionId });
    } catch (error) {
      res.status(500).json({ success: false, message: 'Server Error', error: error.message });
    }
  },

  getAllInvoices: async (req, res) => {
    // Unchanged
    try {
      const invoices = await Invoice.findAll();
      res.status(200).json({ success: true, data: invoices });
    } catch (error) {
      res.status(500).json({ success: false, message: 'Server Error', error: error.message });
    }
  },

  // --- CHANGE: Modified to work with the new advanced model function ---
  updateInvoice: async (req, res) => {
    try {
      const invoiceData = parseInvoiceRequestBody(req);
      const { id } = invoiceData;
      if (!id) {
        return res.status(400).json({ success: false, message: 'Invoice ID is required in the body.' });
      }

      // Fetch old record before updating
      const oldRecord = await Invoice.findById(id);
      if (!oldRecord) {
        return res.status(404).json({ success: false, message: 'Invoice not found' });
      }

      if (req.file) {
        invoiceData.attachment_url = `/uploads/${req.file.filename}`;
        if (oldRecord.attachment_url && oldRecord.attachment_url !== invoiceData.attachment_url) {
          safeRemoveUploadedFile(oldRecord.attachment_url);
        }
      } else if (invoiceData.remove_attachment === true || invoiceData.remove_attachment === 'true' || req.body?.remove_attachment === 'true') {
        invoiceData.attachment_url = null;
        if (oldRecord.attachment_url) {
          safeRemoveUploadedFile(oldRecord.attachment_url);
        }
      }

      // Pass the entire request body to the model's update function.
      // The model is now smart enough to handle the complex data structure.
      const result = await Invoice.update(id, invoiceData);

      if (result.success) {
        // Compare old vs new values (excluding items array for simplicity)
        const { items, deleted_item_ids, cartons, remove_attachment, ...mainData } = invoiceData;
        const changes = compareChanges(oldRecord, mainData);

        await logUserActivity(req, {
          model_name: 'invoices',
          action_type: 'UPDATE',
          record_id: id,
          description: 'Updated invoice',
          changes: changes
        });
        res.status(200).json({ success: true, message: 'Invoice updated successfully' });
      } else {
        // This case might not be reached if errors are thrown, but it's good practice.
        res.status(404).json({ success: false, message: 'Invoice not found or update failed' });
      }
    } catch (error) {
      res.status(500).json({ success: false, message: 'Server Error', error: error.message });
    }
  },

  deleteInvoice: async (req, res) => {
    // Unchanged
    try {
      const { id } = req.body;
      if (!id) {
        return res.status(400).json({ success: false, message: 'Invoice ID is required in the body.' });
      }
      const affectedRows = await Invoice.delete(id);
      if (affectedRows === 0) {
        return res.status(404).json({ success: false, message: 'Invoice not found' });
      }
      await logUserActivity(req, {
        model_name: 'invoices',
        action_type: 'DELETE',
        record_id: id,
        description: 'Deleted invoice'
      });
      res.status(200).json({ success: true, message: 'Invoice deleted successfully' });
    } catch (error) {
      res.status(500).json({ success: false, message: 'Server Error', error: error.message });
    }
  },

  undoInvoice: async (req, res) => {
    try {
      const { id, reason } = req.body;
      if (!id) {
        return res.status(400).json({ success: false, message: 'Invoice ID is required in the body.' });
      }

      const result = await Invoice.undoInvoice(id, req.user?.id || null, reason || null);

      if (!result.success) {
        return res.status(404).json({ success: false, message: 'Invoice not found' });
      }

      await logUserActivity(req, {
        model_name: 'invoices',
        action_type: 'DELETE',
        record_id: id,
        description: `Undo invoice ${result.invoice_number || id}${reason ? `: ${reason}` : ''}`
      });

      res.status(200).json({
        success: true,
        message: 'Invoice undo completed successfully.',
        data: result
      });
    } catch (error) {
      res.status(500).json({ success: false, message: 'Server Error', error: error.message });
    }
  },

  getInvoiceSummary: async (req, res) => {
    try {
      const { page = 1, limit = 10, search = '' } = req.body;

      const isAll = limit === 'all' || Number(limit) >= 100000;
      const result = await Invoice.getInvoiceSummaryPaginated({
        page: isAll ? 1 : (parseInt(page) || 1),
        limit: isAll ? 1000000 : (parseInt(limit) || 10),
        search: search || ''
      });

      res.status(200).json({
        success: true,
        data: result.data,
        pagination: result.pagination
      });
    } catch (error) {
      res.status(500).json({ success: false, message: 'Server Error', error: error.message });
    }
  },
  // Add this new function inside the invoiceController object

  getStatement: async (req, res) => {
    try {
      const { customer_id } = req.body; // Get customer_id from query params (e.g., /api/statement?customer_id=CUST-003)

      if (!customer_id) {
        return res.status(400).json({ success: false, message: 'Customer ID is required.' });
      }

      const statementData = await Invoice.getStatementByCustomerId(customer_id);
      res.status(200).json({ success: true, data: statementData });

    } catch (error) {
      if (error.message === 'Customer not found.') {
        return res.status(404).json({ success: false, message: error.message });
      }
      res.status(500).json({ success: false, message: 'Server Error', error: error.message });
    }
  },

  // Batch delete multiple invoices
  batchDeleteInvoices: async (req, res) => {
    try {
      const { ids } = req.body;

      if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ success: false, message: 'Request body must contain ids array.' });
      }

      let deletedCount = 0;
      const failed = [];

      for (const id of ids) {
        try {
          const affected = await Invoice.delete(id);
          if (affected > 0) {
            deletedCount++;
            await logUserActivity(req, {
              model_name: 'invoices',
              action_type: 'DELETE',
              record_id: id,
              description: 'Deleted invoice (batch)'
            });
          } else {
            failed.push({ id, message: 'Invoice not found' });
          }
        } catch (error) {
          failed.push({ id, message: error.message });
        }
      }

      res.status(200).json({ success: true, deletedCount, failed });

    } catch (error) {
      res.status(500).json({ success: false, message: 'Server Error', error: error.message });
    }
  },

  checkSalesOrderAvailability: async (req, res) => {
    try {
      const { customer_id, invoice_id = null, items = [] } = req.body || {};
      const result = await Invoice.checkSalesOrderAvailability({
        customer_id,
        invoice_id,
        items
      });
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      res.status(500).json({ success: false, message: 'Server Error', error: error.message });
    }
  },
};

module.exports = invoiceController;