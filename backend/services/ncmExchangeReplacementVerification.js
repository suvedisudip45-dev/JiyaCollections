const normalize = (value) => String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
const lineKey = ({ productId, name, size, color }) => [
  normalize(name) || normalize(productId),
  normalize(size),
  normalize(color),
].join("|");
const parseArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const collectNcmLines = (value, depth = 0) => {
  if (!value || typeof value !== "object" || depth > 4) return null;
  const keys = ["items", "products", "order_items", "orderItems", "line_items", "lineItems", "details", "results"];
  for (const key of keys) {
    if (Array.isArray(value[key])) return value[key];
  }
  for (const key of ["data", "order", "result", "payload"]) {
    const lines = collectNcmLines(value[key], depth + 1);
    if (lines) return lines;
  }
  return null;
};

const readNcmLine = (line) => {
  const product = line?.product && typeof line.product === "object" ? line.product : {};
  const variant = line?.variant && typeof line.variant === "object" ? line.variant : {};
  const attributes = line?.attributes && typeof line.attributes === "object" ? line.attributes : {};
  const productId = line?.product_id ?? line?.productId ?? line?.sku ?? product.id ?? product.pk ?? "";
  const name = line?.product_name ?? line?.productName ?? line?.item_name ?? line?.name ?? product.name ?? "";
  const size = line?.size ?? line?.size_name ?? line?.variant_size ?? variant.size ?? attributes.size;
  const color = line?.color ?? line?.color_name ?? line?.variant_color ?? variant.color ?? attributes.color;
  const quantity = line?.quantity ?? line?.qty ?? line?.count ?? line?.total_quantity;
  return {
    productId: String(productId || ""),
    name: String(name || ""),
    size: size == null ? "" : String(size),
    color: color == null ? "" : String(color),
    quantity: quantity == null || quantity === "" ? null : Number(quantity),
  };
};

export const compareNcmReplacementItems = (expectedItems, ncmOrderDetails) => {
  const ncmLines = collectNcmLines(ncmOrderDetails);
  if (!ncmLines?.length) return { result: "UNVERIFIABLE", actualItems: [] };

  const expected = new Map();
  const expectedLines = parseArray(expectedItems);
  for (const item of expectedLines) {
    const key = lineKey(item);
    expected.set(key, (expected.get(key) || 0) + Number(item.quantity || 0));
  }
  const actualItems = ncmLines.map(readNcmLine);
  let unverifiable = false;
  const actual = new Map();
  for (const item of actualItems) {
    if (!item.name && !item.productId || item.quantity === null || !Number.isFinite(item.quantity)) {
      unverifiable = true;
      continue;
    }
    const candidates = expectedLines.filter((candidate) =>
      (normalize(candidate.productId) && normalize(candidate.productId) === normalize(item.productId)) ||
      (normalize(candidate.name) && normalize(candidate.name) === normalize(item.name))
    );
    const exactVariantCandidates = candidates.filter((candidate) =>
      normalize(candidate.size) === normalize(item.size) &&
      normalize(candidate.color) === normalize(item.color)
    );
    const expectedLine = exactVariantCandidates[0] || candidates[0];
    if (!expectedLine) {
      actual.set(lineKey(item), (actual.get(lineKey(item)) || 0) + item.quantity);
      continue;
    }
    if (
      expectedLine &&
      ((normalize(expectedLine.size) && !normalize(item.size)) ||
        (normalize(expectedLine.color) && !normalize(item.color)))
    ) {
      unverifiable = true;
    }
    if (exactVariantCandidates.length > 1) unverifiable = true;
    const key = lineKey({ ...item, name: expectedLine.name, productId: expectedLine.productId });
    actual.set(key, (actual.get(key) || 0) + item.quantity);
  }

  if (unverifiable) return { result: "UNVERIFIABLE", actualItems };
  if (expected.size !== actual.size || [...expected].some(([key, quantity]) => actual.get(key) !== quantity)) {
    return { result: "MISMATCH", actualItems };
  }
  return { result: "MATCH", actualItems };
};

const aggregateItems = (items) => {
  const aggregate = new Map();
  for (const item of parseArray(items)) {
    const productId = String(item.productId || item._id || item.id || "");
    const key = [productId, normalize(item.size), normalize(item.color)].join("|");
    aggregate.set(key, (aggregate.get(key) || 0) + Number(item.quantity || 0));
  }
  return aggregate;
};

export const canAutomaticallyCreateNcmExchange = ({ orderItems, requestedItems, replacementItems }) => {
  const purchased = aggregateItems(orderItems);
  const requested = aggregateItems(requestedItems);
  const replacement = aggregateItems(replacementItems);
  const sameQuantities = (left, right) => left.size === right.size &&
    [...left].every(([key, quantity]) => right.get(key) === quantity);
  return sameQuantities(purchased, requested) && sameQuantities(purchased, replacement);
};
