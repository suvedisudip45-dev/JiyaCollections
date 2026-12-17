import { v2 as cloudinary } from "cloudinary";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { prisma } from "../config/db.js";
import { getPagination, paginatedResponse } from "../utils/pagination.js";
import { sanitizeText } from "../middleware/sanitize.js";
import { resolveLocationProductPrices } from "../services/locationPricingService.js";
import { recordSystemAudit } from "../services/auditService.js";
import { validateImageMerchandisingRules, assembleProductImages } from "../services/imageMerchandisingRules.js";
import {
  getSizeChartValidationError,
  transliterateToNepali,
  parseStructuredDescription,
} from "../utils/nepaliTransliteration.js";
import {
  getStorefrontProductSelect,
  toStorefrontProduct,
} from "../utils/storefrontProductResponse.js";
import { parseProductVariants } from "../utils/productVariants.js";
import { resolveCategoryImageSelections } from "../utils/categoryImageSelections.js";
import { createStorefrontProductAnnouncement } from "../services/portalNotificationService.js";
import {
  buildActiveStorefrontCollectionWhere,
  parseProductCollectionIds,
} from "../services/storefrontCollectionService.js";
import {
  normalizeProductPoints,
  normalizeProductTier,
} from "../utils/productTierDetails.js";

// Helper: safely convert Prisma JSON field to plain array
const toImageArray = (val) => {
  if (!val) return [];
  if (Array.isArray(val)) return val;
  // Prisma sometimes wraps JSON as a special object
  if (typeof val === "string") {
    try { return JSON.parse(val); } catch { return []; }
  }
  return [];
};

// Helper: normalize category input into a clean string array
const normalizeCategories = (val) => {
  if (!val) return [];
  if (Array.isArray(val)) return val.map((s) => String(s).trim()).filter(Boolean);
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.map((s) => String(s).trim()).filter(Boolean);
      } catch { }
    }
    return trimmed.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return [];
};

