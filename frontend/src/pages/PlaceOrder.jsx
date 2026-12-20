/* eslint-disable no-unused-vars */
import React, { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import Title from "../components/Title";
import CartTotal from "../components/CartTotal";
import { roundOrderTotal } from "../utils/orderAmount";
import { ShopContext } from "../context/ShopContext";
import { getSharedComboBundleVariants } from "../utils/comboBundleVariants";
import { clearAuthTokens } from "../auth/tokenStorage";
import { sanitizeInput } from "../utils/sanitize";
import axios from "axios";
import { toast } from "react-toastify";
import NepalMapModal from "../components/NepalMapModal";
import { getDistrictsForProvince, getBranchesForLocation, useLocationLookups } from "../utils/locationLookups";
import { formatMarketingCardExpiry } from "../utils/marketingCardExpiry";
import { calculateMarketingCardDiscount } from "../utils/marketingCardDiscount";

const isValidNepalMobileNumber = (value = "") => {
  const digits = String(value || "").replace(/\D/g, "");
  const normalized = digits.replace(/^0+/, "").replace(/^977/, "");
  return /^9[78]\d{8}$/.test(normalized);
};

const normalizeMapLocationName = (value = "") => String(value)
  .toLocaleLowerCase()
  .replace(/\s*\([^)]*\)/g, "")
  .replace(/\s+district$/, "")
  .trim();

const normalizeCampaignLocationName = (value = "") => normalizeMapLocationName(value)
  .replace(/\s+province$/, "")
  .trim();

