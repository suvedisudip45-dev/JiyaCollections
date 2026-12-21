import express from "express";
import { authenticate, authorize, setDistributorContext, setMarketingPartnerContext } from "../middleware/unifiedAuth.js";
import marketingCardRateLimit from "../middleware/marketingCardRateLimit.js";
import requirePlatformFeature from "../middleware/requirePlatformFeature.js";
import { loginRateLimitForPortal, publicRegistrationRateLimit, resetLoginRateLimitOnSuccess } from "../middleware/authRateLimit.js";
import { secureCampaignMediaUpload } from "../middleware/secureUpload.js";
import {
  adminAssignCards,
  adminAssignCardsToOrganization,
  adminCreateCampaign,
  adminCreateOwnStoreCampaign,
  adminUpdateOwnStoreCampaignBenefits,
  adminUploadCampaignMedia,
  adminDeactivateCampaign,
  adminApprovePartner,
  adminGetMarketingPartnerDetail,
  adminGenerateBatch,
  adminListCards,
  adminResolveCardRejection,
  adminGetCardQrTokensForPrint,
  adminReplaceLegacyCardQrTokens,
  adminCardMetrics,
  adminCardStats,
  adminOwnStoreCardAnalytics,
  partnerCardAnalytics,
  adminInvalidate,
  adminListCampaigns,
  adminListMarketingCampaignProductRules,
  adminListPartners,
  adminGetLocations,
  adminSearchMarketingCampaignProducts,
  adminSetMarketingCampaignProductRule,
  distributorAttachCardToOrder,
  distributorListCards,
  distributorBulkUpdateCards,
  distributorReceiveCard,
  customerListCards,
  customerListRewards,
  customerClaimReward,
  customerVerifyCode,
  customerVerifyQr,
  customerActivateCard,
  customerLinkCard,
  customerScanCard,
  customerRevealCard,
  customerRedeemBenefit,
} from "../controllers/marketingCardController.js";
import {
  partnerLogin,
  partnerSignup,
  getProfile,
  updateProfile,
  changePassword,
  listCampaigns,
  getCampaignDetail,
  listCards,
  getCardDetail,
  getMetrics,
  listRedemptions,
  validateQr,
  redeemBenefit,
  rejectCard,
} from "../controllers/marketingPartnerController.js";

const marketingCardRouter = express.Router();
// ── Shared / Public routes ──────────────────────────────────
marketingCardRouter.get("/locations", adminGetLocations);