const normalizeColorImages = (val) => {
  if (!val) return [];
  let parsed = val;
  if (typeof parsed === "string") {
    try { parsed = JSON.parse(parsed || "[]"); } catch { parsed = []; }
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set();
  return parsed
    .map((entry) => ({
      color: String(entry?.color || "").trim(),
      image: entry?.image || null,
      fileIndex: entry?.fileIndex,
    }))
    .filter((entry) => {
      const key = entry.color.toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
};

// Helper: extract file by fieldname from req.files (array from upload.any() or fields object)
const getFileByFieldname = (files, fieldname) => {
  if (!files) return null;
  if (Array.isArray(files)) {
    return files.find((f) => f.fieldname === fieldname) || null;
  }
  if (files[fieldname]) {
    return Array.isArray(files[fieldname]) ? files[fieldname][0] : files[fieldname];
  }
  return null;
};

const parseReturnExchangeWindowDays = (value) => {
  const rawValue = String(value ?? "7").trim();
  if (!/^(0|[1-9]\d*)$/.test(rawValue)) return { valid: false };
  const days = Number(rawValue);
  return Number.isInteger(days) && days <= 365
    ? { valid: true, days }
    : { valid: false };
};

const createRequestImageUploader = () => {
  const uploadedByHash = new Map();
  return async (file) => {
    const hash = crypto.createHash("sha256").update(await readFile(file.path)).digest("hex");
    if (uploadedByHash.has(hash)) return uploadedByHash.get(hash);
    const result = await cloudinary.uploader.upload(file.path, { resource_type: "image" });
    uploadedByHash.set(hash, result.secure_url);
    return result.secure_url;
  };
};

const sanitizeDescriptionSection = (section) => {
  const cleanText = (value) => sanitizeText(String(value ?? ""), { preserveWhitespace: true });
  if (typeof section === "string") return cleanText(section);
  if (!section || typeof section !== "object" || !Array.isArray(section.blocks)) return "";

  return {
    blocks: section.blocks.map((block) => {
      if (block.type === "paragraph") return { type: "paragraph", text: cleanText(block.text) };
      if (block.type === "list") return { type: "list", items: block.items.map(cleanText) };
      if (block.type === "table") {
        return {
          type: "table",
          headers: block.headers.map(cleanText),
          rows: block.rows.map((row) => row.map(cleanText)),
        };
      }
      return null;
    }).filter(Boolean),
  };
};

const sanitizeSizeChart = (chart) => {
  if (!chart || typeof chart !== "object") return null;
  const cleanText = (value) => sanitizeText(String(value ?? ""), { preserveWhitespace: true });
  const headers = Array.isArray(chart.headers) ? chart.headers.slice(0, 20).map(cleanText) : [];
  const rows = Array.isArray(chart.rows)
    ? chart.rows.slice(0, 100).map((row) =>
      headers.map((_, index) => cleanText(Array.isArray(row) ? row[index] : ""))
    )
    : [];
  return {
    title: cleanText(chart.title || "Garment Sizing Guide"),
    subtitle: cleanText(chart.subtitle || ""),
    headers,
    rows,
    fitTip: cleanText(chart.fitTip || ""),
  };
};

// function for add product
const addProduct = async (req, res) => {
  try {
    const {
      name,
      nepaliName,
      nameNepali,
      description,
      price,
      category,
      subCategory,
      bestseller,
      newInStore,
      showInNavigation,
      isUnisex,
      tier,
      pros,
      cons,
      returnExchangeWindowDays,
      discount,
      costPrice,
      stockQuantity,
      lowStockThreshold,
      lowStockAlert,
      colorImages,
      categoryImages,
      variants,
      published,
      featuredType, // 'variant' | 'gallery'
      featuredIndex, // number index
    } = req.body;

    const tierResult = normalizeProductTier(tier);
    if (!tierResult.valid || !tierResult.tier) {
      return res.status(400).json({
        success: false,
        message: tierResult.message || "Select a product tier: S, A, or B.",
        code: "INVALID_PRODUCT_TIER",
      });
    }
    const prosResult = normalizeProductPoints(pros, "Pros");
    const consResult = normalizeProductPoints(cons, "Cons");
    if (!prosResult.valid || !consResult.valid) {
      return res.status(400).json({
        success: false,
        message: !prosResult.valid ? prosResult.message : consResult.message,
        code: "INVALID_PRODUCT_POINTS",
      });
    }
    const returnWindowResult = parseReturnExchangeWindowDays(returnExchangeWindowDays);
    if (!returnWindowResult.valid) {
      return res.status(400).json({
        success: false,
        message: "Return and exchange window must be a whole number from 0 to 365 days.",
        code: "INVALID_RETURN_EXCHANGE_WINDOW",
      });
    }

    const addDescription = parseStructuredDescription(description);
    const addSizeChartError = addDescription.isStructured
      ? getSizeChartValidationError(addDescription.sizeChart)
      : "";
    if (addSizeChartError) {
      return res.status(400).json({
        success: false,
        message: addSizeChartError,
        code: "SIZE_CHART_INVALID",
      });
    }

    const variantsResult = parseProductVariants(variants);
    if (!variantsResult.valid) {
      return res.status(400).json({
        success: false,
        message: variantsResult.message,
        code: variantsResult.code,
      });
    }
    const parsedVariants = variantsResult.variants;
    const categoriesArray = normalizeCategories(category);
    const collectionIdsResult = parseProductCollectionIds(req.body.collectionIds);
    if (collectionIdsResult.error) {
      return res.status(400).json({
        success: false,
        message: collectionIdsResult.error,
        code: "INVALID_COLLECTION_ASSIGNMENTS",
      });
    }
    const collectionIds = collectionIdsResult.value || [];
    if (collectionIds.length > 0) {
      const collectionCount = await prisma.storefrontCollection.count({
        where: { id: { in: collectionIds } },
      });
      if (collectionCount !== collectionIds.length) {
        return res.status(400).json({
          success: false,
          message: "One or more selected collections do not exist.",
          code: "INVALID_COLLECTION_ASSIGNMENTS",
        });
      }
    }
    let parsedColorImages = normalizeColorImages(colorImages);
    const uploadImage = createRequestImageUploader();

    // 1. Upload gallery images (image1, image2, image3, image4, etc.)
    const galleryFiles = [];
    for (let i = 1; i <= 8; i++) {
      const f = getFileByFieldname(req.files, `image${i}`);
      if (f) galleryFiles.push(f);
    }

    const uploadedUrlsByFieldname = {};
    const galleryUrls = await Promise.all(
      galleryFiles.map(async (file) => {
        const url = await uploadImage(file);
        uploadedUrlsByFieldname[file.fieldname] = url;
        return url;
      })
    );

    const resolvedCategoryImages = resolveCategoryImageSelections({
      selections: categoryImages,
      categories: categoriesArray,
      uploadedUrlsByFieldname,
      galleryUrls,
    });
    if (!resolvedCategoryImages.valid) {
      return res.status(400).json({
        success: false,
        message: resolvedCategoryImages.message,
        code: "INVALID_CATEGORY_IMAGES",
      });
    }

    // 2. Upload variety-specific images (variantImage_0, variantImage_1, etc.)
    for (let i = 0; i < parsedVariants.length; i++) {
      const vFile =
        getFileByFieldname(req.files, `variantImage_${i}`) ||
        getFileByFieldname(req.files, `variant_image_${i}`);

      if (vFile) {
        parsedVariants[i].image = await uploadImage(vFile);
      }
    }

    for (const colorImage of parsedColorImages) {
      const fileIndex = Number(colorImage.fileIndex);
      const file = Number.isInteger(fileIndex) ? getFileByFieldname(req.files, `colorImage_${fileIndex}`) : null;
      if (!file) continue;
      colorImage.image = await uploadImage(file);
    }

    // 3. Validate image merchandising rules (gallery cover required, color option cover disallowed)
    const merchandisingCheck = validateImageMerchandisingRules({
      galleryUrls,
      colorImages: parsedColorImages,
      variants: parsedVariants,
      featuredType,
      featuredIndex,
      isUpdate: false,
    });

    if (!merchandisingCheck.valid) {
      return res.json({ success: false, message: merchandisingCheck.message });
    }

    // Assemble ordered images with the verified cover at index 0
    const allImages = assembleProductImages({
      featuredUrl: merchandisingCheck.resolvedFeaturedUrl,
      galleryUrls,
      variants: parsedVariants,
      colorImages: parsedColorImages,
    });

    let qty = stockQuantity !== undefined && stockQuantity !== "" ? parseInt(stockQuantity, 10) : 0;
    if (parsedVariants.length > 0) {
      qty = parsedVariants.reduce((sum, v) => sum + Math.max(0, parseInt(v.quantity || 0, 10)), 0);
    }
    const isNewInStore = newInStore === "true" || newInStore === true;
    const isProductUnisex = isUnisex === "true" || isUnisex === true;

    const cleanName = sanitizeText(name, { stripAllHtml: true }) || "";
    // Auto-transliterate to Nepali Unicode if nepaliName not supplied
    let cleanNepaliName = sanitizeText(nepaliName || nameNepali || "", { stripAllHtml: true }) || "";
    if (!cleanNepaliName && cleanName) {
      cleanNepaliName = transliterateToNepali(cleanName);
    }

    // Process and sanitize description (supports both structured JSON and plain text)
    let cleanDescription = "";
    const parsedDesc = parseStructuredDescription(description);
    if (parsedDesc.isStructured) {
      cleanDescription = JSON.stringify({
        about: sanitizeDescriptionSection(parsedDesc.about),
        fabricCare: sanitizeDescriptionSection(parsedDesc.fabricCare),
        sizeChart: sanitizeSizeChart(parsedDesc.sizeChart),
      });
    } else {
      cleanDescription = sanitizeText(description || "", { preserveWhitespace: true });
    }

    const cleanSubCategory = sanitizeText(subCategory, { stripAllHtml: true }) || "";

    if (!cleanName) {
      return res.json({ success: false, message: "Product name is required" });
    }

    const numPrice = Number(price);
    if (isNaN(numPrice) || numPrice <= 0) {
      return res.json({ success: false, message: "Price must be a valid positive number" });
    }

    const numDiscount = discount !== undefined && discount !== null && discount !== "" ? Number(discount) : 0;
    if (isNaN(numDiscount) || numDiscount < 0 || numDiscount > 100) {
      return res.json({ success: false, message: "Discount percentage must be between 0% and 100%" });
    }

    const numCostPrice = costPrice !== undefined && costPrice !== null && costPrice !== "" ? Number(costPrice) : 0;
    if (isNaN(numCostPrice) || numCostPrice < 0) {
      return res.json({ success: false, message: "Cost price cannot be negative" });
    }

    const numLowStockThreshold = lowStockThreshold !== undefined && lowStockThreshold !== null && lowStockThreshold !== ""
      ? Math.max(0, parseInt(lowStockThreshold, 10))
      : 5;

    const productData = {
      name: cleanName,
      nepaliName: cleanNepaliName,
      description: cleanDescription,
      price: numPrice,
      category: JSON.stringify(categoriesArray),
      subCategory: cleanSubCategory,
      tier: tierResult.tier,
      pros: prosResult.points.map((point) => sanitizeText(point, { stripAllHtml: true })).filter(Boolean),
      cons: consResult.points.map((point) => sanitizeText(point, { stripAllHtml: true })).filter(Boolean),
      returnExchangeWindowDays: returnWindowResult.days,
      sizes: [...new Set(parsedVariants.map((variant) => variant.size))],
      image: allImages,
      categoryImages: resolvedCategoryImages.value || {},
      bestseller: bestseller === "true" || bestseller === true ? true : false,
      newInStore: isNewInStore,
      showInNavigation: showInNavigation === "true" || showInNavigation === true,
      isUnisex: isProductUnisex,
      discount: numDiscount,
      costPrice: numCostPrice,
      stockQuantity: Math.max(0, qty),
      lowStockThreshold: numLowStockThreshold,
      lowStockAlert: lowStockAlert === "true" || lowStockAlert === true,
      colors: [...new Set(parsedVariants.map((variant) => variant.color))],
      colorImages: parsedColorImages.map(({ color, image }) => ({ color, image })),
      variants: parsedVariants,
      ...(collectionIds.length > 0 && {
        collectionMemberships: {
          create: collectionIds.map((collectionId, sortOrder) => ({
            collection: { connect: { id: collectionId } },
            sortOrder,
          })),
        },
      }),
      published: published === "false" || published === false ? false : true,
      date: BigInt(Date.now()),
    };

    await prisma.$transaction(async (tx) => {
      const newProduct = await tx.product.create({ data: productData });

      if (qty > 0) {
        await tx.stockLog.create({
          data: {
            productId: newProduct.id,
            productName: cleanName,
            previousQty: 0,
            newQty: qty,
            changeQty: qty,
            reason: "INITIAL_STOCK",
            note: "Stock set during product creation",
            source: "admin",
          },
        });
      }

      if (newProduct.published) {
        await createStorefrontProductAnnouncement(tx, {
          productId: newProduct.id,
          productName: newProduct.name,
        });
      }
    });

    res.json({ success: true, message: "Product Added with Varieties" });
  } catch (error) {
    console.log(error);
    res.json({ success: false, message: error.message });
  }
};

// function for updating product details & images
const updateProduct = async (req, res) => {
  try {
    const {
      id,
      name,
      nepaliName,
      nameNepali,
      description,
      price,
      category,
      subCategory,
      bestseller,
      newInStore,
      showInNavigation,
      isUnisex,
      tier,
      pros,
      cons,
      returnExchangeWindowDays,
      discount,
      costPrice,
      stockQuantity,
      lowStockThreshold,
      lowStockAlert,
      colorImages,
      categoryImages,
      variants,
      published,
      featuredType,
      featuredIndex,
      existingImages,
      collectionIds: requestedCollectionIds,
    } = req.body;

    const tierResult = tier !== undefined ? normalizeProductTier(tier) : null;
    if (tierResult && !tierResult.valid) {
      return res.status(400).json({
        success: false,
        message: tierResult.message,
        code: "INVALID_PRODUCT_TIER",
      });
    }
    const prosResult = pros !== undefined ? normalizeProductPoints(pros, "Pros") : null;
    const consResult = cons !== undefined ? normalizeProductPoints(cons, "Cons") : null;
    if ((prosResult && !prosResult.valid) || (consResult && !consResult.valid)) {
      return res.status(400).json({
        success: false,
        message: prosResult && !prosResult.valid ? prosResult.message : consResult.message,
        code: "INVALID_PRODUCT_POINTS",
      });
    }
    const returnWindowResult = returnExchangeWindowDays !== undefined
      ? parseReturnExchangeWindowDays(returnExchangeWindowDays)
      : null;
    if (returnWindowResult && !returnWindowResult.valid) {
      return res.status(400).json({
        success: false,
        message: "Return and exchange window must be a whole number from 0 to 365 days.",
        code: "INVALID_RETURN_EXCHANGE_WINDOW",
      });
    }

    if (description !== undefined) {
      const updateDescription = parseStructuredDescription(description);
      const updateSizeChartError = updateDescription.isStructured
        ? getSizeChartValidationError(updateDescription.sizeChart)
        : "";
      if (updateSizeChartError) {
        return res.status(400).json({
          success: false,
          message: updateSizeChartError,
          code: "SIZE_CHART_INVALID",
        });
      }
    }

    const existingProduct = await prisma.product.findUnique({
      where: { id },
      include: { collaborationLink: { select: { id: true } } },
    });
    if (!existingProduct || existingProduct.deletedAt) {
      return res.json({ success: false, message: "Product not found" });
    }

    const collectionIdsResult = parseProductCollectionIds(requestedCollectionIds);
    if (collectionIdsResult.error) {
      return res.status(400).json({
        success: false,
        message: collectionIdsResult.error,
        code: "INVALID_COLLECTION_ASSIGNMENTS",
      });
    }
    const collectionIds = collectionIdsResult.value;
    if (collectionIds && collectionIds.length > 0) {
      const collectionCount = await prisma.storefrontCollection.count({
        where: { id: { in: collectionIds } },
      });
      if (collectionCount !== collectionIds.length) {
        return res.status(400).json({
          success: false,
          message: "One or more selected collections do not exist.",
          code: "INVALID_COLLECTION_ASSIGNMENTS",
        });
      }
    }

    const variantsResult = parseProductVariants(variants);
    if (!variantsResult.valid) {
      return res.status(400).json({
        success: false,
        message: variantsResult.message,
        code: variantsResult.code,
      });
    }
    const parsedVariants = variantsResult.variants;
    let parsedColorImages = colorImages !== undefined
      ? normalizeColorImages(colorImages)
      : normalizeColorImages(existingProduct.colorImages);
    const uploadImage = createRequestImageUploader();

    // Parse existing images array
    let currentImages = existingImages
      ? (typeof existingImages === "string" ? JSON.parse(existingImages) : existingImages)
      : toImageArray(existingProduct.image);

    // 1. Upload new gallery images if provided
    const newGalleryFiles = [];
    for (let i = 1; i <= 8; i++) {
      const f = getFileByFieldname(req.files, `image${i}`);
      if (f) newGalleryFiles.push(f);
    }

    let newGalleryUrls = [];
    const uploadedUrlsByFieldname = {};
    if (newGalleryFiles.length > 0) {
      newGalleryUrls = await Promise.all(
        newGalleryFiles.map(async (file) => {
          const url = await uploadImage(file);
          uploadedUrlsByFieldname[file.fieldname] = url;
          return url;
        })
      );
    }

    // 2. Upload variety-specific images if uploaded
    for (let i = 0; i < parsedVariants.length; i++) {
      const vFile =
        getFileByFieldname(req.files, `variantImage_${i}`) ||
        getFileByFieldname(req.files, `variant_image_${i}`);

      if (vFile) {
        parsedVariants[i].image = await uploadImage(vFile);
      }
    }

    for (const colorImage of parsedColorImages) {
      const fileIndex = Number(colorImage.fileIndex);
      const file = Number.isInteger(fileIndex) ? getFileByFieldname(req.files, `colorImage_${fileIndex}`) : null;
      if (!file) continue;
      colorImage.image = await uploadImage(file);
    }

    // 3. Image Merchandising Rules Validation & Assembly
    const combinedGallery = [...newGalleryUrls, ...currentImages];
    const resolvedCategoryImages = resolveCategoryImageSelections({
      selections: categoryImages !== undefined ? categoryImages : existingProduct.categoryImages,
      existingSelections: existingProduct.categoryImages,
      categories: normalizeCategories(category !== undefined ? category : existingProduct.category),
      uploadedUrlsByFieldname,
      galleryUrls: combinedGallery,
      strict: categoryImages !== undefined,
    });
    if (!resolvedCategoryImages.valid) {
      return res.status(400).json({
        success: false,
        message: resolvedCategoryImages.message,
        code: "INVALID_CATEGORY_IMAGES",
      });
    }

    const merchandisingCheck = validateImageMerchandisingRules({
      galleryUrls: combinedGallery,
      colorImages: parsedColorImages,
      variants: parsedVariants,
      featuredType,
      featuredIndex,
      isUpdate: true,
    });

    if (!merchandisingCheck.valid) {
      return res.json({ success: false, message: merchandisingCheck.message });
    }

    const allImages = assembleProductImages({
      featuredUrl: merchandisingCheck.resolvedFeaturedUrl,
      galleryUrls: combinedGallery,
      variants: parsedVariants,
      colorImages: parsedColorImages,
    });

    // Determine stock quantity
    let newQty = existingProduct.stockQuantity;
    if (stockQuantity !== undefined && stockQuantity !== "") {
      newQty = parseInt(stockQuantity, 10);
    }
    if (parsedVariants.length > 0) {
      newQty = parsedVariants.reduce((sum, v) => sum + Math.max(0, parseInt(v.quantity || 0, 10)), 0);
    }

    const categoryStorage =
      category !== undefined ? JSON.stringify(normalizeCategories(category)) : undefined;

    let isNewInStore = undefined;
    if (newInStore !== undefined) {
      isNewInStore = newInStore === "true" || newInStore === true;
    }

    const isShownInNavigation = showInNavigation !== undefined
      ? showInNavigation === "true" || showInNavigation === true
      : undefined;
    const isProductUnisex = isUnisex !== undefined ? isUnisex === "true" || isUnisex === true : undefined;

    const cleanName = name ? sanitizeText(name, { stripAllHtml: true }) : undefined;
    let cleanNepaliName = (nepaliName || nameNepali) ? sanitizeText(nepaliName || nameNepali, { stripAllHtml: true }) : undefined;
    if (!cleanNepaliName && cleanName) {
      cleanNepaliName = transliterateToNepali(cleanName);
    }

    let cleanDescription = undefined;
    if (description !== undefined) {
      const parsedDesc = parseStructuredDescription(description);
      if (parsedDesc.isStructured) {
        cleanDescription = JSON.stringify({
          about: sanitizeDescriptionSection(parsedDesc.about),
          fabricCare: sanitizeDescriptionSection(parsedDesc.fabricCare),
          sizeChart: sanitizeSizeChart(parsedDesc.sizeChart),
        });
      } else {
        cleanDescription = sanitizeText(description, { preserveWhitespace: true });
      }
    }

    const cleanSubCategory = subCategory ? sanitizeText(subCategory, { stripAllHtml: true }) : undefined;

    let validatedPrice = undefined;
    if (price !== undefined && price !== "") {
      const numPrice = Number(price);
      if (isNaN(numPrice) || numPrice <= 0) {
        return res.json({ success: false, message: "Price must be a valid positive number" });
      }
      validatedPrice = numPrice;
    }

    let validatedDiscount = undefined;
    if (discount !== undefined && discount !== "") {
      const numDiscount = Number(discount);
      if (isNaN(numDiscount) || numDiscount < 0 || numDiscount > 100) {
        return res.json({ success: false, message: "Discount percentage must be between 0% and 100%" });
      }
      validatedDiscount = numDiscount;
    }

    let validatedCostPrice = undefined;
    if (costPrice !== undefined && costPrice !== "") {
      const numCost = Number(costPrice);
      if (isNaN(numCost) || numCost < 0) {
        return res.json({ success: false, message: "Cost price cannot be negative" });
      }
      validatedCostPrice = numCost;
    }

    const updateData = {
      ...(cleanName && { name: cleanName }),
      ...(cleanNepaliName || existingProduct.nepaliName ? { nepaliName: cleanNepaliName || existingProduct.nepaliName || "" } : {}),
      ...(cleanDescription !== undefined && { description: cleanDescription }),
      ...(validatedPrice !== undefined && { price: validatedPrice }),
      ...(categoryStorage !== undefined && { category: categoryStorage }),
      ...(cleanSubCategory && { subCategory: cleanSubCategory }),
      ...(tierResult && { tier: tierResult.tier }),
      ...(prosResult && {
        pros: prosResult.points.map((point) => sanitizeText(point, { stripAllHtml: true })).filter(Boolean),
      }),
      ...(consResult && {
        cons: consResult.points.map((point) => sanitizeText(point, { stripAllHtml: true })).filter(Boolean),
      }),
      ...(returnWindowResult && { returnExchangeWindowDays: returnWindowResult.days }),
      sizes: [...new Set(parsedVariants.map((variant) => variant.size))],
      image: allImages,
      ...(resolvedCategoryImages.value !== null && {
        categoryImages: resolvedCategoryImages.value,
      }),
      ...(bestseller !== undefined && { bestseller: bestseller === "true" || bestseller === true }),
      ...(isNewInStore !== undefined && { newInStore: isNewInStore }),
      ...(isShownInNavigation !== undefined && { showInNavigation: isShownInNavigation }),
      ...(isProductUnisex !== undefined && { isUnisex: isProductUnisex }),
      ...(validatedDiscount !== undefined && { discount: validatedDiscount }),
      ...(validatedCostPrice !== undefined && { costPrice: validatedCostPrice }),
      stockQuantity: Math.max(0, newQty),
      ...(lowStockThreshold !== undefined && { lowStockThreshold: Math.max(0, parseInt(lowStockThreshold, 10)) }),
      ...(lowStockAlert !== undefined && {
        lowStockAlert: lowStockAlert === "true" || lowStockAlert === true,
      }),
      colors: [...new Set(parsedVariants.map((variant) => variant.color))],
      ...(colorImages !== undefined && { colorImages: parsedColorImages.map(({ color, image }) => ({ color, image })) }),
      variants: parsedVariants,
      ...(existingProduct.collaborationLink
        ? { published: false }
        : published !== undefined && { published: published === "true" || published === true }),
      ...(collectionIds !== undefined && {
        collectionMemberships: {
          deleteMany: {},
          create: collectionIds.map((collectionId, sortOrder) => ({
            collection: { connect: { id: collectionId } },
            sortOrder,
          })),
        },
      }),
    };

    await prisma.product.update({
      where: { id },
      data: updateData,
    });

    const productCategories = normalizeCategories(categoryStorage ?? existingProduct.category)
      .map((name) => name.toLowerCase());
    const bundleMemberships = await prisma.comboBundleProduct.findMany({
      where: { productId: id },
      include: { comboBundle: { include: { category: { select: { name: true } } } } },
    });
    const invalidComboBundleIds = bundleMemberships
      .filter((membership) => !productCategories.includes(membership.comboBundle.category.name.toLowerCase()))
      .map((membership) => membership.comboBundleId);
    if (invalidComboBundleIds.length > 0) {
      await prisma.comboBundleProduct.deleteMany({
        where: { productId: id, comboBundleId: { in: invalidComboBundleIds } },
      });
    }

    res.json({ success: true, message: "Product and Varieties Updated Successfully" });
  } catch (error) {
    console.log(error);
    res.json({ success: false, message: error.message });
  }
};

// function to toggle product published/unpublished status
const togglePublish = async (req, res) => {
  try {
    const { id } = req.body;
    const existingProduct = await prisma.product.findUnique({
      where: { id },
      include: { collaborationLink: { select: { id: true } } },
    });
    if (!existingProduct || existingProduct.deletedAt) {
      return res.json({ success: false, message: "Product not found" });
    }

    const updatedProduct = await prisma.$transaction(async (tx) => {
      const product = await tx.product.update({
        where: { id },
        data: { published: existingProduct.collaborationLink ? false : !existingProduct.published },
      });
      if (!existingProduct.published && product.published) {
        await createStorefrontProductAnnouncement(tx, {
          productId: product.id,
          productName: product.name,
        });
      }
      return product;
    });

    const statusText = updatedProduct.published ? "Published" : "Unpublished";
    res.json({ success: true, message: `Product is now ${statusText}`, published: updatedProduct.published });
  } catch (error) {
    console.log(error);
    res.json({ success: false, message: error.message });
  }
};

// function to toggle product bestseller status
const toggleBestseller = async (req, res) => {
  try {
    const { id } = req.body;
    const existingProduct = await prisma.product.findUnique({ where: { id } });
    if (!existingProduct || existingProduct.deletedAt) {
      return res.json({ success: false, message: "Product not found" });
    }

    const updatedProduct = await prisma.product.update({
      where: { id },
      data: { bestseller: !existingProduct.bestseller },
    });

    const statusText = updatedProduct.bestseller ? "marked as Best Seller" : "removed from Best Sellers";
    res.json({
      success: true,
      message: `${updatedProduct.name} is now ${statusText} for ${updatedProduct.subCategory || "its subcategory"}`,
      bestseller: updatedProduct.bestseller,
    });
  } catch (error) {
    console.log(error);
    res.json({ success: false, message: error.message });
  }
};

// function to get bestsellers by category & subcategory
const getSubcategoryBestsellers = async (req, res) => {
  try {
    const isAdmin = req.auth?.role === "ADMIN";
    const { category, subcategory } = req.query;
    const whereCondition = {
      published: true,
      bestseller: true,
      deletedAt: null,
      collaborationLink: null,
    };
    if (category) {
      whereCondition.category = { contains: category.replace(/"/g, "") };
    }
    if (subcategory) {
      whereCondition.subCategory = { contains: subcategory };
    }

    const products = await prisma.product.findMany({
      where: whereCondition,
      orderBy: { date: "desc" },
      ...(!isAdmin ? { select: getStorefrontProductSelect() } : {}),
    });

    const formatted = products.map((item) => {
      if (!isAdmin) {
        return {
          ...toStorefrontProduct(item),
          categories: normalizeCategories(item.category),
        };
      }

      return {
        ...item,
        _id: item.id,
        date: Number(item.date),
        image: toImageArray(item.image),
        categories: normalizeCategories(item.category),
      };
    });

    res.json({ success: true, products: formatted });
  } catch (error) {
    console.log(error);
    res.json({ success: false, message: error.message });
  }
};

// function for list products
const listProducts = async (req, res) => {
  try {
    const isAdmin = req.auth?.role === "ADMIN";
    const pagination = getPagination(req.query);
    const requestedCategoryValue = String(req.query.category || "").trim();
    const requestedCategory = requestedCategoryValue.toLowerCase();
    const requestedSubcategory = String(req.query.subcategory || "").trim().toLowerCase();
    const exactSubcategory = String(req.query.subcategoryExact || "").trim().toLowerCase() === "true";
    const requestedFeatured = String(req.query.featured || "").trim().toLowerCase();
    const requestedBestseller = String(req.query.bestseller || "").trim().toLowerCase();
    const requestedTier = String(req.query.tier || "").trim().toUpperCase();
    const search = String(req.query.search || "").trim();
    const requestedCollection = String(req.query.collection || "").trim();
    const requestedProductIds = String(req.query.ids || "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    if (requestedTier && !["S", "A", "B"].includes(requestedTier)) {
      return res.status(400).json({
        success: false,
        message: "Product tier must be S, A, or B.",
        code: "INVALID_PRODUCT_TIER",
      });
    }

    // Admin sees all products; Public customers see only published products
    // Both views exclude soft-deleted products
    const whereCondition = isAdmin ? { deletedAt: null } : {
      published: true,
      deletedAt: null,
      collaborationLink: null,
    };
    if (requestedCategory) {
      const categoryValue = requestedCategoryValue.replace(/"/g, "");
      if (categoryValue.toLowerCase() === "unisex") {
        const unisexCondition = { OR: [{ category: { contains: "Unisex" } }, { isUnisex: true }] };
        if (isAdmin) {
          Object.assign(whereCondition, unisexCondition);
        } else {
          whereCondition.AND = [...(whereCondition.AND || []), unisexCondition];
        }
      } else {
        whereCondition.category = { contains: categoryValue };
      }
    }
    if (requestedSubcategory) {
      whereCondition.subCategory = exactSubcategory
        ? { equals: String(req.query.subcategory || "").trim() }
        : { contains: requestedSubcategory };
    }
    if (requestedTier) whereCondition.tier = requestedTier;
    if (requestedFeatured === "new") whereCondition.newInStore = true;
    if (requestedFeatured === "bestseller") whereCondition.bestseller = true;
    if (requestedBestseller === "true") whereCondition.bestseller = true;
    if (requestedBestseller === "false") whereCondition.bestseller = false;
    if (requestedProductIds.length > 0) {
      whereCondition.id = { in: requestedProductIds };
    }
    if (requestedCollection) {
      whereCondition.collectionMemberships = {
        some: {
          collection: {
            slug: requestedCollection,
            ...buildActiveStorefrontCollectionWhere(),
          },
        },
      };
    }
    if (search) {
      whereCondition.AND = [
        ...(whereCondition.AND || []),
        {
          OR: [
            { id: { contains: search } },
            { name: { contains: search } },
            { nepaliName: { contains: search } },
            { subCategory: { contains: search } },
          ],
        },
      ];
    }

    const [rawProducts, total] = await Promise.all([
      prisma.product.findMany({
        where: whereCondition,
        orderBy: [{ updatedAt: "desc" }, { date: "desc" }],
        skip: pagination.skip,
        take: pagination.limit,
        ...(!isAdmin
          ? { select: getStorefrontProductSelect() }
          : {
              include: {
                collectionMemberships: {
                  orderBy: { sortOrder: "asc" },
                  include: { collection: true },
                },
              },
            }),
      }),
      prisma.product.count({ where: whereCondition }),
    ]);
    const reviewStats = rawProducts.length
      ? await prisma.review.groupBy({
        by: ["productId"],
        where: { productId: { in: rawProducts.map((product) => product.id) } },
        _avg: { rating: true },
        _count: { _all: true },
      })
      : [];

    // Build rating lookup map only for products in this page.
    const reviewStatsMap = {};
    for (const stats of reviewStats) {
      reviewStatsMap[stats.productId] = {
        sum: Number(stats._avg.rating || 0) * stats._count._all,
        count: stats._count._all,
      };
    }

    let products = rawProducts.map((item) => {
      const cats = normalizeCategories(item.category);
      const rStats = reviewStatsMap[item.id] || { sum: 0, count: 0 };
      const avgRating = rStats.count > 0 ? Number((rStats.sum / rStats.count).toFixed(1)) : 0;

      if (!isAdmin) {
        return toStorefrontProduct(item, { rating: avgRating, reviewCount: rStats.count });
      }

      return {
        ...item,
        _id: item.id,
        date: Number(item.date),
        image: toImageArray(item.image),
        categories: cats,
        category: cats.join(", "),
        collectionIds: item.collectionMemberships.map((membership) => membership.collectionId),
        newInStore: Boolean(item.newInStore),
        showInNavigation: Boolean(item.showInNavigation),
        costPrice: Number(item.costPrice || 0),
        lowStockThreshold: item.lowStockThreshold || 5,
        rating: avgRating,
        reviewCount: rStats.count,
      };
    });

    const province = String(req.query.province || "").trim();
    const district = String(req.query.district || "").trim();
    if (!isAdmin && province && district && products.length) {
      const locationPrices = await resolveLocationProductPrices({
        items: products.map((product) => ({ productId: product._id, quantity: 1 })),
        province,
        district,
      });
      products = products.map((product, index) => ({
        ...product,
        globalDiscountPercentage: Number(product.discount || 0),
        discount: locationPrices.items[index].effectiveDiscountPercentage,
        locationDiscountPercentage: locationPrices.items[index].locationDiscountPercentage,
        discountSource: locationPrices.items[index].discountSource,
      }));
    }

    res.json(paginatedResponse("products", products, pagination, total));
  } catch (error) {
    console.log(error);
    res.json({ success: false, message: error.message });
  }
};

// function for removing product (soft-delete: sets deletedAt, preserves FK integrity)
const removeProduct = async (req, res) => {
  try {
    const { id } = req.body;
    const existing = await prisma.product.findUnique({ where: { id } });
    if (!existing) {
      return res.json({ success: false, message: "Product not found" });
    }
    if (existing.deletedAt) {
      return res.json({ success: false, message: "Product is already removed" });
    }
    await prisma.product.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        published: false,
      },
    });
    res.json({ success: true, message: "Product Removed" });
  } catch (error) {
    console.log(error);
    res.json({ success: false, message: error.message });
  }
};

// function for single product info
const singleProduct = async (req, res) => {
  try {
    const { productId, province, district } = req.body;

    const isAdmin = req.auth?.role === "ADMIN";
    const rawProduct = await prisma.product.findUnique({
      where: { id: productId },
      ...(isAdmin
        ? {
            include: {
              collaborationLink: { select: { id: true } },
              collectionMemberships: {
                orderBy: { sortOrder: "asc" },
                include: { collection: true },
              },
            },
          }
        : {
            select: {
              ...getStorefrontProductSelect(),
              published: true,
              deletedAt: true,
              collaborationLink: { select: { id: true } },
            },
          }),
    });
    if (!rawProduct || rawProduct.deletedAt || (!isAdmin && (!rawProduct.published || rawProduct.collaborationLink))) {
      return res.json({ success: false, message: "Product not found" });
    }

    // Get review stats
    const productReviews = await prisma.review.findMany({
      where: { productId },
      select: { rating: true },
    });
    let ratingSum = 0;
    for (const r of productReviews) {
      ratingSum += Number(r.rating) || 5;
    }
    const avgRating = productReviews.length > 0 ? Number((ratingSum / productReviews.length).toFixed(1)) : 0;

    const cats = normalizeCategories(rawProduct.category);
    const product = isAdmin
      ? {
          ...rawProduct,
          _id: rawProduct.id,
          date: Number(rawProduct.date),
          image: toImageArray(rawProduct.image),
          categories: cats,
          category: cats.join(", "),
          newInStore: Boolean(rawProduct.newInStore),
          costPrice: Number(rawProduct.costPrice || 0),
          lowStockThreshold: rawProduct.lowStockThreshold || 5,
          rating: avgRating,
          reviewCount: productReviews.length,
        }
      : toStorefrontProduct(rawProduct, { rating: avgRating, reviewCount: productReviews.length });
    if (!isAdmin && province && district) {
      const locationPrices = await resolveLocationProductPrices({
        items: [{ productId, quantity: 1 }],
        province,
        district,
      });
      product.globalDiscountPercentage = Number(product.discount || 0);
      product.discount = locationPrices.items[0].effectiveDiscountPercentage;
      product.locationDiscountPercentage = locationPrices.items[0].locationDiscountPercentage;
      product.discountSource = locationPrices.items[0].discountSource;
    }
    res.json({ success: true, product });
  } catch (error) {
    console.log(error);
    res.json({ success: false, message: error.message });
  }
};

// Adjust stock for a product (restock, manual correction, return)
const adjustStock = async (req, res) => {
  try {
    const { productId, adjustments, reason, note, source } = req.body;

    if (!productId || !adjustments || !reason) {
      return res.json({ success: false, message: "productId, adjustments, and reason are required" });
    }

    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product || product.deletedAt) {
      return res.json({ success: false, message: "Product not found" });
    }

    let parsedVariants = typeof product.variants === "string"
      ? JSON.parse(product.variants || "[]")
      : (product.variants || []);
    const previousVariants = parsedVariants.map((variant) => ({ ...variant }));
    const hasVariants = Array.isArray(parsedVariants) && parsedVariants.length > 0;

    const stockLogs = [];
    let nextStockQuantity = product.stockQuantity || 0;

    if (hasVariants && adjustments.length > 0 && adjustments[0].size) {
      // Variant-level adjustments
      for (const adj of adjustments) {
        const vIdx = parsedVariants.findIndex(
          (v) => v.size === adj.size && v.color === adj.color
        );
        if (vIdx !== -1) {
          const previousQty = Number(parsedVariants[vIdx].quantity || 0);
          const changeQty = Number(adj.quantity || 0);
          const newQty = Math.max(0, previousQty + changeQty);
          parsedVariants[vIdx].quantity = newQty;

          stockLogs.push({
            productId,
            productName: product.name,
            variantLabel: `${adj.size} / ${adj.color}`,
            previousQty,
            newQty,
            changeQty,
            reason,
            note: note || null,
            source: source || "admin",
          });
        }
      }

      // Sync total stockQuantity from variants
      const totalVariantStock = parsedVariants.reduce(
        (acc, v) => acc + (Number(v.quantity) || 0), 0
      );
      nextStockQuantity = totalVariantStock;
    } else {
      // Simple product-level stock adjustment
      const totalChange = adjustments.reduce((sum, a) => sum + Number(a.quantity || 0), 0);
      const previousQty = product.stockQuantity || 0;
      const newQty = Math.max(0, previousQty + totalChange);
      nextStockQuantity = newQty;

      stockLogs.push({
        productId,
        productName: product.name,
        previousQty,
        newQty,
        changeQty: totalChange,
        reason,
        note: note || null,
        source: source || "admin",
      });

    }

    await prisma.$transaction(async (tx) => {
      await tx.product.update({
        where: { id: productId },
        data: hasVariants && adjustments.length > 0 && adjustments[0].size
          ? { variants: parsedVariants, stockQuantity: nextStockQuantity }
          : { stockQuantity: nextStockQuantity },
      });
      if (stockLogs.length > 0) {
        await tx.stockLog.createMany({ data: stockLogs });
      }
      await recordSystemAudit({
        actorId: req.auth?.accountId,
        actorRole: req.auth?.role || "ADMIN",
        portalSource: req.auth?.role || "ADMIN",
        ipAddress: req.ip || null,
        userAgent: req.headers["user-agent"] || null,
        correlationId: req.correlationId || null,
      }, {
        action: "PRODUCT_STOCK_ADJUSTED",
        entityType: "Product",
        entityId: productId,
        beforeState: {
          stockQuantity: product.stockQuantity || 0,
          variants: previousVariants.map(({ size, color, quantity }) => ({ size, color, quantity })),
        },
        afterState: {
          stockQuantity: nextStockQuantity,
          variants: parsedVariants.map(({ size, color, quantity }) => ({ size, color, quantity })),
          reason,
        },
      }, { client: tx });
    });

    res.json({ success: true, message: "Stock adjusted successfully" });
  } catch (error) {
    console.log(error);
    res.json({ success: false, message: error.message });
  }
};

// Get stock movement logs (filterable, paginated)
const getStockLogs = async (req, res) => {
  try {
    const { productId, limit, offset } = req.query;
    const take = parseInt(limit) || 50;
    const skip = parseInt(offset) || 0;

    const where = productId ? { productId } : {};

    const [logs, total] = await Promise.all([
      prisma.stockLog.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take,
        skip,
      }),
      prisma.stockLog.count({ where }),
    ]);

    res.json({ success: true, logs, total });
  } catch (error) {
    console.log(error);
    res.json({ success: false, message: error.message });
  }
};

/**
 * Controller endpoint: transliterate Romanized English to Nepali Unicode
 * Used by Admin UI for live real-time transliteration of names and descriptions.
 */
const transliterateProductText = async (req, res) => {
  try {
    const { text } = req.body;
    if (!text || typeof text !== "string") {
      return res.json({ success: true, transliterated: "" });
    }
    const clean = sanitizeText(text, { stripAllHtml: true });
    const transliterated = transliterateToNepali(clean);
    return res.json({ success: true, transliterated });
  } catch (error) {
    console.error("Transliteration endpoint error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

export {
  addProduct,
  updateProduct,
  togglePublish,
  toggleBestseller,
  getSubcategoryBestsellers,
  listProducts,
  removeProduct,
  singleProduct,
  adjustStock,
  getStockLogs,
  transliterateProductText,
};
