const COLLECTION_TYPES = new Set(["CURATED", "COLLABORATION", "HANDMADE"]);

const parseDate = (value, fieldName) => {
  if (value === undefined || value === null || value === "") return { value: null };
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { error: `${fieldName} must be a valid date.` };
  return { value: date };
};

const parseBoolean = (value, fallback) => {
  if (value === undefined) return fallback;
  if (value === true || value === "true" || value === 1 || value === "1") return true;
  if (value === false || value === "false" || value === 0 || value === "0") return false;
  return null;
};

const normalizeSlug = (value) => String(value || "")
  .normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLowerCase()
  .trim()
  .replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "");

const normalizeImageUrl = (value, fieldName) => {
  const trimmed = String(value || "").trim();
  if (!trimmed) return { value: null };
  if (trimmed.length > 2048) return { error: `${fieldName} must be 2048 characters or fewer.` };
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return { error: `${fieldName} must be an HTTP or HTTPS URL.` };
    }
    return { value: trimmed };
  } catch {
    return { error: `${fieldName} must be a valid URL.` };
  }
};

export const parseStorefrontCollectionPayload = (body = {}, existing = null, now = new Date()) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Collection data must be an object." };
  }
  const name = String(body.name ?? existing?.name ?? "").trim();
  if (!name) return { error: "Collection name is required." };
  if (name.length > 191) return { error: "Collection name must be 191 characters or fewer." };

  const type = String(body.type ?? existing?.type ?? "CURATED").trim().toUpperCase();
  if (!COLLECTION_TYPES.has(type)) {
    return { error: "Collection type must be CURATED, COLLABORATION, or HANDMADE." };
  }

  const slugSource = body.slug ?? existing?.slug ?? name;
  const slug = normalizeSlug(slugSource);
  if (!slug) return { error: "Collection slug must contain letters or numbers." };
  if (slug.length > 191) return { error: "Collection slug must be 191 characters or fewer." };

  const isPublished = parseBoolean(body.isPublished, existing?.isPublished ?? false);
  const isFeatured = parseBoolean(body.isFeatured, existing?.isFeatured ?? false);
  if (isPublished === null || isFeatured === null) {
    return { error: "Publication and featured values must be true or false." };
  }

  const sortOrder = body.sortOrder === undefined
    ? (existing?.sortOrder ?? 0)
    : Number(body.sortOrder);
  if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 2147483647) {
    return { error: "Sort order must be a non-negative whole number." };
  }

  const startsAtResult = body.startsAt === undefined
    ? { value: existing?.startsAt ?? null }
    : parseDate(body.startsAt, "Start date");
  const endsAtResult = body.endsAt === undefined
    ? { value: existing?.endsAt ?? null }
    : parseDate(body.endsAt, "End date");
  const rightsApprovedAtResult = body.rightsApprovedAt === undefined
    ? { value: existing?.rightsApprovedAt ?? null }
    : parseDate(body.rightsApprovedAt, "Rights approval date");
  const rightsValidUntilResult = body.rightsValidUntil === undefined
    ? { value: existing?.rightsValidUntil ?? null }
    : parseDate(body.rightsValidUntil, "Rights validity date");

  const dateError = [
    startsAtResult,
    endsAtResult,
    rightsApprovedAtResult,
    rightsValidUntilResult,
  ].find((result) => result.error);
  if (dateError) return { error: dateError.error };

  const startsAt = startsAtResult.value;
  const endsAt = endsAtResult.value;
  const rightsApprovedAt = rightsApprovedAtResult.value;
  const rightsValidUntil = rightsValidUntilResult.value;
  if (startsAt && endsAt && endsAt <= startsAt) {
    return { error: "End date must be later than the start date." };
  }

  const cardImageResult = body.cardImage === undefined
    ? { value: existing?.cardImage ?? null }
    : normalizeImageUrl(body.cardImage, "Card image");
  const bannerImageResult = body.bannerImage === undefined
    ? { value: existing?.bannerImage ?? null }
    : normalizeImageUrl(body.bannerImage, "Banner image");
  if (cardImageResult.error || bannerImageResult.error) {
    return { error: cardImageResult.error || bannerImageResult.error };
  }

  const rightsHolderName = String(body.rightsHolderName ?? existing?.rightsHolderName ?? "").trim();
  const rightsReference = String(body.rightsReference ?? existing?.rightsReference ?? "").trim();
  if (rightsHolderName.length > 191 || rightsReference.length > 191) {
    return { error: "Rights holder and reference must be 191 characters or fewer." };
  }
  if (
    type === "COLLABORATION" &&
    isPublished &&
    (!rightsHolderName || !rightsReference || !rightsApprovedAt || !rightsValidUntil)
  ) {
    return { error: "Published collaboration collections require a rights holder, reference, approval date, and validity date." };
  }
  if (type === "COLLABORATION" && isPublished) {
    if (rightsApprovedAt > now || rightsValidUntil <= now) {
      return { error: "Published collaboration rights must be approved and currently valid." };
    }
    if (startsAt && startsAt > rightsValidUntil) {
      return { error: "Collaboration rights must be valid when the collection starts." };
    }
    if (endsAt && endsAt > rightsValidUntil) {
      return { error: "Collaboration rights must remain valid through the collection end date." };
    }
  }

  const descriptionValue = body.description === undefined ? existing?.description : body.description;
  const description = String(descriptionValue || "").trim();
  if (description.length > 5000) return { error: "Description must be 5000 characters or fewer." };

  return {
    data: {
      name,
      slug,
      type,
      description: description || null,
      cardImage: cardImageResult.value,
      bannerImage: bannerImageResult.value,
      isFeatured,
      isPublished,
      sortOrder,
      startsAt,
      endsAt,
      rightsHolderName: rightsHolderName || null,
      rightsReference: rightsReference || null,
      rightsApprovedAt,
      rightsValidUntil,
    },
  };
};

export const buildActiveStorefrontCollectionWhere = (now = new Date()) => ({
  isPublished: true,
  AND: [
    { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
    { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
    {
      OR: [
        { type: { not: "COLLABORATION" } },
        {
          AND: [
            { rightsHolderName: { not: null } },
            { rightsReference: { not: null } },
            { rightsApprovedAt: { lte: now } },
            { rightsValidUntil: { gte: now } },
          ],
        },
      ],
    },
  ],
});

export const parseProductCollectionIds = (value) => {
  if (value === undefined) return { value: undefined };
  let ids = value;
  if (typeof ids === "string") {
    try {
      ids = JSON.parse(ids);
    } catch {
      return { error: "Collection assignments must be a valid list." };
    }
  }
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id.trim())) {
    return { error: "Collection assignments must be a list of collection IDs." };
  }
  const normalizedIds = [...new Set(ids.map((id) => id.trim()))];
  if (normalizedIds.length > 30) return { error: "A product can belong to at most 30 collections." };
  return { value: normalizedIds };
};