// ── Admin routes ─────────────────────────────────────────────
marketingCardRouter.get("/admin/locations", authenticate, authorize("marketing_card:admin_manage"), adminGetLocations);
marketingCardRouter.get("/admin/partners", authenticate, authorize("marketing_card:admin_manage"), adminListPartners);
marketingCardRouter.get("/admin/partners/:partnerId/analytics", authenticate, authorize("marketing_card:analytics_read"), adminGetMarketingPartnerDetail);
marketingCardRouter.patch("/admin/partners/:partnerId/approve", authenticate, authorize("marketing_card:admin_manage"), adminApprovePartner);
marketingCardRouter.get("/admin/campaigns", authenticate, authorize("marketing_card:admin_manage"), adminListCampaigns);
marketingCardRouter.get("/admin/product-options", authenticate, authorize("marketing_card:admin_manage"), adminSearchMarketingCampaignProducts);
marketingCardRouter.get("/admin/product-campaign-rules", authenticate, authorize("marketing_card:admin_manage"), adminListMarketingCampaignProductRules);
marketingCardRouter.put("/admin/product-campaign-rules/:productId", authenticate, authorize("marketing_card:admin_manage"), adminSetMarketingCampaignProductRule);
marketingCardRouter.post("/admin/campaign-media", authenticate, authorize("marketing_card:admin_manage"), ...secureCampaignMediaUpload, adminUploadCampaignMedia);
marketingCardRouter.post("/admin/campaigns", authenticate, authorize("marketing_card:admin_manage"), adminCreateCampaign);
marketingCardRouter.post("/admin/own-store/campaigns", authenticate, authorize("marketing_card:own_store_manage"), adminCreateOwnStoreCampaign);
marketingCardRouter.patch("/admin/own-store/campaigns/:campaignId/rewards", authenticate, authorize("marketing_card:own_store_manage"), adminUpdateOwnStoreCampaignBenefits);
marketingCardRouter.patch("/admin/campaigns/:campaignId/deactivate", authenticate, authorize("marketing_card:admin_manage"), adminDeactivateCampaign);
marketingCardRouter.post("/admin/batches", authenticate, authorize("marketing_card:admin_manage"), adminGenerateBatch);
marketingCardRouter.post("/admin/assignments", authenticate, authorize("marketing_card:admin_manage"), adminAssignCards);
marketingCardRouter.post("/admin/own-store/assignments", authenticate, authorize("marketing_card:custom_assign"), adminAssignCardsToOrganization);
marketingCardRouter.get("/admin/cards", authenticate, authorize("marketing_card:admin_manage"), adminListCards);
marketingCardRouter.post("/admin/cards/:cardId/rejection/resolve", authenticate, authorize("marketing_card:admin_manage"), adminResolveCardRejection);
marketingCardRouter.post("/admin/cards/qr-tokens/print", authenticate, authorize("marketing_card:admin_manage"), adminGetCardQrTokensForPrint);
marketingCardRouter.post("/admin/cards/qr-tokens/replace-legacy", authenticate, authorize("marketing_card:admin_manage"), adminReplaceLegacyCardQrTokens);
// Keep the legacy path read-only so old clients cannot rotate printed QR codes.
marketingCardRouter.post("/admin/cards/qr-tokens/reissue", authenticate, authorize("marketing_card:admin_manage"), adminGetCardQrTokensForPrint);
marketingCardRouter.post("/admin/cards/invalidate", authenticate, authorize("marketing_card:admin_manage"), adminInvalidate);
marketingCardRouter.get("/admin/metrics", authenticate, authorize("marketing_card:admin_manage"), adminCardMetrics);
marketingCardRouter.get("/admin/analytics", authenticate, authorize("marketing_card:admin_manage"), adminOwnStoreCardAnalytics);
marketingCardRouter.get("/admin/stats", authenticate, authorize("marketing_card:admin_manage"), adminCardStats);

// ── Distributor Hub routes ────────────────────────────────────
marketingCardRouter.get("/distributor/cards", authenticate, authorize("marketing_card:distributor_manage"), requirePlatformFeature("marketingCardsEnabled"), setDistributorContext, distributorListCards);
marketingCardRouter.post("/distributor/cards/bulk-status", authenticate, authorize("marketing_card:distributor_manage"), requirePlatformFeature("marketingCardsEnabled"), setDistributorContext, distributorBulkUpdateCards);
marketingCardRouter.post("/distributor/cards/:cardId/receive", authenticate, authorize("marketing_card:distributor_manage"), requirePlatformFeature("marketingCardsEnabled"), setDistributorContext, distributorReceiveCard);
marketingCardRouter.post("/distributor/orders/:orderId/attach", authenticate, authorize("marketing_card:distributor_manage"), requirePlatformFeature("marketingCardsEnabled"), setDistributorContext, distributorAttachCardToOrder);

