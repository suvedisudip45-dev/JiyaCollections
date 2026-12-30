import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  deletePrivateEvidenceImage,
  getPrivateEvidenceDownloadUrl,
  uploadPrivateEvidenceImage,
} from "./evidenceImageUpload.js";
import { CUSTOMER_EVIDENCE_IMAGE_MIME_TYPES } from "./uploadFileValidation.js";

const MAX_EVIDENCE_FILES = 5;
const ALLOWED_FORMATS = new Set(["jpg", "jpeg", "png"]);
const FORMAT_BY_MIME = {
  "image/jpeg": "jpg",
  "image/png": "png",
};

const evidenceError = (message, code = "INVALID_EVIDENCE_IMAGES", statusCode = 400) =>
  Object.assign(new Error(message), { code, statusCode });

const sha256File = async (filePath) => {
  const contents = await fs.readFile(filePath);
  return createHash("sha256").update(contents).digest("hex");
};

export const uploadCustomerReturnExchangeEvidence = async (files, folder) => {
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_EVIDENCE_FILES) {
    throw evidenceError("Upload between 1 and 5 product images.", "EVIDENCE_IMAGE_REQUIRED");
  }

  const uploaded = [];
  try {
    for (const file of files) {
      const format = FORMAT_BY_MIME[file.mimetype];
      const extension = path.extname(String(file.originalname || "")).slice(1).toLowerCase();
      if (!CUSTOMER_EVIDENCE_IMAGE_MIME_TYPES.has(file.mimetype) || !format ||
        !ALLOWED_FORMATS.has(extension) || (extension === "jpeg" ? "jpg" : extension) !== format) {
        throw evidenceError("Only JPG, JPEG, and PNG product images are accepted.", "INVALID_EVIDENCE_IMAGE_TYPE");
      }

      const sha256 = await sha256File(file.path);
      const uploadedImage = await uploadPrivateEvidenceImage(file, folder);
      if (!uploadedImage?.public_id) {
        throw evidenceError("The evidence image upload did not return a secure asset reference.", "EVIDENCE_UPLOAD_FAILED", 502);
      }
      uploaded.push({
        publicId: uploadedImage.public_id,
        format,
        sha256,
      });
    }
    return uploaded;
  } catch (error) {
    await Promise.all(uploaded.map((image) => deletePrivateEvidenceImage(image.publicId)));
    throw error;
  } finally {
    await Promise.all(files.map(async (file) => {
      try {
        await fs.unlink(file.path);
      } catch (error) {
        if (error.code !== "ENOENT") console.error("Could not remove temporary customer evidence upload:", error);
      }
    }));
  }
};

export const deleteCustomerReturnExchangeEvidence = async (evidence) => {
  if (!Array.isArray(evidence)) return;
  await Promise.all(evidence.map((image) => deletePrivateEvidenceImage(image.publicId)));
};

export const validateCustomerReturnExchangeEvidence = (evidence) => {
  if (!Array.isArray(evidence) || evidence.length < 1 || evidence.length > MAX_EVIDENCE_FILES ||
    evidence.some((image) => (
      typeof image?.publicId !== "string" ||
      !image.publicId ||
      !ALLOWED_FORMATS.has(String(image.format || "").toLowerCase()) ||
      !/^[a-f0-9]{64}$/.test(String(image.sha256 || ""))
    ))) {
    throw evidenceError("Upload between 1 and 5 valid JPG, JPEG, or PNG product images.", "EVIDENCE_IMAGE_REQUIRED");
  }
  return evidence;
};

const mapEvidenceRecords = (records, mapRecord) => {
  if (Array.isArray(records)) return records.map(mapRecord);
  return records && typeof records === "object" ? mapRecord(records) : records;
};

const mapEvidenceEvents = (record, mapMetadata) => ({
  ...record,
  events: record.events?.map((event) => ({
    ...event,
    metadata: mapMetadata(event.metadata, event),
  })),
});

export const exposeCustomerReturnExchangeEvidence = (records) => mapEvidenceRecords(records, (record) =>
  mapEvidenceEvents(record, (metadata, event) => {
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return metadata;
    const evidence = metadata.evidence;
    const safeMetadata = Object.fromEntries(
      Object.entries(metadata).filter(([key]) => key !== "evidence" && key !== "evidenceFingerprints"),
    );
    if (!Array.isArray(evidence)) return safeMetadata;
    return {
      ...safeMetadata,
      evidence: evidence.map((image) => {
        if (!image.publicId || !ALLOWED_FORMATS.has(String(image.format || "").toLowerCase())) {
          throw evidenceError("Stored return evidence metadata is invalid.", "INVALID_STORED_EVIDENCE", 500);
        }
        const url = getPrivateEvidenceDownloadUrl(image.publicId, "photo", image.format);
        if (!url) throw evidenceError("A secure return evidence URL could not be generated.", "EVIDENCE_URL_UNAVAILABLE", 500);
        return { url, uploadedAt: image.uploadedAt || event.occurredAt };
      }),
    };
  }),
);

export const redactCustomerReturnExchangeEvidence = (records) => mapEvidenceRecords(records, (record) =>
  mapEvidenceEvents(record, (metadata) => {
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return metadata;
    return Object.fromEntries(
      Object.entries(metadata).filter(([key]) => key !== "evidence" && key !== "evidenceFingerprints"),
    );
  }),
);

export const getEvidenceFingerprint = (evidence) =>
  (Array.isArray(evidence) ? evidence : []).map((image) => String(image.sha256 || "")).sort();
