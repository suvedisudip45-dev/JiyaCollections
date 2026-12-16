const CLOUDINARY_UPLOAD_URL =
  /^(https?:\/\/res\.cloudinary\.com\/[^/]+\/(?:image|video)\/upload\/)(.*)$/i;

const getTransformableUpload = (url) => {
  if (typeof url !== "string") return null;

  const match = url.match(CLOUDINARY_UPLOAD_URL);
  if (!match || !/^v\d+\//.test(match[2])) return null;

  return { prefix: match[1], versionedPath: match[2] };
};

export const getCloudinaryDeliveryUrl = (
  url,
  { width, quality = "auto" } = {}
) => {
  const upload = getTransformableUpload(url);
  if (!upload) return url;

  const normalizedWidth =
    Number.isInteger(width) && width > 0 ? width : null;
  const normalizedQuality =
    typeof quality === "string" && /^[a-z\d:]+$/i.test(quality)
      ? quality
      : "auto";
  const transforms = ["f_auto", `q_${normalizedQuality}`];

  if (normalizedWidth) {
    transforms.push(`w_${normalizedWidth}`, "c_limit");
  }

  return `${upload.prefix}${transforms.join(",")}/${upload.versionedPath}`;
};

export const getCloudinaryImageSrcSet = (
  url,
  widths,
  { quality = "auto" } = {}
) => {
  if (!Array.isArray(widths)) return "";

  const candidates = [...new Set(widths)]
    .filter((width) => Number.isInteger(width) && width > 0)
    .map((width) => ({
      width,
      url: getCloudinaryDeliveryUrl(url, { width, quality }),
    }));

  if (!candidates.length || candidates.some((candidate) => candidate.url === url)) {
    return "";
  }

  return candidates
    .map(({ width, url: candidateUrl }) => `${candidateUrl} ${width}w`)
    .join(", ");
};
