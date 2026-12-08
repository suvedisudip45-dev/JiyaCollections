import express from "express";
import { getNepalLocationLookups } from "../controllers/locationLookupController.js";
import { storefrontResponseCache } from "../services/storefrontRedisCache.js";

const locationLookupRouter = express.Router();

locationLookupRouter.get(
  "/nepal",
  storefrontResponseCache("nepal-location-lookups"),
  getNepalLocationLookups,
);

export default locationLookupRouter;
