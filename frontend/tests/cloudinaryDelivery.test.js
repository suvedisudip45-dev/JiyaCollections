import test from "node:test";
import assert from "node:assert/strict";
import {
  getCloudinaryDeliveryUrl,
  getCloudinaryImageSrcSet,
} from "../src/utils/cloudinaryDelivery.js";

test("Cloudinary image URLs receive automatic format, quality, and bounded width", () => {
  assert.equal(
    getCloudinaryDeliveryUrl(
      "https://res.cloudinary.com/demo/image/upload/v1234/products/tee.jpg",
      { width: 640 }
    ),
    "https://res.cloudinary.com/demo/image/upload/f_auto,q_auto,w_640,c_limit/v1234/products/tee.jpg"
  );
});

test("Cloudinary video URLs can use a lower-quality delivery profile", () => {
  assert.equal(
    getCloudinaryDeliveryUrl(
      "https://res.cloudinary.com/demo/video/upload/v1234/ads/campaign.mp4",
      { width: 1280, quality: "auto:eco" }
    ),
    "https://res.cloudinary.com/demo/video/upload/f_auto,q_auto:eco,w_1280,c_limit/v1234/ads/campaign.mp4"
  );
});

test("non-Cloudinary and already-transformed URLs remain unchanged", () => {
  const externalUrl = "https://example.com/image.jpg";
  const transformedUrl =
    "https://res.cloudinary.com/demo/image/upload/c_fill,w_800/v1234/products/tee.jpg";

  assert.equal(getCloudinaryDeliveryUrl(externalUrl, { width: 640 }), externalUrl);
  assert.equal(
    getCloudinaryDeliveryUrl(transformedUrl, { width: 640 }),
    transformedUrl
  );
});

test("responsive source sets deduplicate widths and ignore invalid widths", () => {
  assert.equal(
    getCloudinaryImageSrcSet(
      "https://res.cloudinary.com/demo/image/upload/v1234/products/tee.jpg",
      [320, 640, 320, 0]
    ),
    [
      "https://res.cloudinary.com/demo/image/upload/f_auto,q_auto,w_320,c_limit/v1234/products/tee.jpg 320w",
      "https://res.cloudinary.com/demo/image/upload/f_auto,q_auto,w_640,c_limit/v1234/products/tee.jpg 640w",
    ].join(", ")
  );
});
