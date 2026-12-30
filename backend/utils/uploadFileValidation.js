import path from "node:path";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";

export const IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/avif",
]);
export const CUSTOMER_EVIDENCE_IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png"]);
export const PDF_MIME_TYPES = new Set(["application/pdf"]);
export const CAMPAIGN_MEDIA_MIME_TYPES = new Set([
  ...IMAGE_MIME_TYPES,
  "video/mp4",
  "video/webm",
]);
export const ALL_SUPPORTED_UPLOAD_MIME_TYPES = new Set([
  ...CAMPAIGN_MEDIA_MIME_TYPES,
  ...PDF_MIME_TYPES,
]);

const MIME_EXTENSIONS = {
  "image/jpeg": [".jpg", ".jpeg", ".jfif"],
  "image/png": [".png"],
  "image/webp": [".webp"],
  "image/avif": [".avif"],
  "application/pdf": [".pdf"],
  "video/mp4": [".mp4"],
  "video/webm": [".webm"],
};

const IMAGE_FORMATS = {
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/webp": "webp",
  "image/avif": "heif",
};
const MAX_IMAGE_PIXELS = 40_000_000;

export const validateUploadMetadata = (file, allowedMimeTypes) => {
  if (!allowedMimeTypes.has(file.mimetype)) {
    return `File type '${file.mimetype}' is not allowed.`;
  }

  const originalName = String(file.originalname || "");
  if (!originalName || /[\\/\0\r\n]/.test(originalName)) {
    return "A valid filename with one approved extension is required.";
  }

  const extension = path.extname(originalName).toLowerCase();
  const baseName = extension ? originalName.slice(0, -extension.length) : "";
  if (!baseName || baseName.includes(".")) {
    return "Files with multiple extensions are not allowed.";
  }

  if (!MIME_EXTENSIONS[file.mimetype]?.includes(extension)) {
    return "The filename extension does not match the approved file type.";
  }

  return "";
};

const hasJpegContainer = (buffer) =>
  buffer.length >= 4 &&
  buffer[0] === 0xff &&
  buffer[1] === 0xd8 &&
  buffer[2] === 0xff &&
  buffer[buffer.length - 2] === 0xff &&
  buffer[buffer.length - 1] === 0xd9;

