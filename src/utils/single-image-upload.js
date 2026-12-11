// src/utils/single-image-upload.js
// Middleware for routes that take ONE image (the pharmacy logo), in memory.
//
// It owns its multer instance so the rules live in one place, and it turns every rejection into a 400 a
// person can act on. Before, a wrong type or a file over the limit surfaced from multer as a bare Error,
// which the global handler answered with a 500 "Something went wrong".

const multer = require('multer');
const { sendError } = require('../core/errors/send-error');

const MAX_MB = 5;
// Types browsers and phones can all display. HEIC and GIF are not accepted.
const EXT_BY_MIME = Object.freeze({ 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' });
const TYPE_MESSAGE = 'Only JPG, PNG or WebP images are allowed.';

class UnsupportedImageType extends Error {}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (EXT_BY_MIME[file.mimetype] ? cb(null, true) : cb(new UnsupportedImageType(TYPE_MESSAGE))),
});

function singleImageUpload(field) {
  const handler = upload.single(field);
  return (req, res, next) => {
    handler(req, res, (err) => {
      if (!err) return next();
      const details = { requestId: req.requestId };
      if (err instanceof UnsupportedImageType) return sendError(res, 400, 'VALIDATION_ERROR', TYPE_MESSAGE, details);
      if (err.name === 'MulterError') {
        const message = err.code === 'LIMIT_FILE_SIZE'
          ? `The image is too large. Choose one that is ${MAX_MB} MB or smaller.`
          : `Send one image in the "${field}" field.`;
        return sendError(res, 400, 'VALIDATION_ERROR', message, details);
      }
      return next(err);
    });
  };
}

module.exports = { singleImageUpload, EXT_BY_MIME, MAX_MB };