// ── Customer routes ──────────────────────────────────────────
marketingCardRouter.get("/customer/cards", authenticate, authorize("marketing_card:customer_manage"), customerListCards);
marketingCardRouter.get("/customer/rewards", authenticate, authorize("marketing_card:customer_manage"), customerListRewards);
marketingCardRouter.post("/customer/claim-reward", authenticate, authorize("marketing_card:customer_manage"), requirePlatformFeature("marketingCardsEnabled"), marketingCardRateLimit("redeem"), customerClaimReward);
marketingCardRouter.post("/customer/cards/verify-code", authenticate, authorize("marketing_card:customer_manage"), requirePlatformFeature("marketingCardsEnabled"), marketingCardRateLimit("link"), customerVerifyCode);
marketingCardRouter.post("/customer/cards/verify-qr", authenticate, authorize("marketing_card:customer_manage"), requirePlatformFeature("marketingCardsEnabled"), marketingCardRateLimit("scan"), customerVerifyQr);
marketingCardRouter.post("/customer/cards/:cardId/activate", authenticate, authorize("marketing_card:customer_manage"), requirePlatformFeature("marketingCardsEnabled"), marketingCardRateLimit("link"), customerActivateCard);
marketingCardRouter.post("/customer/cards/:cardId/reveal", authenticate, authorize("marketing_card:customer_manage"), requirePlatformFeature("marketingCardsEnabled"), marketingCardRateLimit("scan"), customerRevealCard);
marketingCardRouter.post("/customer/cards/link", authenticate, authorize("marketing_card:customer_manage"), requirePlatformFeature("marketingCardsEnabled"), marketingCardRateLimit("link"), customerLinkCard);
marketingCardRouter.post("/customer/cards/scan", authenticate, authorize("marketing_card:customer_manage"), requirePlatformFeature("marketingCardsEnabled"), marketingCardRateLimit("scan"), customerScanCard);
marketingCardRouter.post("/customer/cards/:cardId/benefits/:benefitId/redeem", authenticate, authorize("marketing_card:customer_manage"), requirePlatformFeature("marketingCardsEnabled"), marketingCardRateLimit("redeem"), customerRedeemBenefit);

// ── Marketing Partner routes ─────────────────────────────────
marketingCardRouter.post("/partner/login", loginRateLimitForPortal("MARKETING_PARTNER"), resetLoginRateLimitOnSuccess, partnerLogin);
marketingCardRouter.post("/partner/signup", publicRegistrationRateLimit, partnerSignup);
marketingCardRouter.get("/partner/profile", authenticate, authorize("partner:profile_manage"), setMarketingPartnerContext, getProfile);
marketingCardRouter.put("/partner/profile", authenticate, authorize("partner:profile_manage"), setMarketingPartnerContext, updateProfile);
marketingCardRouter.post("/partner/change-password", authenticate, authorize("partner:profile_manage"), setMarketingPartnerContext, changePassword);
marketingCardRouter.get("/partner/campaigns", authenticate, authorize("partner:campaign_manage"), setMarketingPartnerContext, listCampaigns);
marketingCardRouter.get("/partner/campaigns/:id", authenticate, authorize("partner:campaign_manage"), setMarketingPartnerContext, getCampaignDetail);
marketingCardRouter.get("/partner/cards", authenticate, authorize("partner:card_manage"), setMarketingPartnerContext, listCards);
marketingCardRouter.get("/partner/cards/:id", authenticate, authorize("partner:card_manage"), setMarketingPartnerContext, getCardDetail);
marketingCardRouter.get("/partner/metrics", authenticate, authorize("partner:card_manage"), setMarketingPartnerContext, getMetrics);
marketingCardRouter.get("/partner/analytics", authenticate, authorize("partner:card_manage"), setMarketingPartnerContext, partnerCardAnalytics);
marketingCardRouter.get("/partner/redemptions", authenticate, authorize("partner:card_manage"), setMarketingPartnerContext, listRedemptions);
marketingCardRouter.post("/partner/qr/validate", authenticate, authorize("partner:card_manage"), requirePlatformFeature("marketingCardsEnabled"), setMarketingPartnerContext, marketingCardRateLimit("scan"), validateQr);
marketingCardRouter.post("/partner/redemptions/redeem", authenticate, authorize("partner:card_manage"), requirePlatformFeature("marketingCardsEnabled"), setMarketingPartnerContext, marketingCardRateLimit("redeem"), redeemBenefit);
marketingCardRouter.post("/partner/redemptions/reject", authenticate, authorize("partner:card_manage"), requirePlatformFeature("marketingCardsEnabled"), setMarketingPartnerContext, marketingCardRateLimit("redeem"), rejectCard);

export default marketingCardRouter;