const hasPngContainer = (buffer) => {
  const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const pngEnd = [0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
  return buffer.length >= 20
    && pngSignature.every((byte, index) => buffer[index] === byte)
    && pngEnd.every((byte, index) => buffer[buffer.length - pngEnd.length + index] === byte);
};

const hasWebpContainer = (buffer) =>
  buffer.length >= 16 &&
  buffer.toString("ascii", 0, 4) === "RIFF" &&
  buffer.toString("ascii", 8, 12) === "WEBP" &&
  buffer.readUInt32LE(4) === buffer.length - 8;

const readIsoBmffBoxes = (buffer, start, end) => {
  const boxes = [];
  let offset = start;

  while (offset < end) {
    if (offset + 8 > end) return null;
    let size = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    let headerSize = 8;

    if (size === 1) {
      if (offset + 16 > end) return null;
      const extendedSize = buffer.readBigUInt64BE(offset + 8);
      if (extendedSize > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      size = Number(extendedSize);
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }

    if (size < headerSize || offset + size > end) return null;
    boxes.push({ type, start: offset, size, headerSize, payloadStart: offset + headerSize });
    offset += size;
  }

  return offset === end ? boxes : null;
};

const hasMp4VideoContainer = (buffer) => {
  const boxes = readIsoBmffBoxes(buffer, 0, buffer.length);
  if (!boxes || boxes[0]?.type !== "ftyp") return false;

  const fileTypeBox = boxes[0];
  if (fileTypeBox.size < fileTypeBox.headerSize + 8) return false;
  const compatibleBrandBytes = fileTypeBox.size - fileTypeBox.headerSize - 8;
  if (compatibleBrandBytes % 4 !== 0) return false;

  const movieBox = boxes.find((box) => box.type === "moov");
  const mediaDataBox = boxes.find((box) => box.type === "mdat" && box.size > box.headerSize);
  if (!movieBox || !mediaDataBox) return false;

  const movieChildren = readIsoBmffBoxes(
    buffer,
    movieBox.payloadStart,
    movieBox.start + movieBox.size,
  );
  if (!movieChildren) return false;

  return movieChildren.some((trackBox) => {
    if (trackBox.type !== "trak") return false;
    const trackChildren = readIsoBmffBoxes(
      buffer,
      trackBox.payloadStart,
      trackBox.start + trackBox.size,
    );
    const mediaBox = trackChildren?.find((box) => box.type === "mdia");
    if (!mediaBox) return false;

    const mediaChildren = readIsoBmffBoxes(
      buffer,
      mediaBox.payloadStart,
      mediaBox.start + mediaBox.size,
    );
    const handlerBox = mediaChildren?.find((box) => box.type === "hdlr");
    return Boolean(
      handlerBox &&
      handlerBox.payloadStart + 12 <= handlerBox.start + handlerBox.size &&
      buffer.toString("ascii", handlerBox.payloadStart + 8, handlerBox.payloadStart + 12) === "vide"
    );
  });
};

const hasAvifContainer = (buffer) => {
  const boxes = readIsoBmffBoxes(buffer, 0, buffer.length);
  const fileTypeBox = boxes?.[0];
  if (
    fileTypeBox?.type !== "ftyp" ||
    fileTypeBox.size < fileTypeBox.headerSize + 8
  ) return false;

  const compatibleBrandBytes = fileTypeBox.size - fileTypeBox.headerSize - 8;
  if (compatibleBrandBytes < 0 || compatibleBrandBytes % 4 !== 0) return false;

  const majorBrand = buffer.toString(
    "ascii",
    fileTypeBox.payloadStart,
    fileTypeBox.payloadStart + 4
  );
  const brands = [majorBrand];
  for (
    let offset = fileTypeBox.payloadStart + 8;
    offset < fileTypeBox.start + fileTypeBox.size;
    offset += 4
  ) {
    brands.push(buffer.toString("ascii", offset, offset + 4));
  }

  return brands.some((brand) => brand === "avif" || brand === "avis");
};

const readEbmlVint = (buffer, offset, removeMarker, maxLength) => {
  if (offset >= buffer.length || buffer[offset] === 0) return null;
  let marker = 0x80;
  let length = 1;
  while ((buffer[offset] & marker) === 0) {
    marker >>= 1;
    length += 1;
  }
  if (length > maxLength || offset + length > buffer.length) return null;

  let value = BigInt(removeMarker ? buffer[offset] & (marker - 1) : buffer[offset]);
  for (let index = 1; index < length; index += 1) {
    value = (value << 8n) | BigInt(buffer[offset + index]);
  }
  const unknown = removeMarker && value === (1n << BigInt(7 * length)) - 1n;
  return { length, value, unknown };
};

const readEbmlElement = (buffer, offset, parentEnd) => {
  const id = readEbmlVint(buffer, offset, false, 4);
  if (!id) return null;
  const size = readEbmlVint(buffer, offset + id.length, true, 8);
  if (!size) return null;
  const payloadStart = offset + id.length + size.length;
  if (payloadStart > parentEnd) return null;
  if (size.unknown) {
    return { id: Number(id.value), payloadStart, end: parentEnd, unknownSize: true };
  }
  if (size.value > BigInt(parentEnd - payloadStart)) return null;
  return {
    id: Number(id.value),
    payloadStart,
    end: payloadStart + Number(size.value),
    unknownSize: false,
  };
};

const readEbmlChildren = (buffer, start, end, allowUnknownLast = false) => {
  const elements = [];
  let offset = start;
  while (offset < end) {
    const element = readEbmlElement(buffer, offset, end);
    if (
      !element ||
      (element.unknownSize && (!allowUnknownLast || element.id !== 0x1f43b675))
    ) return null;
    elements.push(element);
    if (element.unknownSize) return elements;
    offset = element.end;
  }
  return offset === end ? elements : null;
};

const hasWebmVideoContainer = (buffer) => {
  const header = readEbmlElement(buffer, 0, buffer.length);
  if (!header || header.id !== 0x1a45dfa3 || header.unknownSize) return false;

  const segment = readEbmlElement(buffer, header.end, buffer.length);
  if (!segment || segment.id !== 0x18538067) return false;
  if (!segment.unknownSize && segment.end !== buffer.length) return false;

  const segmentChildren = readEbmlChildren(buffer, segment.payloadStart, segment.end, true);
  if (!segmentChildren) return false;

  const tracks = segmentChildren.find((element) => element.id === 0x1654ae6b);
  const cluster = segmentChildren.find((element) => element.id === 0x1f43b675);
  if (!tracks || !cluster || cluster.end <= cluster.payloadStart) return false;

  const trackEntries = readEbmlChildren(buffer, tracks.payloadStart, tracks.end);
  if (!trackEntries) return false;

  return trackEntries.some((trackEntry) => {
    if (trackEntry.id !== 0xae) return false;
    const trackFields = readEbmlChildren(buffer, trackEntry.payloadStart, trackEntry.end);
    const trackType = trackFields?.find((field) => field.id === 0x83);
    return Boolean(
      trackType &&
      trackType.end === trackType.payloadStart + 1 &&
      buffer[trackType.payloadStart] === 1
    );
  });
};

const validateImage = async (file, buffer) => {
  const containerIsValid = {
    "image/jpeg": hasJpegContainer,
    "image/png": hasPngContainer,
    "image/webp": hasWebpContainer,
    "image/avif": hasAvifContainer,
  }[file.mimetype](buffer);
  if (!containerIsValid) {
    return "Image container is malformed, truncated, or contains trailing data.";
  }

  const options = { failOn: "warning", limitInputPixels: MAX_IMAGE_PIXELS };
  const image = sharp(buffer, options);
  const metadata = await image.metadata();
  const formatMatches =
    metadata.format === IMAGE_FORMATS[file.mimetype] &&
    (file.mimetype !== "image/avif" || metadata.compression === "av1");
  if (
    !formatMatches ||
    !metadata.width ||
    !metadata.height ||
    metadata.width * metadata.height > MAX_IMAGE_PIXELS
  ) {
    return "Image content is invalid or exceeds the supported dimensions.";
  }

  await sharp(buffer, options).stats();
  return "";
};

const validatePdf = async (buffer) => {
  if (
    buffer.length < 16 ||
    buffer.toString("ascii", 0, 5) !== "%PDF-" ||
    !/%%EOF\s*$/.test(buffer.toString("latin1", Math.max(0, buffer.length - 1024)))
  ) {
    return "PDF is malformed, truncated, or has an invalid signature.";
  }

  const document = await PDFDocument.load(buffer, {
    ignoreEncryption: false,
    throwOnInvalidObject: true,
    updateMetadata: false,
  });
  if (document.getPageCount() < 1) return "PDF must contain at least one valid page.";
  return "";
};

export const validateUploadBuffer = async (file, buffer) => {
  try {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      return "Uploaded file is empty or unreadable.";
    }

    if (IMAGE_MIME_TYPES.has(file.mimetype)) {
      return await validateImage(file, buffer);
    }
    if (file.mimetype === "application/pdf") {
      return await validatePdf(buffer);
    }
    if (file.mimetype === "video/mp4") {
      return hasMp4VideoContainer(buffer) ? "" : "MP4 video container is malformed or incomplete.";
    }
    if (file.mimetype === "video/webm") {
      return hasWebmVideoContainer(buffer) ? "" : "WebM video container is malformed or incomplete.";
    }

    return `File type '${file.mimetype}' is not supported.`;
  } catch {
    return "File content is corrupted or cannot be decoded.";
  }
};
