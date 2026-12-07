const express = require('express');
const router = express.Router();
const invoiceController = require('../controller/new_sales_invoide_controller');
const authMiddleware = require('../middlewares/auth'); // Optional: Add if you have auth
const checkPermission = require('../middlewares/checkPermission'); // Optional
const upload = require('../middlewares/upload');

const conditionalInvoiceUpload = (req, res, next) => {
  if (req.headers['content-type'] && req.headers['content-type'].includes('multipart/form-data')) {
    return upload.single('attachment')(req, res, (err) => {
      if (err) {
        return res.status(400).json({
          success: false,
          message: typeof err === 'string' ? err : err.message || 'File upload error',
        });
      }
      next();
    });
  }
  next();
};

// All routes use the POST method as requested
router.post('/', [authMiddleware, checkPermission('sales_invoices'), conditionalInvoiceUpload], invoiceController.createInvoice);
router.post('/getAllInvoices', [authMiddleware, checkPermission('sales_invoices')], invoiceController.getAllInvoices);
router.post('/updateInvoice', [authMiddleware, checkPermission('sales_invoices'), conditionalInvoiceUpload], invoiceController.updateInvoice);
router.post('/deleteInvoice', [authMiddleware, checkPermission('sales_invoices')], invoiceController.deleteInvoice);
router.post('/undoInvoice', [authMiddleware, checkPermission('sales_invoices')], invoiceController.undoInvoice);
router.post('/batchDeleteInvoices', [authMiddleware, checkPermission('sales_invoices')], invoiceController.batchDeleteInvoices);
// router.post('/getInvoiceList',[authMiddleware, checkPermission('sales_invoices')], invoiceController.getInvoiceList);
router.post(
  '/getInvoiceSummary',
  [authMiddleware, checkPermission('sales_invoices')],
  invoiceController.getInvoiceSummary
);
router.post(
  '/checkSalesOrderAvailability',
  [authMiddleware, checkPermission('sales_invoices')],
  invoiceController.checkSalesOrderAvailability
);
router.post('/statement', invoiceController.getStatement);

module.exports = router;