const PlaceOrder = () => {
  const location = useLocation();
  const [
    method, setMethod
  ] = useState("cod");
  const [deliveryType, setDeliveryType] = useState("Door2Door");
  const {
    navigate,
    backendUrl,
    token,
    setToken,
    cartItems,
    setCartItems,
    getCartAmount,
    shippingConfig,
    calculateShippingRate,
    platformFeatures,
    products,
    getMaxStock,
    getProductsData,
  } = useContext(ShopContext);
  const { lookups: locationLookups, lookupError } = useLocationLookups(backendUrl);

  const [formData, setFormData] = useState({
    firstName: "",
    lastName: "",
    email: "",
    phone: "",
    street: "",
    landmark: "",
    district: "Kathmandu",
    city: "",
    ncmBranch: "",
    deliveryInstruction: "",
    province: "Bagmati Province",
    state: "Bagmati Province",
    country: "Nepal",
  });
  const [locationPriceResult, setLocationPriceResult] = useState({
    key: null,
    status: "idle",
    quote: null,
    error: "",
  });
  const [locationPriceRetry, setLocationPriceRetry] = useState(0);

  const [comboBundlePurchase, setComboBundlePurchase] = useState(() => {
    if (location.state?.comboBundlePurchase) return location.state.comboBundlePurchase;
    try {
      return JSON.parse(sessionStorage.getItem("pendingComboBundlePurchase") || "null");
    } catch {
      return null;
    }
  });
  const [comboBundleData, setComboBundleData] = useState(null);
  const [comboBundleLoadError, setComboBundleLoadError] = useState("");
  const checkoutBundleVariant = comboBundleData
    ? getSharedComboBundleVariants(
        (comboBundleData.products || []).map((entry) => entry.product).filter(Boolean),
        Number(comboBundlePurchase?.quantity || 1)
      ).find((variant) => variant.size.toLowerCase() === String(comboBundlePurchase?.size || "").toLowerCase())
    : null;
  const baseOrderSubtotal = comboBundleData
    ? Number(comboBundleData.sellingPrice || comboBundleData.calculatedPrice || 0) * Number(comboBundlePurchase?.quantity || 1)
    : getCartAmount();

  const cartPricingItems = useMemo(() => Object.entries(cartItems).flatMap(([productId, variants]) =>
    Object.entries(variants || {}).filter(([, quantity]) => Number(quantity) > 0).map(([variantKey, quantity]) => {
      const [size, color] = variantKey.split("-");
      return { productId, size, color: color || "", quantity: Number(quantity) };
    })
  ), [cartItems]);
  const shippingQuoteItems = useMemo(() => {
    if (!comboBundleData) return cartPricingItems;
    return (comboBundleData.products || []).map((entry, index) => ({
      productId: entry.product?._id || entry.product?.id || "",
      size: checkoutBundleVariant?.size || "",
      color: checkoutBundleVariant?.productVariants?.[index]?.color || "",
      quantity: Number(comboBundlePurchase?.quantity || 1),
    })).filter((item) => item.productId);
  }, [cartPricingItems, comboBundleData, comboBundlePurchase?.quantity, checkoutBundleVariant]);
  const hasComboBundle = Boolean(comboBundleData);
  const checkoutPriceKey = JSON.stringify({
    province: formData.province,
    district: formData.district,
    ncmBranch: formData.city || formData.ncmBranch || "",
    items: cartPricingItems,
  });
  const hasMatchingPriceResult = locationPriceResult.key === checkoutPriceKey;
  const locationPriceQuote = hasMatchingPriceResult ? locationPriceResult.quote : null;
  const locationPriceStatus = hasMatchingPriceResult
    ? locationPriceResult.status
    : !hasComboBundle && cartPricingItems.length > 0
      ? "loading"
      : "idle";
  const locationPriceError = hasMatchingPriceResult ? locationPriceResult.error : "";
  const hasCurrentLocationQuote = Boolean(
    locationPriceQuote && locationPriceStatus === "ready"
  );
  const orderSubtotal = hasCurrentLocationQuote
    ? locationPriceQuote.items.reduce((total, item) => total + Number(item.lineTotal || 0), 0)
    : baseOrderSubtotal;
  const shippingQuoteKey = JSON.stringify({
    province: formData.province,
    district: formData.district,
    ncmBranch: formData.city || formData.ncmBranch || "",
    subtotal: orderSubtotal,
    items: shippingQuoteItems,
    deliveryType,
  });
  const [shippingQuoteResult, setShippingQuoteResult] = useState({
    key: null,
    status: "idle",
    error: "",
    stockShortages: [],
    quote: null,
  });
  const [shippingQuoteRetry, setShippingQuoteRetry] = useState(0);
  const hasMatchingShippingQuote = shippingQuoteResult.key === shippingQuoteKey;
  const shippingQuoteStatus = hasMatchingShippingQuote
    ? shippingQuoteResult.status
    : formData.province && formData.district && shippingQuoteItems.length > 0
      ? "loading"
      : "idle";
  const shippingQuoteError = hasMatchingShippingQuote ? shippingQuoteResult.error : "";
  const shippingStockShortages = hasMatchingShippingQuote ? shippingQuoteResult.stockShortages : [];
  const locationPricingStatusMessage = locationPriceQuote?.fulfillmentSelectionError
    ? `${locationPriceQuote.fulfillmentSelectionError.message} Standard product pricing is shown.`
    : locationPriceQuote?.fulfillmentConfirmed
      ? locationPriceQuote.locationDiscountApplied
        ? "Distributor stock verified; matching place-wise pricing is applied."
        : "Distributor stock verified; standard product pricing applies."
      : "Standard product pricing applies.";
  const locationPriceByVariant = new Map((hasCurrentLocationQuote ? locationPriceQuote.items : []).map((item) => [
    `${item.productId}|${item.size}|${item.color}`,
    item,
  ]));

  const checkoutReviewItems = comboBundleData
    ? [{
        comboBundle: comboBundleData,
        color: comboBundlePurchase?.color || "",
        quantity: Number(comboBundlePurchase?.quantity || 1),
        unitPrice: Number(comboBundleData.sellingPrice || comboBundleData.calculatedPrice || 0),
        lineTotal: orderSubtotal,
      }]
    : hasCurrentLocationQuote
      ? locationPriceQuote.items
          .map((item) => {
            const product = products.find((entry) => entry._id === item.productId || entry.id === item.productId);
            if (!product) return null;
            return {
              product,
              size: item.size,
              color: item.color || "",
              quantity: Number(item.quantity || 0),
              unitPrice: Number(item.effectiveUnitPrice || 0),
              lineTotal: Number(item.lineTotal || 0),
              locationDiscountPercentage: item.locationDiscountPercentage ?? null,
              discountSource: item.discountSource || "LOCATION",
            };
          })
          .filter(Boolean)
      : Object.entries(cartItems).flatMap(([productId, variants]) => {
          const product = products.find((entry) => entry._id === productId || entry.id === productId);
          if (!product) return [];
          return Object.entries(variants || {}).filter(([, quantity]) => Number(quantity) > 0).map(([variantKey, quantity]) => {
            const [size, color] = variantKey.split("-");
            const locationLine = locationPriceByVariant.get(`${productId}|${size}|${color || ""}`);
            const unitPrice = locationLine
              ? Number(locationLine.effectiveUnitPrice)
              : Number(product.discount) > 0
                ? Math.round(Number(product.price) * (1 - Number(product.discount) / 100))
                : Number(product.price || 0);
            return {
              product,
              size,
              color: color || "",
              quantity: Number(quantity),
              unitPrice,
              lineTotal: unitPrice * Number(quantity),
              locationDiscountPercentage: locationLine?.locationDiscountPercentage ?? null,
              discountSource: locationLine?.discountSource || "PRODUCT",
            };
          });
        });

  const rewardTierEligibility = (() => {
    const subtotals = { ALL: 0, S: 0, A: 0, B: 0 };
    const hasTier = { ALL: false, S: false, A: false, B: false };
    if (comboBundleData) {
        const bundleProducts = (comboBundleData.products || []).map((entry) => entry.product).filter(Boolean);
        const quantity = Number(comboBundlePurchase?.quantity || 1);
        const weightedProducts = bundleProducts.map((product) => {
          const price = Number(product.price || 0);
          const discount = Number(product.discount || 0);
          const unitPrice = discount > 0 ? Math.round(price * (1 - discount / 100)) : price;
          return { product, weight: unitPrice * quantity };
        });
        const totalWeight = weightedProducts.reduce((total, entry) => total + entry.weight, 0);
        for (const tier of ["S", "A", "B"]) {
          const matchingProducts = weightedProducts.filter(({ product }) => String(product.tier || "").toUpperCase() === tier);
          hasTier[tier] = matchingProducts.length > 0;
          const matchingWeight = matchingProducts.reduce((total, entry) => total + entry.weight, 0);
          subtotals[tier] = totalWeight > 0 ? Math.round(orderSubtotal * matchingWeight / totalWeight * 100) / 100 : 0;
        }
        hasTier.ALL = bundleProducts.length > 0;
        subtotals.ALL = orderSubtotal;
    } else {
        const checkoutProducts = checkoutReviewItems.map((entry) => ({
          product: entry.product,
          lineTotal: Number(entry.lineTotal || 0),
        })).filter(({ product }) => product);
        hasTier.ALL = checkoutProducts.length > 0;
        subtotals.ALL = orderSubtotal;
        for (const tier of ["S", "A", "B"]) {
          const matchingProducts = checkoutProducts.filter(({ product }) => String(product.tier || "").toUpperCase() === tier);
          hasTier[tier] = matchingProducts.length > 0;
          subtotals[tier] = matchingProducts.reduce((total, entry) => total + entry.lineTotal, 0);
        }
    }
    return { hasTier, subtotals };
  })();

  const [savedAddresses, setSavedAddresses] = useState([]);
  const [selectedSavedId, setSelectedSavedId] = useState(null);
  const [saveAddressForFuture, setSaveAddressForFuture] = useState(true);
  const [isMapOpen, setIsMapOpen] = useState(false);
  const [loadingProfile, setLoadingProfile] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const ncmBranches = getBranchesForLocation(locationLookups, formData.province, formData.district);
  const loadingNcmBranches = !locationLookups && !lookupError;

  // Dynamic delivery fee - recalculated when address or cart contents change
  const [dynamicDeliveryFee, setDynamicDeliveryFee] = useState(undefined);
  const [shippingTierLabel, setShippingTierLabel] = useState("");
  const [loyaltyData, setLoyaltyData] = useState(null);
  const [loyaltyDiscountAmount, setLoyaltyDiscountAmount] = useState(0);
  const [loyaltyDiscountLabel, setLoyaltyDiscountLabel] = useState("");
  const [loyaltyGiftInfo, setLoyaltyGiftInfo] = useState(null); // { amount, description, letterIncluded, customPerk }
  const [claimedCardRewards, setClaimedCardRewards] = useState([]);
  const [selectedCardRewardId, setSelectedCardRewardId] = useState("");
  const [rewardChoice, setRewardChoice] = useState("NONE");

  const checkoutCardRewards = claimedCardRewards.filter((reward) => {
    const productTier = String(reward.benefit?.productTier || "ALL").toUpperCase();
    const campaign = reward.campaign || {};
    const minimumOrderValue = Number(campaign.minOrderValue || 0);
    const scope = String(campaign.targetScopeType || "").toUpperCase();
    const locationMatches = scope === "NATIONWIDE" ||
      (scope === "PROVINCE" && normalizeCampaignLocationName(campaign.targetProvince) === normalizeCampaignLocationName(formData.province)) ||
      (scope === "DISTRICT" && normalizeCampaignLocationName(campaign.targetDistrict) === normalizeCampaignLocationName(formData.district));
    return ["DISCOUNT", "VOUCHER"].includes(reward.benefit?.benefitType) &&
      rewardTierEligibility.hasTier[productTier] === true &&
      Number.isFinite(minimumOrderValue) &&
      orderSubtotal >= minimumOrderValue &&
      locationMatches;
  });
  const selectedCardReward = checkoutCardRewards.find((reward) => reward.cardId === selectedCardRewardId) || checkoutCardRewards[0] || null;
  const loyaltyRewardProductTier = String(loyaltyData?.activeReward?.productTier || "ALL").toUpperCase();
  const loyaltyRewardSubtotal = rewardTierEligibility.subtotals[loyaltyRewardProductTier] || 0;
  const loyaltyRewardAvailable = Boolean(
    loyaltyData?.activeReward?.isEligible &&
    rewardTierEligibility.hasTier[loyaltyRewardProductTier]
  );
  const cardRewardDiscountAmount = rewardChoice === "CARD" && selectedCardReward
    ? calculateMarketingCardDiscount(
        selectedCardReward.benefit,
        rewardTierEligibility.subtotals[String(selectedCardReward.benefit.productTier || "ALL").toUpperCase()] || 0,
      )
    : 0;

  // Fetch logged-in user profile & saved addresses & loyalty status
  const fetchUserProfile = async () => {
    if (!token) return;
    try {
      setLoadingProfile(true);
      const [profRes, loyRes] = await Promise.all([
        axios.get(`${backendUrl}/api/user/profile`, { headers: { token } }),
        platformFeatures?.loyaltyEnabled
          ? axios.get(`${backendUrl}/api/loyalty/my-status`, { headers: { token } })
          : Promise.resolve({ data: { success: false } }),
      ]);

      if (profRes.data.success && profRes.data.user) {
        const u = profRes.data.user;
        const addresses = u.addresses || [];
        setSavedAddresses(addresses);

        // If user has saved addresses, pre-fill with the first/most recent
        if (addresses.length > 0) {
          const firstAddr = addresses[0];
          setSelectedSavedId(firstAddr.id);
          setFormData((prev) => ({
            ...prev,
            firstName: firstAddr.firstName || u.firstName || "",
            lastName: firstAddr.lastName || u.lastName || "",
            email: firstAddr.email || u.email || "",
            phone: firstAddr.phone || u.phone || "",
            street: firstAddr.street || "",
            landmark: firstAddr.landmark || "",
            district: firstAddr.district || "Kathmandu",
            city: firstAddr.city || "",
            ncmBranch: firstAddr.ncmBranch || firstAddr.city || "",
            deliveryInstruction: firstAddr.deliveryInstruction || "",
            province: firstAddr.province || firstAddr.state || "Bagmati Province",
            state: firstAddr.state || "Bagmati Province",
            country: "Nepal",
          }));
        } else {
          // Pre-fill user name, email, phone from registration
          setFormData((prev) => ({
            ...prev,
            firstName: u.firstName || (u.name ? u.name.split(" ")[0] : ""),
            lastName: u.lastName || (u.name ? u.name.split(" ").slice(1).join(" ") : ""),
            email: u.email || "",
            phone: u.phone || "",
          }));
        }
      }

      if (!profRes.data.success) {
        const msg = (profRes.data.message || "").toLowerCase();
        if (msg.includes("not authorized") || msg.includes("jwt") || msg.includes("user not found")) {
          clearAuthTokens();
          setToken("");
          toast.error("Session expired. Please login again.");
          navigate("/login", { state: { from: "/place-order" } });
          return;
        }
      }

      if (loyRes.data.success && loyRes.data.loyalty) {
        setLoyaltyData(loyRes.data.loyalty);
      }
      const rewardsRes = await axios.get(`${backendUrl}/api/marketing-cards/customer/rewards`, { headers: { token } });
      if (rewardsRes.data.success) {
        const rewards = rewardsRes.data.rewards || [];
        setClaimedCardRewards(rewards);
        setSelectedCardRewardId((currentId) => currentId || rewards.find(
          (reward) => ["DISCOUNT", "VOUCHER"].includes(reward.benefit?.benefitType)
        )?.cardId || "");
      }
    } catch (err) {
      console.error("Error fetching user profile & loyalty:", err);
    } finally {
      setLoadingProfile(false);
    }
  };

  useEffect(() => {
    if (!comboBundlePurchase?.comboBundleId) {
      setComboBundleData(null);
      return undefined;
    }

    let cancelled = false;
    const fetchComboBundle = async () => {
      try {
        setComboBundleLoadError("");
        const response = await axios.get(
          `${backendUrl}/api/combo-bundles/${encodeURIComponent(comboBundlePurchase.comboBundleId)}`,
          { params: { categoryId: comboBundlePurchase.categoryId || undefined, status: "ACTIVE" } }
        );
        const comboBundle = response.data.success ? response.data.comboBundle : null;
        if (!comboBundle || !Array.isArray(comboBundle.products) || comboBundle.products.length === 0) {
          throw new Error(response.data.message || "This combo bundle is no longer available for checkout.");
        }
        if (!cancelled) setComboBundleData(comboBundle);
      } catch (error) {
        if (!cancelled) {
          setComboBundleData(null);
          setComboBundleLoadError(error.response?.data?.message || error.message || "Unable to load this combo bundle.");
        }
      }
    };

    fetchComboBundle();
    return () => { cancelled = true; };
  }, [backendUrl, comboBundlePurchase?.comboBundleId, comboBundlePurchase?.categoryId]);

  useEffect(() => {
    if (!token) {
      toast.info("Please sign in or create an account to proceed with checkout");
      navigate("/login", { state: { from: "/place-order" } });
      return;
    }
    if (platformFeatures) fetchUserProfile();
  }, [token, platformFeatures]);

  useEffect(() => {
    if (hasComboBundle || cartPricingItems.length === 0) {
      setLocationPriceResult({
        key: checkoutPriceKey,
        status: "idle",
        quote: null,
        error: "",
      });
      return undefined;
    }

    if (!formData.province?.trim() || !formData.district?.trim()) {
      setLocationPriceResult({
        key: checkoutPriceKey,
        status: "error",
        quote: null,
        error: "Select a province and district to verify checkout pricing.",
      });
      return undefined;
    }

    let cancelled = false;
    setLocationPriceResult({
      key: checkoutPriceKey,
      status: "loading",
      quote: null,
      error: "",
    });
    axios.post(`${backendUrl}/api/product/resolve-prices`, {
      items: cartPricingItems,
      province: formData.province,
      district: formData.district,
      ncmBranch: formData.city || formData.ncmBranch || "",
    }).then((response) => {
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to resolve the delivery-location price");
      if (!cancelled) {
        setLocationPriceResult({
          key: checkoutPriceKey,
          status: "ready",
          quote: response.data,
          error: "",
        });
      }
    }).catch((error) => {
      if (!cancelled) {
        console.error("Failed to verify checkout pricing:", error);
        setLocationPriceResult({
          key: checkoutPriceKey,
          status: "error",
          quote: null,
          error: error.response?.data?.message || "Could not reach the server to verify checkout pricing.",
        });
      }
    });

    return () => { cancelled = true; };
  }, [
    backendUrl,
    cartPricingItems,
    checkoutPriceKey,
    formData.city,
    formData.district,
    formData.ncmBranch,
    formData.province,
    hasComboBundle,
    locationPriceRetry,
  ]);

  // Recalculate fee & loyalty rewards whenever district, province, shippingConfig or loyalty changes
  useEffect(() => {
    let isCancelled = false;
    const fetchQuote = async () => {
      if (!formData.province || !formData.district || shippingQuoteItems.length === 0) {
        setShippingQuoteResult({
          key: shippingQuoteKey,
          status: "idle",
          error: "",
          stockShortages: [],
          quote: null,
        });
        return;
      }

      setShippingQuoteResult({
        key: shippingQuoteKey,
        status: "loading",
        error: "",
        stockShortages: [],
        quote: null,
      });

      try {
        const quote = await calculateShippingRate(
          formData.district,
          formData.province,
          orderSubtotal,
          shippingQuoteItems,
          formData.city || formData.ncmBranch || "",
          deliveryType
        );
        if (!quote?.probableDistributor && !quote?.splitShipment) {
          throw new Error("A distributor for this cart and delivery location could not be confirmed.");
        }
        if (quote?.splitShipment && (!Array.isArray(quote.shipments) || quote.shipments.length < 2)) {
          throw new Error("The split-shipment quote did not include at least two confirmed distributor hubs.");
        }
        if (!Number.isFinite(Number(quote.fee)) || Number(quote.fee) < 0) {
          throw new Error("The shipping quote returned an invalid delivery charge.");
        }
        if (!isCancelled) {
          setShippingQuoteResult({
            key: shippingQuoteKey,
            status: "ready",
            error: "",
            stockShortages: [],
            quote,
          });
        }
      } catch (error) {
        if (isCancelled) return;
        if (error.code !== "INSUFFICIENT_DISTRIBUTOR_STOCK") {
          console.error("Failed to fetch a distributor-based shipping quote:", error);
        }
        setShippingQuoteResult({
          key: shippingQuoteKey,
          status: "error",
          error: error.message || "Unable to calculate delivery for this address.",
          stockShortages: error.stockShortages || [],
          quote: null,
        });
      }
    };

    fetchQuote();

    return () => {
      isCancelled = true;
    };
  }, [shippingQuoteKey, shippingQuoteRetry, calculateShippingRate, deliveryType]);

  useEffect(() => {
    if ((rewardChoice === "LOYALTY" && !loyaltyRewardAvailable) ||
      (rewardChoice === "CARD" && checkoutCardRewards.length === 0)) {
      setRewardChoice("NONE");
    }
  }, [checkoutCardRewards.length, loyaltyRewardAvailable, rewardChoice]);

  useEffect(() => {
    if (shippingQuoteResult.key !== shippingQuoteKey || shippingQuoteResult.status !== "ready" || !shippingQuoteResult.quote) {
      setDynamicDeliveryFee(undefined);
      setShippingTierLabel("");
      setLoyaltyDiscountAmount(0);
      setLoyaltyDiscountLabel("");
      setLoyaltyGiftInfo(null);
      return;
    }

    const quote = shippingQuoteResult.quote;
    let fee = Number(quote.fee);
    let tierLabel = `${quote.label || "Standard Shipping"}${
      quote.splitShipment ? " · multiple packages" : ""
    }`;
    let discAmount = 0;
    let discLabel = "";
    let giftInfo = null;

    if (rewardChoice === "LOYALTY" && loyaltyRewardAvailable) {
      const act = loyaltyData.activeReward;
      const lvl = loyaltyData.currentLevel;
      const usageText = `Use ${act.currentUseIndex} of ${act.orderLimit}`;

      if (act.freeShipping) {
        fee = 0;
        tierLabel = `Free Delivery · ${lvl.name} (${usageText})`;
      }

      if (Number(act.discountAmount) > 0) {
        discAmount = Math.min(loyaltyRewardSubtotal, Number(act.discountAmount));
        const parts = [];
        if (act.freeShipping) parts.push("Free Delivery");
        parts.push(`Rs. ${discAmount} Off`);
        discLabel = `${lvl.name} · ${parts.join(" + ")} (${usageText})`;
      } else if (act.freeShipping) {
        discLabel = `${lvl.name} · Free Delivery (${usageText})`;
      }

      if (act.letterIncluded || act.customPerk) {
        giftInfo = {
          amount: 0,
          description: "",
          letterIncluded: Boolean(act.letterIncluded),
          customPerk: act.customPerk || "",
        };
      }
    }

    setShippingTierLabel(tierLabel);
    setDynamicDeliveryFee(fee);
    setLoyaltyDiscountAmount(discAmount);
    setLoyaltyDiscountLabel(discLabel);
    setLoyaltyGiftInfo(giftInfo);
  }, [shippingQuoteResult, shippingQuoteKey, orderSubtotal, rewardChoice, loyaltyData, loyaltyRewardAvailable, loyaltyRewardSubtotal]);

  const onChangeHandler = (event) => {
    const { name, value } = event.target;

    if (name === "province") {
      const nextDistrict = getDistrictsForProvince(locationLookups, value)[0] || "";
      setFormData((data) => ({ ...data, province: value, state: value, district: nextDistrict, city: "", ncmBranch: "" }));
      return;
    }

    if (name === "district") {
      setFormData((data) => ({ ...data, district: value, city: "", ncmBranch: "" }));
      return;
    }

    if (name === "phone") {
      setFormData((data) => ({ ...data, phone: value.replace(/[^0-9]/g, "") }));
      return;
    }

    // Keep the submitted branch synchronized with the live NCM selection.
    if (name === "city") {
      const branchInfo = ncmBranches.find((branch) => branch.name === value);
      setFormData((data) => ({
        ...data,
        city: value,
        ncmBranch: value,
        state: branchInfo?.province || data.state,
      }));
      return;
    }

    if (name === "street") {
      setFormData((data) => ({
        ...data,
        street: sanitizeInput(value, { stripAllHtml: true, trim: false }).slice(0, 255),
      }));
      return;
    }

    setFormData((data) => ({
      ...data,
      [name]: value,
    }));
  };

  const handleMapLocationSelect = (location) => {
    const province = locationLookups?.provinces?.find(
      (value) => normalizeMapLocationName(value) === normalizeMapLocationName(location.state)
    ) || formData.province;
    const districts = getDistrictsForProvince(locationLookups, province);
    const selectedDistrict = districts.find(
      (value) => normalizeMapLocationName(value) === normalizeMapLocationName(location.district)
    ) || (province === formData.province && districts.includes(formData.district)
      ? formData.district
      : "");
    const branches = getBranchesForLocation(locationLookups, province, selectedDistrict);
    const selectedBranch = branches.find(
      (branch) => normalizeMapLocationName(branch.name) === normalizeMapLocationName(location.city)
    )?.name || branches.find(
      (branch) => branch.name === formData.city
    )?.name || "";
    const street = sanitizeInput(
      location.addressSnippet || location.area || location.city || "",
      { stripAllHtml: true }
    ).slice(0, 255);
    const landmark = sanitizeInput(
      location.area || location.city || location.addressSnippet || "",
      { stripAllHtml: true }
    ).slice(0, 255);

    setSelectedSavedId(null);
    setFormData((prev) => ({
      ...prev,
      province,
      state: province,
      district: selectedDistrict,
      city: selectedBranch,
      ncmBranch: selectedBranch,
      street,
      landmark,
    }));
    toast.success("Map location added to your delivery address.");
  };

  // Select a saved address
  const handleSelectSavedAddress = (addr) => {
    setSelectedSavedId(addr.id);
    setFormData((prev) => ({
      ...prev,
      firstName: addr.firstName || prev.firstName,
      lastName: addr.lastName || prev.lastName,
      email: addr.email || prev.email,
      phone: addr.phone || prev.phone,
      street: addr.street || "",
      deliveryInstruction: addr.deliveryInstruction || "",
      landmark: addr.landmark || "",
      district: addr.district || "Kathmandu",
      city: addr.city || "",
      ncmBranch: addr.ncmBranch || addr.city || "",
      province: addr.province || addr.state || "Bagmati Province",
      state: addr.state || "Bagmati Province",
      country: "Nepal",
    }));
  };

  // Delete a saved address
  const handleDeleteSavedAddress = async (e, addressId) => {
    e.stopPropagation();
    try {
      const res = await axios.post(
        `${backendUrl}/api/user/address/delete`,
        { addressId },
        { headers: { token } }
      );
      if (res.data.success) {
        setSavedAddresses(res.data.addresses || []);
        if (selectedSavedId === addressId) {
          setSelectedSavedId(null);
        }
        toast.info("Saved address removed");
      }
    } catch (err) {
      toast.error(err.message);
    }
  };

  const onSubmitHandler = async (event) => {
    event.preventDefault();
    if (submittingRef.current) return;
    if (!token) {
      toast.error("Please login to place your order");
      navigate("/login");
      return;
    }

    if (shippingQuoteStatus !== "ready") {
      toast.error(shippingQuoteStatus === "error"
        ? shippingQuoteError || "Unable to verify shipping for this delivery location. Please retry."
        : "Confirming the distributor and shipping fee. Please wait.");
      return;
    }

    if (!comboBundleData && cartPricingItems.length > 0 && !hasCurrentLocationQuote) {
      toast.error(locationPriceStatus === "error"
        ? locationPriceError || "Unable to verify the price for this delivery location. Please retry before confirming."
        : "Verifying the delivery-location price. Please wait before confirming.");
      return;
    }

    // Validations
    if (!formData.firstName.trim() || !formData.lastName.trim()) {
      toast.error("Please provide first and last name");
      return;
    }
    if (formData.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(formData.email.trim())) {
      toast.error("Please provide a valid email address");
      return;
    }
    if (!isValidNepalMobileNumber(formData.phone)) {
      toast.error("Please provide a valid mobile number starting with 98 or 97");
      return;
    }
    const street = sanitizeInput(formData.street, { stripAllHtml: true });
    if (!street) {
      toast.error("Please enter your street address or neighborhood.");
      return;
    }
    if (street.length > 255) {
      toast.error("Street address must be 255 characters or fewer.");
      return;
    }
    if (!formData.province || !formData.district || !formData.city) {
      toast.error("Please select your province, district, and NCM delivery town");
      return;
    }
    if (!ncmBranches.some((branch) => branch.name.toLocaleLowerCase() === formData.city.toLocaleLowerCase())) {
      toast.error("Please select a valid NCM branch for this district");
      return;
    }
    if (rewardChoice === "CARD" && !selectedCardReward) {
      toast.error("Select an available card reward or choose another reward option.");
      return;
    }
    if (rewardChoice === "LOYALTY" && !loyaltyRewardAvailable) {
      toast.error("Your order must include a product in this loyalty reward's eligible tier.");
      return;
    }

    try {
      submittingRef.current = true;
      setSubmitting(true);
      let orderItems = [];
      if (comboBundleData) {
        if (!checkoutBundleVariant) {
          toast.error("The selected combo bundle size is no longer available for every included item.");
          return;
        }
        for (const [index, entry] of comboBundleData.products.entries()) {
          const product = entry.product;
          if (!product) continue;
          const itemInfo = structuredClone(product);
          itemInfo.size = checkoutBundleVariant.size;
          itemInfo.color = checkoutBundleVariant.productVariants[index]?.color || "";
          itemInfo.quantity = Number(comboBundlePurchase.quantity || 1);
          const maxStock = getMaxStock(itemInfo, itemInfo.size, itemInfo.color);
          if (maxStock < itemInfo.quantity) {
            toast.error("The selected combo bundle variant is no longer available for every included item.");
            return;
          }
          orderItems.push(itemInfo);
        }
      } else {
        for (const productId in cartItems) {
          for (const variantKey in cartItems[productId]) {
            if (cartItems[productId][variantKey] > 0) {
              const itemInfo = structuredClone(products.find((product) => product._id === productId));
              if (!itemInfo) continue;
              const [size, color] = variantKey.split("-");
              itemInfo.size = size;
              itemInfo.color = color || "";
              itemInfo.quantity = cartItems[productId][variantKey];
              const maxStock = getMaxStock(itemInfo, size, color);
              if (maxStock < itemInfo.quantity) {
                toast.error(`"${itemInfo.name}" (${size}/${color || "Default"}) exceeds available stock (${maxStock}). Please adjust your cart.`);
                return;
              }
              orderItems.push(itemInfo);
            }
          }
        }
      }

      if (orderItems.length === 0 || (comboBundlePurchase && !comboBundleData)) {
        toast.error(comboBundleLoadError || "Your cart is empty");
        return;
      }

      let orderData = {
        address: {
          ...formData,
          street,
          province: formData.province,
          district: formData.district,
          ncmBranch: formData.ncmBranch || formData.city,
          deliveryType: shippingQuoteResult.quote.deliveryType || deliveryType,
          deliveryInstruction: formData.deliveryInstruction.trim(),
          country: "Nepal",
        },
        items: orderItems,
        ...(comboBundleData && {
          comboBundle: {
            comboBundleId: comboBundleData.id,
            size: comboBundlePurchase.size,
            quantity: Number(comboBundlePurchase.quantity || 1),
          },
        }),
        deliveryFee: dynamicDeliveryFee,
        amount: roundOrderTotal(orderSubtotal + dynamicDeliveryFee - loyaltyDiscountAmount - cardRewardDiscountAmount),
        rewardChoice: rewardChoice || "NONE",
        ...(rewardChoice === "CARD" && { marketingCardId: selectedCardReward.cardId }),
      };

      switch (method) {
        case "cod": {
          const response = await axios.post(
            backendUrl + "/api/order/place",
            orderData,
            { headers: { token } }
          );

          if (response.data.success) {
            if (!comboBundleData) {
              setCartItems({});
              localStorage.removeItem("cartItems");
            }
            sessionStorage.removeItem("pendingComboBundlePurchase");
            if (getProductsData) {
              await getProductsData();
            }
            if (response.data.allocation?.status === "PENDING_ASSIGNMENT") {
              toast.warning(response.data.message || "Order placed, but distributor assignment is pending.");
            } else {
              toast.success(response.data.message || "Order placed and assigned successfully.");
            }
            navigate("/orders");
          } else {
            toast.error(response.data.message);
          }
          break;
        }
      }
    } catch (error) {
      console.log(error);
      toast.error(error.response?.data?.message || error.message);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <>
      <form
        onSubmit={onSubmitHandler}
        className="place-order-page flex flex-col lg:flex-row justify-between gap-8 pt-5 sm:pt-10 min-h-[80vh] border-t"
      >
        {/* --- Left Side: Delivery Address --- */}
        <div className="flex flex-col gap-4 w-full lg:max-w-[560px]">
          <div className="flex items-center justify-between flex-wrap gap-2 my-2">
            <div className="text-xl sm:text-2xl">
              <Title text1={"DELIVERY"} text2={"INFORMATION"} />
            </div>
            <button
              type="button"
              onClick={() => setIsMapOpen(true)}
              className="bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-semibold px-3.5 py-1.5 rounded-full flex items-center gap-1.5 shadow-sm transition-all active:scale-95"
            >
              <svg className="w-3.5 h-3.5 text-rose-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" />
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 11a3 3 0 11-6 0 3 3 0 016 0z" />
              </svg>
              <span>Choose on Map</span>
            </button>
          </div>

          {/* Saved Addresses Quick Selector */}
          {savedAddresses.length > 0 && (
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 mb-1">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-bold text-gray-700 uppercase tracking-wider flex items-center gap-1.5">
                  <svg className="w-3.5 h-3.5 text-black" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z" />
                  </svg>
                  Saved Addresses ({savedAddresses.length})
                </span>
                <span className="text-[10px] text-gray-400">Click to auto-fill</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {savedAddresses.map((addr) => {
                  const isSelected = selectedSavedId === addr.id;
                  return (
                    <div
                      key={addr.id}
                      onClick={() => handleSelectSavedAddress(addr)}
                      className={`relative p-2.5 rounded-lg border text-left cursor-pointer transition-all ${
                        isSelected
                          ? "bg-black text-white border-black shadow-sm"
                          : "bg-white text-gray-700 border-gray-200 hover:border-gray-400"
                      }`}
                    >
                      <div className="flex items-start justify-between">
                        <p className={`font-semibold text-xs ${isSelected ? "text-white" : "text-gray-900"}`}>
                          {addr.city}, {addr.state?.split(" ")[0]}
                        </p>
                        <button
                          type="button"
                          onClick={(e) => handleDeleteSavedAddress(e, addr.id)}
                          className={`p-0.5 rounded hover:bg-red-100 ${
                            isSelected ? "text-gray-300 hover:text-red-300" : "text-gray-400 hover:text-red-600"
                          }`}
                          title="Remove saved address"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
                          </svg>
                        </button>
                      </div>
                      <p className={`text-[11px] truncate mt-0.5 ${isSelected ? "text-gray-200" : "text-gray-500"}`}>
                        {addr.street}
                      </p>
                      {addr.landmark && (
                        <p className={`text-[10px] truncate ${isSelected ? "text-amber-200" : "text-amber-700"}`}>
                          Landmark: {addr.landmark}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Customer Name */}
          <div className="flex gap-3">
            <div className="w-1/2">
              <label className="block text-xs font-semibold text-gray-600 mb-1">First Name *</label>
              <input
                required
                onChange={onChangeHandler}
                name="firstName"
                value={formData.firstName}
                className="border border-gray-300 rounded-lg py-2 px-3.5 w-full text-sm focus:outline-none focus:border-black"
                type="text"
                placeholder="First name"
              />
            </div>
            <div className="w-1/2">
              <label className="block text-xs font-semibold text-gray-600 mb-1">Last Name *</label>
              <input
                required
                onChange={onChangeHandler}
                name="lastName"
                value={formData.lastName}
                className="border border-gray-300 rounded-lg py-2 px-3.5 w-full text-sm focus:outline-none focus:border-black"
                type="text"
                placeholder="Last name"
              />
            </div>
          </div>

          {/* Contact Email & Phone */}
          <div className="flex gap-3 flex-col sm:flex-row">
            <div className="flex-1">
              <label className="block text-xs font-semibold text-gray-600 mb-1">Email Address *</label>
              <input
                required
                onChange={onChangeHandler}
                name="email"
                value={formData.email}
                className="border border-gray-300 rounded-lg py-2 px-3.5 w-full text-sm focus:outline-none focus:border-black"
                type="email"
                placeholder="Email address"
              />
            </div>
            <div className="flex-1">
              <label className="block text-xs font-semibold text-gray-600 mb-1">Contact Phone *</label>
              <input
                required
                onChange={onChangeHandler}
                name="phone"
                value={formData.phone}
                className="border border-gray-300 rounded-lg py-2 px-3.5 w-full text-sm focus:outline-none focus:border-black"
                type="tel"
                placeholder="Phone (e.g. 9841234567)"
              />
            </div>
          </div>

          {/* Province, District, and NCM branch */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="flex-1">
              <label className="block text-xs font-semibold text-gray-600 mb-1">
                Province *
              </label>
              <select
                required
                name="province"
                value={formData.province}
                onChange={onChangeHandler}
                className="border border-gray-300 rounded-lg py-2 px-3 w-full text-sm bg-white focus:outline-none focus:border-black cursor-pointer"
              >
                {(locationLookups?.provinces || []).map((province) => (
                  <option key={province} value={province}>{province}</option>
                ))}
              </select>
            </div>

            <div className="flex-1">
              <label className="block text-xs font-semibold text-gray-600 mb-1">
                District *
              </label>
              <select
                required
                name="district"
                value={formData.district}
                onChange={onChangeHandler}
                className="border border-gray-300 rounded-lg py-2 px-3 w-full text-sm bg-white focus:outline-none focus:border-black cursor-pointer"
              >
                <option value="">Select district</option>
                {getDistrictsForProvince(locationLookups, formData.province).map((district) => (
                  <option key={district} value={district}>{district}</option>
                ))}
              </select>
            </div>

            <div className="flex-1">
              <label className="block text-xs font-semibold text-gray-600 mb-1">NCM Town / Branch *</label>
              <select
                required
                name="city"
                value={formData.city}
                onChange={onChangeHandler}
                disabled={loadingNcmBranches || ncmBranches.length === 0}
                className="border border-gray-300 rounded-lg py-2 px-3 w-full text-sm bg-white focus:outline-none focus:border-black cursor-pointer disabled:bg-gray-100"
              >
                <option value="">{loadingNcmBranches ? "Loading NCM branches..." : "Select NCM branch"}</option>
                {ncmBranches.map((branch) => <option key={branch.name} value={branch.name}>{branch.name}</option>)}
              </select>
              {!loadingNcmBranches && ncmBranches.length === 0 && (
                <p className="text-[10px] text-rose-600 mt-1">NCM has no branch listed for this district.</p>
              )}
            </div>
          </div>

          {/* Customer delivery address */}
          <div>
            <label className="block text-xs font-semibold text-gray-600 mb-1">Street Address / Neighborhood *</label>
            <input
              type="text"
              required
              maxLength={255}
              name="street"
              value={formData.street}
              onChange={onChangeHandler}
              className="border border-gray-300 rounded-lg py-2 px-3.5 w-full text-sm focus:outline-none focus:border-black"
              placeholder="Enter your street, neighborhood, or tole"
              autoComplete="street-address"
            />
          </div>

          {/* Precise nearest location */}
          <div>
            <label className="block text-xs font-semibold text-gray-600 mb-1">
              Nearest Location <span className="font-normal text-gray-400">(Optional)</span>
            </label>
            <input
              onChange={onChangeHandler}
              name="landmark"
              value={formData.landmark}
              className="border border-gray-300 rounded-lg py-2 px-3.5 w-full text-sm focus:outline-none focus:border-black"
              type="text"
              placeholder="Enter nearest location or landmark"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-600 mb-1">
              Delivery Instructions <span className="font-normal text-gray-400">(Optional)</span>
            </label>
            <textarea
              name="deliveryInstruction"
              value={formData.deliveryInstruction}
              onChange={onChangeHandler}
              rows={2}
              maxLength={500}
              placeholder="e.g. Call before delivery, leave with security, deliver after 5 PM"
              className="border border-gray-300 rounded-lg py-2 px-3.5 w-full text-sm resize-y focus:outline-none focus:border-black"
            />
            <p className="mt-1 text-[10px] text-gray-400">Shared with the delivery partner before dispatch.</p>
          </div>

        </div>

        {/* --- Right Side: Summary & Payment --- */}
        <div className="flex-1 lg:max-w-[420px] flex flex-col justify-between">
          <div>
            <div className="min-w-full">

              <section className="mb-4 border border-gray-200 bg-white p-4">
                <h2 className="text-xs font-bold uppercase tracking-[0.12em] text-gray-900">Items in this order</h2>
                {!comboBundleData && cartPricingItems.length > 0 && (
                  <p className={`mt-2 text-[11px] ${locationPriceStatus === "error" ? "text-rose-700" : "text-slate-500"}`}>
                    {locationPriceStatus === "loading" && "Verifying local stock and checkout prices…"}
                    {locationPriceStatus === "error" && (
                      <span>
                        {locationPriceError || "Price verification failed."}{" "}
                        <button
                          type="button"
                          className="font-semibold underline"
                          onClick={() => setLocationPriceRetry((retry) => retry + 1)}
                        >
                          Retry
                        </button>
                      </span>
                    )}
                    {hasCurrentLocationQuote && locationPricingStatusMessage}
                  </p>
                )}
                <div className="mt-3 divide-y divide-gray-100">
                  {comboBundleData ? (
                    <div className="flex justify-between gap-3 py-3 text-xs">
                      <div className="min-w-0">
                        <p className="font-semibold text-gray-900">{comboBundleData.name}</p>
                        <p className="mt-0.5 text-[10px] font-semibold uppercase text-gray-500">{comboBundleData.category?.name || "Combo Bundle"}</p>
                        <p className="mt-1 text-[10px] text-gray-600">Size {comboBundlePurchase.size} · Qty {comboBundlePurchase.quantity}</p>
                        <ul className="mt-2 space-y-0.5 text-[10px] text-gray-600">
                          {(comboBundleData.products || []).map((entry, index) => (
                            <li key={entry.productId}>{entry.product?.name} · {checkoutBundleVariant?.productVariants[index]?.color || "Unavailable"}</li>
                          ))}
                        </ul>
                      </div>
                      <p className="shrink-0 font-bold text-gray-900">Rs. {orderSubtotal.toLocaleString()}</p>
                    </div>
                  ) : checkoutReviewItems.map((entry, index) => {
                    const categoryNames = Array.isArray(entry.product.categories)
                      ? entry.product.categories.join(", ")
                      : String(entry.product.category || "").replace(/[\[\]"]+/g, "");
                    return (
                      <div key={`${entry.product._id || entry.product.id}-${entry.size}-${entry.color}-${index}`} className="flex justify-between gap-3 py-3 text-xs">
                        <div className="min-w-0">
                          <p className="font-semibold text-gray-900">{entry.product.name}</p>
                          <p className="mt-0.5 text-[10px] font-semibold uppercase text-gray-500">{categoryNames || "Uncategorized"}</p>
                          <p className="mt-1 text-[10px] text-gray-600">Size {entry.size}{entry.color ? ` · ${entry.color}` : ""} · Qty {entry.quantity}</p>
                          {entry.discountSource === "LOCATION" && <p className="mt-1 text-[10px] font-semibold text-emerald-700">{entry.locationDiscountPercentage}% place-wise discount · price locked at checkout</p>}
                        </div>
                        <p className="shrink-0 font-bold text-gray-900">Rs. {entry.lineTotal.toLocaleString()}</p>
                      </div>
                    );
                  })}
                </div>
              </section>

              {claimedCardRewards.some((reward) => ["DISCOUNT", "VOUCHER"].includes(reward.benefit?.benefitType)) &&
                checkoutCardRewards.length === 0 && (
                  <p className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                    Your claimed card discount or voucher does not match this order's product tier, minimum amount, or delivery area.
                  </p>
                )}

              {(checkoutCardRewards.length > 0 || loyaltyRewardAvailable) && (
                <section className="mb-4 rounded-2xl border border-orange-200 bg-white p-4 shadow-sm">
                  <div className="mb-3">
                    <h3 className="text-sm font-bold text-gray-900">Offers Available</h3>
                    <p className="mt-1 text-xs text-gray-500">Choose one offer for this order. Card and VIP rewards cannot be combined.</p>
                  </div>
                  <div className="space-y-2">
                    {checkoutCardRewards.length > 0 && (
                      <label className={`block rounded-xl border p-3 cursor-pointer transition-colors ${rewardChoice === "CARD" ? "border-orange-500 bg-orange-50" : "border-gray-200 hover:border-orange-300"}`}>
                        <span className="flex items-start gap-2.5">
                          <input
                            type="radio"
                            name="checkoutReward"
                            value="CARD"
                            checked={rewardChoice === "CARD"}
                            onChange={() => setRewardChoice("CARD")}
                            className="mt-0.5 accent-orange-600"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block text-xs font-bold text-gray-900">Marketing Card Reward</span>
                            <span className="mt-0.5 block text-[11px] text-gray-600">
                              {selectedCardReward?.benefit?.name || "Select a claimed reward"} · {
                                selectedCardReward?.benefit?.benefitType === "VOUCHER"
                                  ? `Rs ${selectedCardReward.benefit.value} off`
                                  : `${selectedCardReward?.benefit?.value}% off`
                              }{selectedCardReward?.benefit?.benefitType === "DISCOUNT" && selectedCardReward.benefit.maxDiscountAmount
                                ? ` (up to Rs ${selectedCardReward.benefit.maxDiscountAmount})`
                                : ""} · {selectedCardReward?.benefit?.productTier === "ALL" || !selectedCardReward?.benefit?.productTier
                                  ? "All tiers"
                                  : `${selectedCardReward.benefit.productTier} tier`}
                            </span>
                          </span>
                          {rewardChoice === "CARD" && <span className="text-xs font-bold text-orange-700">Selected</span>}
                        </span>
                        {selectedCardReward?.rewardExpiresAt && (
                          <span className="ml-6 mt-1 block text-[11px] text-rose-700">
                            Use by {formatMarketingCardExpiry(new Date(selectedCardReward.rewardExpiresAt))}
                          </span>
                        )}
                        {checkoutCardRewards.length > 1 && (
                          <select
                            value={selectedCardReward?.cardId || ""}
                            onChange={(event) => {
                              setSelectedCardRewardId(event.target.value);
                              setRewardChoice("CARD");
                            }}
                            onClick={(event) => event.stopPropagation()}
                            className="ml-6 mt-2 w-[calc(100%-1.5rem)] rounded-lg border border-gray-300 bg-white px-2.5 py-2 text-xs"
                            aria-label="Choose a marketing card reward"
                          >
                            {checkoutCardRewards.map((reward) => (
                              <option key={reward.cardId} value={reward.cardId}>
                                {reward.benefit.name} — {
                                  reward.benefit.benefitType === "VOUCHER"
                                    ? `Rs ${reward.benefit.value} off`
                                    : `${reward.benefit.value}% off${reward.benefit.maxDiscountAmount ? ` (up to Rs ${reward.benefit.maxDiscountAmount})` : ""}`
                                } · {reward.benefit.productTier === "ALL" || !reward.benefit.productTier
                                  ? "All tiers"
                                  : `${reward.benefit.productTier} tier`}
                              </option>
                            ))}
                          </select>
                        )}
                      </label>
                    )}
                    {loyaltyRewardAvailable && (
                      <label className={`flex items-start gap-2.5 rounded-xl border p-3 cursor-pointer transition-colors ${rewardChoice === "LOYALTY" ? "border-amber-500 bg-amber-50" : "border-gray-200 hover:border-amber-300"}`}>
                        <input
                          type="radio"
                          name="checkoutReward"
                          value="LOYALTY"
                          checked={rewardChoice === "LOYALTY"}
                          onChange={() => setRewardChoice("LOYALTY")}
                          className="mt-0.5 accent-amber-600"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block text-xs font-bold text-gray-900">VIP Loyalty Reward</span>
                          <span className="mt-0.5 block text-[11px] text-gray-600">
                            {loyaltyData.activeReward.title} · {loyaltyData.currentLevel?.name}
                          </span>
                          <span className="mt-1 block text-[11px] text-gray-500">
                            Eligible product tier: {loyaltyRewardProductTier === "ALL" ? "All tiers" : `${loyaltyRewardProductTier} tier`}
                          </span>
                          {Number(loyaltyData.activeReward.giftAmount) > 0 && (
                            <span className="mt-1 block text-[11px] text-gray-600">
                              Includes a gift valued exactly Rs. {loyaltyData.activeReward.giftAmount}. If assigned distributors cannot fulfill it, the order proceeds and the gift is carried forward.
                            </span>
                          )}
                        </span>
                        {rewardChoice === "LOYALTY" && <span className="text-xs font-bold text-amber-700">Selected</span>}
                      </label>
                    )}
                    <label className={`flex items-start gap-2.5 rounded-xl border p-3 cursor-pointer transition-colors ${rewardChoice === "NONE" ? "border-gray-500 bg-gray-50" : "border-gray-200 hover:border-gray-400"}`}>
                      <input
                        type="radio"
                        name="checkoutReward"
                        value="NONE"
                        checked={rewardChoice === "NONE"}
                        onChange={() => setRewardChoice("NONE")}
                        className="mt-0.5 accent-gray-700"
                      />
                      <span className="text-xs font-bold text-gray-900">No reward</span>
                    </label>
                  </div>
                </section>
              )}

              {/* ===== VIP LOYALTY REWARD BANNER ===== */}
              {rewardChoice === "LOYALTY" && loyaltyData?.activeReward?.isEligible && (
                <div className="mb-4 rounded-2xl overflow-hidden border border-amber-300 shadow-sm">
                  {/* Banner Header */}
                  <div
                    className="px-4 py-2.5 flex items-center gap-2.5"
                    style={{
                      background: `linear-gradient(135deg, #1a1a2e 0%, ${loyaltyData.currentLevel?.color || "#F59E0B"} 100%)`,
                    }}
                  >
                    <div className="w-7 h-7 rounded-full bg-white/20 flex items-center justify-center text-xs font-bold text-white">

                      VIP
                    </div>
                    <div className="flex-1">
                      <p className="text-white font-bold text-xs tracking-wide">
                        VIP REWARD APPLIED — {loyaltyData.currentLevel?.name}
                      </p>
                      <p className="text-white/70 text-[11px]">
                        {loyaltyData.activeReward.title} · Use {loyaltyData.activeReward.currentUseIndex} of {loyaltyData.activeReward.orderLimit}
                      </p>
                    </div>
                    <span className="text-[10px] font-bold bg-amber-400 text-amber-950 px-2 py-0.5 rounded-full">
                      ACTIVE
                    </span>
                  </div>

                  {/* Perk Pills */}
                  <div className="bg-amber-50 px-4 py-3 flex flex-col gap-2">
                    {/* Free Delivery Perk */}
                    {loyaltyData.activeReward.freeShipping && (
                      <div className="flex items-center gap-2 text-xs">
                        <span className="w-5 h-5 rounded-full bg-emerald-100 text-emerald-800 flex items-center justify-center text-[10px] font-bold flex-shrink-0">✓</span>
                        <div className="flex-1">
                          <span className="font-bold text-emerald-800">Free Delivery</span>
                          <span className="text-emerald-600 ml-1 font-semibold">— courier fee waived on this order</span>
                        </div>
                        <span className="font-black text-emerald-700 text-sm">FREE</span>
                      </div>
                    )}

                    {/* Price Discount Perk */}
                    {Number(loyaltyData.activeReward.discountAmount) > 0 && (
                      <div className="flex items-center gap-2 text-xs">
                        <span className="w-5 h-5 rounded-full bg-rose-100 text-rose-800 flex items-center justify-center text-[10px] font-bold flex-shrink-0">%</span>
                        <div className="flex-1">
                          <span className="font-bold text-rose-800">Price Discount</span>
                          <span className="text-rose-600 ml-1">— deducted from your total</span>
                        </div>
                        <span className="font-black text-rose-700 text-sm">- Rs. {Math.min(orderSubtotal, Number(loyaltyData.activeReward.discountAmount))}</span>
                      </div>
                    )}

                    {/* Handwritten Letter */}
                    {platformFeatures?.lettersEnabled && loyaltyData.activeReward.letterIncluded && (
                      <div className="flex items-center gap-2 text-xs">
                        <span className="w-5 h-5 rounded-full bg-violet-100 text-violet-800 flex items-center justify-center text-[10px] font-bold flex-shrink-0">✉</span>
                        <span className="font-bold text-violet-800">Handwritten Thank-You Letter</span>
                        <span className="text-violet-600 ml-auto text-[10px] font-semibold">Included</span>
                      </div>
                    )}

                    {/* Custom VIP Perk */}
                    {loyaltyData.activeReward.customPerk && (
                      <div className="flex items-center gap-2 text-xs">
                        <span className="w-5 h-5 rounded-full bg-amber-100 text-amber-800 flex items-center justify-center text-[10px] font-bold flex-shrink-0">★</span>
                        <span className="font-bold text-amber-800">{loyaltyData.activeReward.customPerk}</span>
                      </div>
                    )}

                    {/* Remaining Uses Notice */}
                    <div className="mt-1 pt-2 border-t border-amber-200 flex items-center justify-between">
                      <p className="text-[10px] text-amber-700 font-semibold">
                        ⏳ {loyaltyData.activeReward.remainingUses - 1 > 0
                          ? `${loyaltyData.activeReward.remainingUses - 1} more reward order(s) remaining after this`
                          : `This is your last reward order for this level`
                        }
                      </p>
                      <span className="text-[10px] font-bold text-amber-900 bg-amber-200 px-1.5 py-0.5 rounded">
                        {loyaltyData.activeReward.currentUseIndex}/{loyaltyData.activeReward.orderLimit}
                      </span>
                    </div>
                  </div>
                </div>
              )}
              {/* ===== END VIP BANNER ===== */}

              {shippingQuoteStatus === "loading" && (
                <div role="status" className="mb-3 flex items-center gap-2 border border-status-info-border bg-status-info-bg px-3.5 py-3 text-xs text-status-info-text">
                  <span className="h-4 w-4 animate-spin rounded-full border-2 border-status-info-text/30 border-t-status-info-text" aria-hidden="true" />
                  <span>Calculating delivery options and charge for this address…</span>
                </div>
              )}
              {shippingQuoteStatus === "error" && (
                <div role="alert" className="mb-3 border border-status-error-border bg-status-error-bg px-3.5 py-3 text-xs text-status-error-text">
                  <span>{shippingQuoteError}</span>
                  {shippingStockShortages.length > 0 && (
                    <ul className="mt-2 list-disc space-y-1 pl-5">
                      {shippingStockShortages.flatMap((hub) =>
                        hub.shortages.map((shortage) => {
                            const product = products.find((item) =>
                              String(item._id || item.id) === String(shortage.productId)
                            );
                            return (
                              <li key={`${hub.distributor}-${shortage.productId}-${shortage.size}-${shortage.color}`}>
                                {product?.name || "An item"} ({shortage.size} / {shortage.color || "Default"}): {shortage.availableQuantity} of {shortage.requiredQuantity} available.
                              </li>
                            );
                          })
                      )}
                    </ul>
                  )}
                  <button
                    type="button"
                    onClick={() => setShippingQuoteRetry((retry) => retry + 1)}
                    className="ml-2 min-h-11 px-2 font-semibold underline underline-offset-2"
                  >
                    Retry
                  </button>
                </div>
              )}

              {shippingQuoteStatus === "ready" && shippingQuoteResult.quote?.deliveryOptionsAvailable && (
                <fieldset className="mb-3 rounded-xl border border-gray-200 bg-white p-3.5">
                  <legend className="px-1 text-xs font-bold text-gray-900">Choose delivery method</legend>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {(shippingQuoteResult.quote.deliveryOptions || []).map((option) => (
                      <label
                        key={option.type}
                        className={`flex min-h-12 cursor-pointer items-center gap-2 rounded-lg border p-3 text-xs ${
                          deliveryType === option.type
                            ? "border-emerald-600 bg-emerald-50"
                            : "border-gray-200 hover:border-emerald-300"
                        }`}
                      >
                        <input
                          type="radio"
                          name="deliveryType"
                          value={option.type}
                          checked={deliveryType === option.type}
                          onChange={() => setDeliveryType(option.type)}
                          className="accent-emerald-700"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block font-bold text-gray-900">{option.label}</span>
                          <span className="block text-[10px] text-gray-600">
                            {option.type === "Door2Branch"
                              ? "Collect your parcel from the NCM destination branch."
                              : "NCM delivers your parcel to the delivery address."}
                          </span>
                        </span>
                        <span className="shrink-0 font-bold text-gray-900">
                          {Number(option.fee) === 0 ? "FREE" : `Rs. ${Number(option.fee).toLocaleString()}`}
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}

              {/* Dynamic Shipping Rate Badge (only shown when NOT a loyalty free delivery) */}
              {shippingQuoteStatus === "ready" && shippingTierLabel && (rewardChoice !== "LOYALTY" || !loyaltyData?.activeReward?.isEligible) && (
                <div className={`mb-3 flex items-center gap-2 border px-3.5 py-3 text-xs font-semibold ${
                  dynamicDeliveryFee === 0
                    ? "border-status-success-border bg-status-success-bg text-status-success-text"
                    : "border-status-info-border bg-status-info-bg text-status-info-text"
                }`}>
                  <div>
                    <p className="text-[10px] font-bold uppercase tracking-[0.12em] opacity-75">Delivery confirmed</p>
                    <p>{shippingTierLabel}</p>
                  </div>
                  <span className="ml-auto shrink-0 font-bold tabular-nums">
                    {dynamicDeliveryFee === 0 ? "FREE" : `Rs. ${Number(dynamicDeliveryFee).toLocaleString()}`}
                  </span>
                </div>
              )}
              <CartTotal
                subtotalOverride={orderSubtotal}
                requireQuotedFee
                deliveryFee={dynamicDeliveryFee}
                shippingLabel={shippingTierLabel}
                loyaltyDiscount={rewardChoice === "LOYALTY" ? loyaltyDiscountAmount : 0}
                loyaltyLabel={loyaltyDiscountLabel}
                loyaltyGift={rewardChoice === "LOYALTY" ? loyaltyGiftInfo : null}
                cardDiscount={cardRewardDiscountAmount}
                cardRewardLabel={selectedCardReward?.benefit?.name}
              />
            </div>

            {/* Delivery Destination Badge */}
            <div className="mt-6 p-3.5 bg-gray-50 border border-gray-200 rounded-xl text-xs text-gray-600 space-y-1">
              <div className="flex items-center gap-1.5 font-semibold text-gray-900">
                <svg className="w-4 h-4 text-black" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M5.05 4.05a7 7 0 119.9 9.9L10 18.9l-4.95-4.95a7 7 0 010-9.9zM10 11a2 2 0 100-4 2 2 0 000 4z" clipRule="evenodd" />
                </svg>
                <span>Delivery To: {formData.city ? `${formData.city}, ` : ""}{formData.district}, {formData.province}</span>
              </div>
              <p className="text-[11px] text-gray-500 pl-5">
                {formData.street ? formData.street : "Street address pending"} {formData.landmark && `(Near ${formData.landmark})`}
              </p>
            </div>

            <div className="mt-8">
              <Title text1={"PAYMENT"} text2={"METHOD"} />

              {/* Payment Method Selection */}
              <div className="flex gap-3 flex-col mt-3">
                <div
                  onClick={() => setMethod("cod")}
                  className="flex items-center gap-3 border p-3 rounded-xl cursor-pointer bg-white hover:border-black transition-colors"
                >
                  <p
                    className={`min-w-4 h-4 border-2 rounded-full flex items-center justify-center ${
                      method === "cod" ? "border-black bg-black" : "border-gray-300"
                    }`}
                  >
                    {method === "cod" && <span className="w-1.5 h-1.5 bg-white rounded-full"></span>}
                  </p>
                  <div>
                    <p className="text-gray-900 text-sm font-semibold">
                      CASH ON DELIVERY (COD)
                    </p>
                    <p className="text-[11px] text-gray-500">Pay safely upon delivery at your doorstep</p>
                  </div>
                </div>
              </div>

              <div className="w-full text-end mt-8">
                <button
                  type="submit"
                  disabled={submitting || shippingQuoteStatus !== "ready"}
                  className="flex min-h-12 w-full items-center justify-center gap-2 bg-[var(--ink)] px-8 py-3.5 text-sm font-semibold uppercase tracking-[0.12em] text-white shadow-card transition-colors hover:bg-[var(--accent)] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto sm:px-12"
                >
                  {submitting && (
                    <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                  )}
                  <span>PLACE ORDER NOW</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </form>

      <NepalMapModal
        isOpen={isMapOpen}
        onClose={() => setIsMapOpen(false)}
        onLocationSelect={handleMapLocationSelect}
        initialCity={formData.city || formData.ncmBranch || formData.district}
      />
    </>
  );
};

export default PlaceOrder;
