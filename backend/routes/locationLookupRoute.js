import express from "express";
import { getNepalLocationLookups } from "../controllers/locationLookupController.js";
import { storefrontResponseCache } from "../services/storefrontRedisCache.js";

const locationLookupRouter = express.Router();

locationLookupRouter.get(
  "/nepal",
  storefrontResponseCache("nepal-location-lookups", { ttlSeconds: 600 }),
  getNepalLocationLookups,
);

export default locationLookupRouter;
