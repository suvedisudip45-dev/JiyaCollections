import multer from "multer";
import path from "node:path";
import { readFile, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  ALL_SUPPORTED_UPLOAD_MIME_TYPES,
  CAMPAIGN_MEDIA_MIME_TYPES,
  CUSTOMER_EVIDENCE_IMAGE_MIME_TYPES,
  IMAGE_MIME_TYPES,
  PDF_MIME_TYPES,
  validateUploadBuffer,
  validateUploadMetadata,
} from "../utils/uploadFileValidation.js";

const MAX_IMAGE_FILE_SIZE = 10 * 1024 * 1024;
const MAX_EVIDENCE_FILE_SIZE = 8 * 1024 * 1024;
const MAX_CAMPAIGN_FILE_SIZE = 50 * 1024 * 1024;
const MAX_TOTAL_FILES = 20;

const sanitizeFilename = (original) => {
  if (!original || typeof original !== "string") return `upload_${Date.now()}`;
  let clean = original
    .replace(/\0/g, "")
    .replace(/%00/gi, "")
    .replace(/\.\./g, "")
    .replace(/[/\\]/g, "_")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, "");
  const ext = path.extname(clean).toLowerCase();
  const base = path.basename(clean, ext).replace(/[^a-zA-Z0-9_\-. ]/g, "_").substring(0, 200);
  return `${base}${ext}` || `upload_${Date.now()}`;
};

const storage = multer.diskStorage({
  filename: (_req, file, callback) => {
    callback(null, `${Date.now()}_${randomUUID()}_${sanitizeFilename(file.originalname)}`);
  },
});

const createUploader = (allowedMimeTypes, fileSize, fileCount = 1) => multer({
  storage,
  fileFilter: (_req, file, callback) => {
    const validationError = validateUploadMetadata(file, allowedMimeTypes);
    if (validationError) {
      const error = new Error(validationError);
      error.code = "INVALID_FILE_TYPE";
      return callback(error, false);
    }
    return callback(null, true);
  },
  limits: { fileSize, files: fileCount },
});

const imageUploader = createUploader(IMAGE_MIME_TYPES, MAX_IMAGE_FILE_SIZE, MAX_TOTAL_FILES);
const evidenceUploader = createUploader(IMAGE_MIME_TYPES, MAX_EVIDENCE_FILE_SIZE);
const customerReturnEvidenceUploader = createUploader(
  CUSTOMER_EVIDENCE_IMAGE_MIME_TYPES,
  MAX_EVIDENCE_FILE_SIZE,
  5,
);
const profileImageUploader = createUploader(IMAGE_MIME_TYPES, MAX_IMAGE_FILE_SIZE);
const pdfUploader = createUploader(PDF_MIME_TYPES, MAX_IMAGE_FILE_SIZE);
const campaignMediaUploader = createUploader(CAMPAIGN_MEDIA_MIME_TYPES, MAX_CAMPAIGN_FILE_SIZE);

const getUploadedFiles = (req) => {
  if (req.file) return [req.file];
  if (Array.isArray(req.files)) return req.files;
  return req.files ? Object.values(req.files).flat() : [];
};

const verifyMagicBytes = async (req, res, next) => {
  const files = getUploadedFiles(req);
  if (files.length === 0) return next();

  const invalidFiles = [];
  for (const file of files) {
    try {
      const metadataError = validateUploadMetadata(file, ALL_SUPPORTED_UPLOAD_MIME_TYPES);
      if (metadataError) {
        invalidFiles.push({ file, reason: metadataError });
        continue;
      }

      const buffer = await readFile(file.path);
      const contentError = await validateUploadBuffer(file, buffer);
      if (contentError) invalidFiles.push({ file, reason: contentError });
    } catch {
      invalidFiles.push({ file, reason: "File content could not be read for validation." });
    }
  }

  if (invalidFiles.length > 0) {
    await Promise.all(files.map((file) => unlink(file.path).catch(() => {})));
    return res.status(400).json({
      success: false,
      code: "INVALID_UPLOAD_CONTENT",
      message: "One or more uploaded files failed content validation.",
      details: invalidFiles.map(({ file, reason }) => `${file.originalname}: ${reason}`),
    });
  }

  return next();
};

