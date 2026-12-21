const multer = require('multer');
const path = require('path');

// Set up storage engine for multer
const storage = multer.diskStorage({
  destination: './uploads/', // Make sure this folder exists in your project root
  filename: function(req, file, cb) {
    // Generate a unique filename to avoid conflicts
    cb(null, file.fieldname + '-' + Date.now() + path.extname(file.originalname));
  }
});

// Initialize multer with the storage configuration
const upload = multer({
  storage: storage,
  limits: { fileSize: 10000000 }, // Limit file size to 10MB
  fileFilter: function(req, file, cb) {
    checkFileType(file, cb);
  }
}); // REMOVED .single('image') from here

// Helper function to check for allowed file types
function checkFileType(file, cb) {
  const allowedExtensions = /^\.(jpeg|jpg|png|gif|webp|bmp|pdf|doc|docx|xls|xlsx|csv|txt|rtf)$/;
  const ext = path.extname(file.originalname || '').toLowerCase();
  const extname = allowedExtensions.test(ext);

  const allowedMimeTypes = new Set([
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'text/csv',
    'application/csv',
    'text/plain',
    'application/rtf',
    'text/rtf',
    'application/octet-stream',
  ]);
  const mimetype =
    /^image\/(jpeg|jpg|png|gif|webp|bmp)$/.test(file.mimetype) ||
    allowedMimeTypes.has(file.mimetype);

  if (mimetype && extname) {
    return cb(null, true);
  } else {
    cb('Error: Unsupported file type! Allowed: Images, PDF, Word, Excel, CSV, TXT, RTF.');
  }
}

// Export the configured multer instance
// Now it can be used as upload.single(), upload.array(), etc. in your routes.
module.exports = upload;

