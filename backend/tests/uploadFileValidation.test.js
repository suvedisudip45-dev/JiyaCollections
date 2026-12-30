import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import {
  ALL_SUPPORTED_UPLOAD_MIME_TYPES,
  CAMPAIGN_MEDIA_MIME_TYPES,
  CUSTOMER_EVIDENCE_IMAGE_MIME_TYPES,
  IMAGE_MIME_TYPES,
  PDF_MIME_TYPES,
  validateUploadBuffer,
  validateUploadMetadata,
} from "../utils/uploadFileValidation.js";

const makeImage = (format) => sharp({
  create: {
    width: 2,
    height: 2,
    channels: 3,
    background: { r: 30, g: 90, b: 140 },
  },
})[format]().toBuffer();

const makeBox = (type, payload) => {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length + header.length, 0);
  header.write(type, 4, 4, "ascii");
  return Buffer.concat([header, payload]);
};

const makeValidMp4Container = () => {
  const handler = makeBox("hdlr", Buffer.concat([Buffer.alloc(8), Buffer.from("vide")]));
  const media = makeBox("mdia", handler);
  const track = makeBox("trak", media);
  const movie = makeBox("moov", track);
  const fileType = makeBox("ftyp", Buffer.concat([
    Buffer.from("isom"),
    Buffer.alloc(4),
    Buffer.from("isom"),
  ]));
  const mediaData = makeBox("mdat", Buffer.from([1, 2, 3]));
  return Buffer.concat([fileType, movie, mediaData]);
};

const makeEbmlElement = (id, payload) => {
  const size = Buffer.from([0x80 | payload.length]);
  return Buffer.concat([Buffer.from(id, "hex"), size, payload]);
};

const makeValidWebmContainer = () => {
  const header = makeEbmlElement("1a45dfa3", makeEbmlElement("4286", Buffer.from([1])));
  const videoTrack = makeEbmlElement(
    "ae",
    makeEbmlElement("83", Buffer.from([1])),
  );
  const tracks = makeEbmlElement("1654ae6b", videoTrack);
  const cluster = makeEbmlElement("1f43b675", makeEbmlElement("e7", Buffer.from([0])));
  const segmentId = Buffer.from("18538067", "hex");
  const unknownSegmentSize = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  return Buffer.concat([header, segmentId, unknownSegmentSize, tracks, cluster]);
};

test("enforces exact MIME types, matching extensions, and a single extension", () => {
  assert.equal(validateUploadMetadata(
    { originalname: "shirt.JPEG", mimetype: "image/jpeg" },
    IMAGE_MIME_TYPES,
  ), "");
  assert.match(validateUploadMetadata(
    { originalname: "shirt.html.jpg", mimetype: "image/jpeg" },
    IMAGE_MIME_TYPES,
  ), /multiple extensions/i);
  assert.match(validateUploadMetadata(
    { originalname: "contract.jpg", mimetype: "application/pdf" },
    PDF_MIME_TYPES,
  ), /extension does not match/i);
  assert.match(validateUploadMetadata(
    { originalname: "image.svg", mimetype: "image/svg+xml" },
    ALL_SUPPORTED_UPLOAD_MIME_TYPES,
  ), /not allowed/i);
  assert.equal(validateUploadMetadata(
    { originalname: "proof.png", mimetype: "image/png" },
    CUSTOMER_EVIDENCE_IMAGE_MIME_TYPES,
  ), "");
  assert.match(validateUploadMetadata(
    { originalname: "proof.webp", mimetype: "image/webp" },
    CUSTOMER_EVIDENCE_IMAGE_MIME_TYPES,
  ), /not allowed/i);
  assert.match(validateUploadMetadata(
    { originalname: "proof.png", mimetype: "image/jpeg" },
    CUSTOMER_EVIDENCE_IMAGE_MIME_TYPES,
  ), /extension does not match/i);
});

test("decodes supported image formats and rejects truncated or corrupt image content", async () => {
  const fixtures = [
    { format: "jpeg", extension: "jpg", mime: "image/jpeg" },
    { format: "jpeg", extension: "jfif", mime: "image/jpeg" },
    { format: "png", extension: "png", mime: "image/png" },
    { format: "webp", extension: "webp", mime: "image/webp" },
    { format: "avif", extension: "avif", mime: "image/avif" },
  ];

  for (const fixture of fixtures) {
    const buffer = await makeImage(fixture.format);
    const file = { originalname: `image.${fixture.extension}`, mimetype: fixture.mime };
    assert.equal(validateUploadMetadata(file, IMAGE_MIME_TYPES), "");
    assert.equal(await validateUploadBuffer(file, buffer), "");
  }

  assert.notEqual(await validateUploadBuffer(
    { originalname: "renamed.avif", mimetype: "image/avif" },
    await makeImage("jpeg"),
  ), "");
  const corruptJpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0xff, 0xd9]);
  assert.notEqual(await validateUploadBuffer(
    { originalname: "broken.jpg", mimetype: "image/jpeg" },
    corruptJpeg,
  ), "");
});

test("parses PDFs and rejects non-PDF or malformed PDF files", async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const validPdf = Buffer.from(await pdf.save());
  assert.equal(await validateUploadBuffer(
    { originalname: "contract.pdf", mimetype: "application/pdf" },
    validPdf,
  ), "");
  assert.notEqual(await validateUploadBuffer(
    { originalname: "broken.pdf", mimetype: "application/pdf" },
    Buffer.from("%PDF-1.7\nnot a document\n%%EOF"),
  ), "");
});

test("accepts only structurally valid MP4 and WebM campaign containers", async () => {
  const mp4 = makeValidMp4Container();
  assert.equal(await validateUploadBuffer(
    { originalname: "campaign.mp4", mimetype: "video/mp4" },
    mp4,
  ), "");
  assert.equal(await validateUploadBuffer(
    { originalname: "campaign.webm", mimetype: "video/webm" },
    makeValidWebmContainer(),
  ), "");
  assert.notEqual(await validateUploadBuffer(
    { originalname: "broken.mp4", mimetype: "video/mp4" },
    Buffer.from("not a video"),
  ), "");
  assert.equal(validateUploadMetadata(
    { originalname: "campaign.mkv", mimetype: "video/x-matroska" },
    CAMPAIGN_MEDIA_MIME_TYPES,
  ).length > 0, true);
});
