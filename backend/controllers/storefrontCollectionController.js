import { v2 as cloudinary } from "cloudinary";
import { unlink } from "node:fs/promises";
import { prisma } from "../config/db.js";
import {
  buildActiveStorefrontCollectionWhere,
  parseStorefrontCollectionPayload,
} from "../services/storefrontCollectionService.js";

const publicCollectionSelect = {
  id: true,
  name: true,
  slug: true,
  type: true,
  description: true,
  cardImage: true,
  bannerImage: true,
  isFeatured: true,
  sortOrder: true,
  startsAt: true,
  endsAt: true,
};

const respondWithError = (res, error, context) => {
  if (error?.code === "P2002") {
    return res.status(409).json({
      success: false,
      message: "A collection with this slug already exists.",
      code: "COLLECTION_SLUG_CONFLICT",
    });
  }
  console.error(`${context}:`, error);
  return res.status(500).json({
    success: false,
    message: "The collection operation could not be completed.",
    code: "STOREFRONT_COLLECTION_ERROR",
  });
};

export const uploadStorefrontCollectionImage = async (req, res) => {
  const file = req.file;
  if (!file) {
    return res.status(400).json({
      success: false,
      message: "Choose a JPG, PNG, or WebP image to upload.",
      code: "COLLECTION_IMAGE_REQUIRED",
    });
  }

  try {
    const uploaded = await cloudinary.uploader.upload(file.path, {
      resource_type: "image",
      folder: "storefront-collections",
    });
    if (!uploaded?.secure_url) {
      throw new Error("Cloudinary did not return a secure image URL.");
    }
    return res.json({ success: true, imageUrl: uploaded.secure_url });
  } catch (error) {
    console.error("Unable to upload storefront collection image:", error);
    return res.status(502).json({
      success: false,
      message: "Unable to upload the collection image to Cloudinary.",
      code: "COLLECTION_IMAGE_UPLOAD_FAILED",
    });
  } finally {
    try {
      await unlink(file.path);
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.error("Unable to remove temporary collection image:", error);
      }
    }
  }
};

export const listStorefrontCollections = async (req, res) => {
  try {
    const where = {
      ...buildActiveStorefrontCollectionWhere(),
      products: {
        some: {
          product: {
            published: true,
            deletedAt: null,
            collaborationLink: null,
          },
        },
      },
    };
    const collections = await prisma.storefrontCollection.findMany({
      where,
      select: publicCollectionSelect,
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    });
    return res.json({ success: true, collections });
  } catch (error) {
    return respondWithError(res, error, "Unable to list storefront collections");
  }
};

export const getStorefrontCollection = async (req, res) => {
  try {
    const collection = await prisma.storefrontCollection.findFirst({
      where: {
        slug: req.params.slug,
        ...buildActiveStorefrontCollectionWhere(),
        products: {
          some: {
            product: {
              published: true,
              deletedAt: null,
              collaborationLink: null,
            },
          },
        },
      },
      select: publicCollectionSelect,
    });
    if (!collection) {
      return res.status(404).json({
        success: false,
        message: "Collection not found.",
        code: "STOREFRONT_COLLECTION_NOT_FOUND",
      });
    }
    return res.json({ success: true, collection });
  } catch (error) {
    return respondWithError(res, error, "Unable to retrieve storefront collection");
  }
};

export const listAdminStorefrontCollections = async (req, res) => {
  try {
    const collections = await prisma.storefrontCollection.findMany({
      include: { _count: { select: { products: true } } },
      orderBy: [{ sortOrder: "asc" }, { updatedAt: "desc" }],
    });
    return res.json({ success: true, collections });
  } catch (error) {
    return respondWithError(res, error, "Unable to list admin storefront collections");
  }
};

export const createStorefrontCollection = async (req, res) => {
  const parsed = parseStorefrontCollectionPayload(req.body);
  if (parsed.error) {
    return res.status(400).json({ success: false, message: parsed.error, code: "INVALID_COLLECTION" });
  }
  try {
    const collection = await prisma.storefrontCollection.create({ data: parsed.data });
    return res.status(201).json({
      success: true,
      message: "Storefront collection created.",
      collection,
    });
  } catch (error) {
    return respondWithError(res, error, "Unable to create storefront collection");
  }
};

export const updateStorefrontCollection = async (req, res) => {
  try {
    const existing = await prisma.storefrontCollection.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "Collection not found.",
        code: "STOREFRONT_COLLECTION_NOT_FOUND",
      });
    }

    const parsed = parseStorefrontCollectionPayload(req.body, existing);
    if (parsed.error) {
      return res.status(400).json({ success: false, message: parsed.error, code: "INVALID_COLLECTION" });
    }
    const collection = await prisma.storefrontCollection.update({
      where: { id: existing.id },
      data: parsed.data,
    });
    return res.json({
      success: true,
      message: "Storefront collection updated.",
      collection,
    });
  } catch (error) {
    return respondWithError(res, error, "Unable to update storefront collection");
  }
};