const wrapUpload = (uploadMiddleware, messages) => [
  (req, res, next) => {
    uploadMiddleware(req, res, (error) => {
      if (!error) return next();

      const tooLarge = error.code === "LIMIT_FILE_SIZE";
      const tooMany = error.code === "LIMIT_FILE_COUNT";
      const status = tooLarge ? 413 : 400;
      const message = tooLarge
        ? messages.tooLarge
        : tooMany
          ? messages.tooMany
          : error.code === "INVALID_FILE_TYPE"
            ? error.message
            : messages.failed;

      return res.status(status).json({
        success: false,
        code: tooLarge ? messages.tooLargeCode : error.code === "INVALID_FILE_TYPE" ? "INVALID_FILE_TYPE" : "UPLOAD_FAILED",
        message,
      });
    });
  },
  verifyMagicBytes,
];

const secureProductUpload = wrapUpload(imageUploader.any(), {
  tooLarge: "Images must be 10 MB or smaller.",
  tooLargeCode: "IMAGE_TOO_LARGE",
  tooMany: `Too many images. Maximum ${MAX_TOTAL_FILES} files allowed per request.`,
  failed: "Image upload failed.",
});

const secureSingleImageUpload = (fieldName) => wrapUpload(imageUploader.single(fieldName), {
  tooLarge: "Images must be 10 MB or smaller.",
  tooLargeCode: "IMAGE_TOO_LARGE",
  tooMany: "Only one image may be uploaded.",
  failed: "Image upload failed.",
});

const secureImageFieldsUpload = (fields) => wrapUpload(imageUploader.fields(fields), {
  tooLarge: "Images must be 10 MB or smaller.",
  tooLargeCode: "IMAGE_TOO_LARGE",
  tooMany: `Too many images. Maximum ${MAX_TOTAL_FILES} files allowed per request.`,
  failed: "Image upload failed.",
});

const secureEvidenceUpload = (fieldName = "evidence") => wrapUpload(evidenceUploader.single(fieldName), {
  tooLarge: "Evidence images must be 8 MB or smaller.",
  tooLargeCode: "EVIDENCE_IMAGE_TOO_LARGE",
  tooMany: "Only one evidence image may be uploaded.",
  failed: "Evidence image upload failed.",
});

const secureCustomerReturnEvidenceUpload = wrapUpload(customerReturnEvidenceUploader.array("images", 5), {
  tooLarge: "Evidence images must be 8 MB or smaller.",
  tooLargeCode: "EVIDENCE_IMAGE_TOO_LARGE",
  tooMany: "You may upload up to 5 evidence images at a time.",
  failed: "Evidence image upload failed.",
});

const secureProfileImageUpload = wrapUpload(profileImageUploader.single("image"), {
  tooLarge: "Profile images must be 10 MB or smaller.",
  tooLargeCode: "PROFILE_IMAGE_TOO_LARGE",
  tooMany: "Only one profile image may be uploaded.",
  failed: "Profile image upload failed.",
});

const securePdfUpload = (fieldName = "contractDoc") => wrapUpload(pdfUploader.single(fieldName), {
  tooLarge: "PDF files must be 10 MB or smaller.",
  tooLargeCode: "PDF_TOO_LARGE",
  tooMany: "Only one PDF file may be uploaded.",
  failed: "PDF upload failed.",
});

const secureCampaignMediaUpload = wrapUpload(campaignMediaUploader.single("media"), {
  tooLarge: "Campaign media must be 50 MB or smaller.",
  tooLargeCode: "CAMPAIGN_MEDIA_TOO_LARGE",
  tooMany: "Only one campaign media file may be uploaded.",
  failed: "Campaign media upload failed.",
});

export {
  secureProductUpload,
  secureSingleImageUpload,
  secureImageFieldsUpload,
  secureEvidenceUpload,
  secureCustomerReturnEvidenceUpload,
  secureProfileImageUpload,
  securePdfUpload,
  secureCampaignMediaUpload,
  verifyMagicBytes,
  sanitizeFilename,
  IMAGE_MIME_TYPES as ALLOWED_MIME_TYPES,
};
export default secureProductUpload;
