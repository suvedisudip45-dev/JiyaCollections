import React, { useEffect, useState, useCallback } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import axios from "axios";
import { toast } from "react-toastify";
import {
  ArrowLeft,
  Package,
  Truck,
  CheckCircle,
  Clock,
  MapPin,
  FileText,
  Printer,
  Weight,
  Layers,
  AlertCircle,
  ShieldCheck,
  User,
  Phone,
  Gift,
  HeartHandshake,
  CreditCard,
  CheckSquare,
  Square,
  Sparkles,
  RefreshCw,
  Camera,
  Trash2,
} from "lucide-react";
import { useManufacturer } from "../context/ManufacturerContext";
import StatusBadge from "../components/StatusBadge";
import FulfillmentProgressStepper from "../components/FulfillmentProgressStepper";
import FulfillmentChecklistModal from "../components/FulfillmentChecklistModal";
import { getSerializedUnitCodesByItems } from "../utils/serializedUnitCodes";

const QRCodeScannerModal = React.lazy(() => import("../components/QRCodeScannerModal"));

const parseBoolean = (value) => {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1;
  return ["true", "1", "yes", "y"].includes(String(value || "").trim().toLowerCase());
};

const isCampaignCardAttachable = (card) => {
  const campaign = card?.campaign;
  const now = Date.now();
  return campaign?.status === "ACTIVE" &&
    (!campaign.endsAt || new Date(campaign.endsAt).getTime() >= now) &&
    (!campaign.cardExpiresAt || new Date(campaign.cardExpiresAt).getTime() >= now);
};

const OrderDetail = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const { token, backendUrl, currency, manufacturer, distributor, activeWorkspace, platformFeatures, storefrontBranding } = useManufacturer();
  const loyaltyEnabled = Boolean(platformFeatures?.loyaltyEnabled);
  const marketingCardsEnabled = Boolean(platformFeatures?.marketingCardsEnabled);
  const lettersEnabled = Boolean(platformFeatures?.lettersEnabled);
  const isDistributor = activeWorkspace === "DISTRIBUTOR";
  const [assignment, setAssignment] = useState(null);
  const [loading, setLoading] = useState(true);
  const [packageWeight, setPackageWeight] = useState("");
  const [packageDimensions, setPackageDimensions] = useState("");
  const [packagingNotes, setPackagingNotes] = useState("");
  const [productType, setProductType] = useState("");
  const [productDescription, setProductDescription] = useState("");
  const [packageType, setPackageType] = useState("Box");
  const [isFragile, setIsFragile] = useState(false);
  const [deliveryInstruction, setDeliveryInstruction] = useState("");
  const [deliveryChoiceState, setDeliveryChoiceState] = useState({ assignmentId: null, value: "NCM" });
  const [actionLoading, setActionLoading] = useState(false);
  const [selfDeliveryReturnConfirmed, setSelfDeliveryReturnConfirmed] = useState(false);
  const [selfDeliveryReturnReason, setSelfDeliveryReturnReason] = useState("");
  const [storyLetter, setStoryLetter] = useState(null);
  const [marketingCard, setMarketingCard] = useState(null);
  const [hasAvailableMarketingCard, setHasAvailableMarketingCard] = useState(null);
  const [marketingCardLoading, setMarketingCardLoading] = useState(false);
  const [checklistModalOpen, setChecklistModalOpen] = useState(false);
  const [giftOptions, setGiftOptions] = useState(null);
  const [giftOptionsLoading, setGiftOptionsLoading] = useState(false);
  const [giftOptionsError, setGiftOptionsError] = useState("");
  const [orderScanProgress, setOrderScanProgress] = useState(null);
  const [orderScanError, setOrderScanError] = useState("");
  const [orderScanCode, setOrderScanCode] = useState("");
  const [orderScanBusy, setOrderScanBusy] = useState(false);
  const [orderQrScannerOpen, setOrderQrScannerOpen] = useState(false);

  // Pre-Dispatch Packaging Checklist State
  const [checklist, setChecklist] = useState({
    productVerified: false,
    sizeColorVerified: false,
    stitchingVerified: false,
    brandingVerified: false,
    qualityVerified: false,
    customerLetterIncluded: false,
    addressVerified: false,
    packagingMaterialsVerified: false,
    loyaltyGift: false,
    catalogGiftIncluded: false,
    thankYouLetter: false,
    additionalLetter: false,
    marketingCard: false,
    marketingCardId: "",
    qualityCheck: false,
  });

  const fetchOrderScanProgress = useCallback(async (assignmentId) => {
    const response = await axios.get(
      `${backendUrl}/api/distributor/warehouse/order-scans/ORDER_PICK/${encodeURIComponent(assignmentId)}`,
      { headers: { token } },
    );
    setOrderScanProgress(response.data.progress);
    setOrderScanError("");
    return response.data.progress;
  }, [backendUrl, token]);

  const fetchAssignment = useCallback(async (silent = false) => {
    if (!token) return;
    if (!silent) setLoading(true);
    try {
      const assignmentPath = isDistributor
        ? `/api/order-assignment/distributor/${id}`
        : `/api/order-assignment/${id}`;
      const res = await axios.get(`${backendUrl}${assignmentPath}`, {
        headers: { token },
      });
      if (res.data.success) {
        const found = res.data.assignment || null;
        if (found) {
          const notes = (() => {
            if (!found.notes) return {};
            try {
              return JSON.parse(found.notes);
            } catch {
              return {};
            }
          })();
          const order = found.order;
          const itemsList = Array.isArray(order?.items) ? order.items : [];
          const fallbackItem = itemsList[0] || null;
          setAssignment(found);
          if (
            isDistributor &&
            order?.orderType !== "DIRECT_DISTRIBUTOR" &&
            ["letter_ready", "checklist_complete", "packed", "package_details_complete"].includes(String(found.status || "").toLowerCase())
          ) {
            try {
              await fetchOrderScanProgress(found.id);
            } catch (scanError) {
              setOrderScanProgress(null);
              setOrderScanError(scanError.response?.data?.message || "Could not load required QR scan progress.");
            }
          } else {
            setOrderScanProgress(null);
            setOrderScanError("");
          }
          setPackageWeight(notes.packageWeight || found.packageWeight || "");
          setPackageDimensions(notes.packageDimensions || found.packageDimensions || "");
          setPackagingNotes(notes.packagingNotes || found.packagingNotes || "");
          setProductType(notes.productType || fallbackItem?.productType || fallbackItem?.category || "");
          const savedDescription = String(notes.productDescription || "").trim();
          const fallbackDescription = String(fallbackItem?.name || "").trim();
          setProductDescription(
            savedDescription.length > 0 && savedDescription.length <= 50
              ? savedDescription
              : fallbackDescription.length > 0 && fallbackDescription.length <= 50
                ? fallbackDescription
                : "Clothing item"
          );
          setPackageType(notes.packageType || "Box");
          setIsFragile(parseBoolean(notes.isFragile));
          setDeliveryInstruction(
            notes.deliveryInstruction ||
            notes.instruction ||
            found.deliveryInstruction ||
            order?.address?.deliveryInstruction ||
            order?.address?.orderNotes ||
            ""
          );

          if (notes.packagingChecklist) {
            setChecklist({
              productVerified: Boolean(notes.packagingChecklist.productVerified),
              sizeColorVerified: Boolean(notes.packagingChecklist.sizeColorVerified),
              stitchingVerified: Boolean(notes.packagingChecklist.stitchingVerified),
              brandingVerified: Boolean(notes.packagingChecklist.brandingVerified),
              qualityVerified: Boolean(notes.packagingChecklist.qualityVerified),
              customerLetterIncluded: Boolean(notes.packagingChecklist.customerLetterIncluded || notes.packagingChecklist.thankYouLetter),
              addressVerified: Boolean(notes.packagingChecklist.addressVerified),
              packagingMaterialsVerified: Boolean(notes.packagingChecklist.packagingMaterialsVerified),
              loyaltyGift: Boolean(notes.packagingChecklist.loyaltyGift),
              catalogGiftIncluded: Boolean(notes.packagingChecklist.catalogGiftIncluded),
              thankYouLetter: Boolean(notes.packagingChecklist.thankYouLetter),
              additionalLetter: Boolean(notes.packagingChecklist.additionalLetter),
              marketingCard: Boolean(notes.packagingChecklist.marketingCard),
              marketingCardId: notes.packagingChecklist.marketingCardId || "",
              qualityCheck: Boolean(notes.packagingChecklist.qualityCheck),
            });
          }
        } else {
          if (!silent) {
            toast.error("Assignment not found");
            navigate("/orders");
          }
        }
      }
    } catch {
      if (!silent) toast.error("Failed to load assignment details");
    } finally {
      if (!silent) setLoading(false);
    }
  }, [id, token, backendUrl, navigate, isDistributor, fetchOrderScanProgress]);

  const fetchStoryLetterStatus = useCallback(async () => {
    if (!isDistributor || !lettersEnabled) {
      setStoryLetter(null);
      return;
    }
    if (!token || !assignment?.order?.id) return;
    try {
      const res = await axios.get(`${backendUrl}/api/personalized-letter/${assignment.order.id}`, { headers: { token } });
      if (res.data.success) {
        setStoryLetter(res.data.data || null);
      }
    } catch (error) {
      setStoryLetter(null);
    }
  }, [assignment?.order?.id, backendUrl, isDistributor, lettersEnabled, token]);

  const fetchMarketingCardStatus = useCallback(async () => {
    if (!token || !assignment?.order?.id || !marketingCardsEnabled) {
      setMarketingCard(null);
      setHasAvailableMarketingCard(false);
      return;
    }
    if (!isDistributor) {
      setMarketingCard(null);
      setHasAvailableMarketingCard(false);
      return;
    }
    try {
      const res = await axios.get(`${backendUrl}/api/marketing-cards/distributor/cards?status=all`, { headers: { token } });
      const cards = res.data.cards || [];
      const linked = cards.find((card) => card.orderLink?.orderId === assignment.order.id);
      const available = cards.some((card) =>
        card.physicalStatus === "AVAILABLE" && isCampaignCardAttachable(card)
      );
      setHasAvailableMarketingCard(available);
      if (!linked || (
        linked.physicalStatus === "ATTACHED" && isCampaignCardAttachable(linked)
      )) {
        setMarketingCard(linked || null);
        return;
      }

      if (!available) {
        setMarketingCard(null);
        return;
      }

      try {
        const replacement = await axios.post(
          `${backendUrl}/api/marketing-cards/distributor/orders/${assignment.order.id}/attach`,
          {},
          { headers: { token } }
        );
        if (!replacement.data.success) throw new Error(replacement.data.message || "Unable to attach a replacement marketing card.");
        setMarketingCard(replacement.data.card);
        toast.info("The previous campaign card is no longer valid. A card from an active campaign was attached.");
      } catch (error) {
        setMarketingCard(null);
        if (error.response?.data?.code === "MARKETING_CARD_NOT_ELIGIBLE") {
          setHasAvailableMarketingCard(false);
          toast.info("No active marketing card is available at this hub. This order can proceed without one.");
        } else {
          toast.warning(error.response?.data?.message || error.message || "Unable to attach a replacement marketing card.");
        }
      }
    } catch (error) {
      setMarketingCard(null);
      setHasAvailableMarketingCard(null);
    }
  }, [assignment?.order?.id, backendUrl, isDistributor, marketingCardsEnabled, token]);

  const fetchGiftOptions = useCallback(async () => {
    const orderId = assignment?.order?.id;
    if (!token || !orderId) return;
    if (!isDistributor) {
      setGiftOptions(null);
      return;
    }
    setGiftOptionsLoading(true);
    setGiftOptionsError("");
    try {
      const response = await axios.get(`${backendUrl}/api/distributor/gifts/order-options/${orderId}`, { headers: { token } });
      if (!response.data.success) throw new Error(response.data.message || "Unable to load eligible gifts.");
      setGiftOptions(response.data);
    } catch (error) {
      setGiftOptions(null);
      setGiftOptionsError(error.response?.data?.message || error.message || "Unable to load eligible gifts.");
      toast.error(error.response?.data?.message || error.message || "Unable to load eligible gifts.");
    } finally {
      setGiftOptionsLoading(false);
    }
  }, [assignment?.order?.id, backendUrl, isDistributor, token]);

  useEffect(() => {
    fetchAssignment();
    fetchStoryLetterStatus();
  }, [fetchAssignment, fetchStoryLetterStatus]);

  useEffect(() => {
    if (!assignment?.delivery?.ncmOrderId || ["DELIVERED", "RETURN_REQUESTED"].includes(assignment.delivery.state)) return undefined;
    const interval = setInterval(() => fetchAssignment(true), 30000);
    return () => clearInterval(interval);
  }, [assignment?.delivery?.ncmOrderId, assignment?.delivery?.state, fetchAssignment]);

  useEffect(() => {
    fetchMarketingCardStatus();
  }, [fetchMarketingCardStatus]);

  const validateChecklist = () => {
    const benefits = assignment?.order?.fulfillmentBenefits || {};
    const hasHandwrittenLetter = lettersEnabled && Boolean(benefits.handwrittenCard);

    if (assignment?.order?.assignedGift && !checklist.catalogGiftIncluded) {
      toast.warning(`Please verify the assigned gift (${assignment.order.assignedGift.name}) is packed.`);
      return false;
    }
    if (hasHandwrittenLetter && !checklist.thankYouLetter) {
      toast.warning("Please verify that the Handwritten Thank-You Letter is enclosed as requested for this tier.");
      return false;
    }
    if (
      marketingCardsEnabled &&
      checklist.marketingCard &&
      (!isDistributor || hasAvailableMarketingCard || marketingCard) &&
      !checklist.marketingCardId.trim()
    ) {
      toast.warning("Please enter the Marketing Partner Card ID.");
      return false;
    }
    const cardRequiredForThisOrder = marketingCardsEnabled &&
      assignment?.order?.marketingCardRequired !== false &&
      (!isDistributor || hasAvailableMarketingCard || Boolean(marketingCard));
    if (cardRequiredForThisOrder && !marketingCard) {
      toast.warning("Attach a received marketing card before packing this order.");
      return false;
    }
    return true;
  };

  const handleAttachMarketingCard = async () => {
    if (!marketingCardsEnabled || !assignment?.order?.id || marketingCardLoading) return;
    setMarketingCardLoading(true);
    try {
      const res = await axios.post(
        `${backendUrl}/api/marketing-cards/distributor/orders/${assignment.order.id}/attach`,
        { refresh: Boolean(marketingCard) },
        { headers: { token } },
      );
      if (!res.data.success) throw new Error(res.data.message);
      setMarketingCard(res.data.card);
      setChecklist((previous) => ({ ...previous, marketingCard: true, marketingCardId: res.data.card?.card?.cardCode || res.data.card?.cardCode || "attached" }));
      toast.success(marketingCard ? "Marketing card refreshed." : "Marketing card attached to this order.");
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to attach a marketing card.");
    } finally {
      setMarketingCardLoading(false);
    }
  };

  const toggleChecklistField = (field) => {
    if (isDispatchLocked) return;
    setChecklist((previous) => ({ ...previous, [field]: !previous[field] }));
  };

  const handleStatusChange = async (newStatus, extraData = {}) => {
    if (newStatus === "packed" || newStatus === "ready_for_pickup") {
      if (!validateChecklist()) return;
    }
    setActionLoading(true);
    try {
      const res = await axios.put(
        `${backendUrl}/api/order-assignment/status/${id}`,
        {
          status: newStatus,
          ...extraData,
          packageWeight,
          packageDimensions,
          packagingNotes,
          productType,
          productDescription,
          packageType,
          isFragile,
          deliveryInstruction,
          packagingChecklist: {
            ...checklist,
            ...extraData.packagingChecklist,
            verifiedAt: new Date().toISOString(),
          },
        },
        { headers: { token } }
      );
      if (res.data.success) {
        toast.success(`Order marked as ${newStatus}`);
        fetchAssignment();
      }
    } catch (err) {
      toast.error(err.response?.data?.message || "Failed to update status");
      if (err.response?.data?.code === "MARKETING_CARD_REATTACH_REQUIRED") {
        await fetchMarketingCardStatus();
      }
    } finally {
      setActionLoading(false);
    }
  };

  const handleOrderPickScan = async (scanCode) => {
    const code = String(scanCode || "").trim();
    if (!code || !assignment || orderScanBusy) return;
    setOrderScanBusy(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/distributor/warehouse/order-scans`,
        {
          action: "SCAN",
          contextType: "ORDER_PICK",
          contextId: assignment.id,
          scanCode: code,
          idempotencyKey: globalThis.crypto?.randomUUID?.() || `pick-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        },
        { headers: { token } },
      );
      setOrderScanProgress(response.data.progress);
      setOrderScanError("");
      setOrderScanCode("");
      toast.success(`${response.data.progress.scannedQuantity}/${response.data.progress.expectedQuantity} order units scanned.`);
    } catch (error) {
      const message = error.response?.data?.message || "Could not record this order item scan.";
      setOrderScanError(message);
      toast.error(message);
    } finally {
      setOrderScanBusy(false);
    }
  };

  const handleUndoOrderPickScan = async (scanId) => {
    if (!assignment || orderScanBusy) return;
    setOrderScanBusy(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/distributor/warehouse/order-scans`,
        {
          action: "UNDO",
          contextType: "ORDER_PICK",
          contextId: assignment.id,
          scanId,
        },
        { headers: { token } },
      );
      setOrderScanProgress(response.data.progress);
      setOrderScanError("");
    } catch (error) {
      const message = error.response?.data?.message || "Could not remove this scan.";
      setOrderScanError(message);
      toast.error(message);
    } finally {
      setOrderScanBusy(false);
    }
  };

  const openFinalChecklist = () => {
    if (isDistributor && !orderScanProgress?.complete) {
      toast.warning("Scan every required order unit before opening the final packing checklist.");
      return;
    }
    setGiftOptions(null);
    fetchGiftOptions();
    setChecklistModalOpen(true);
  };

  const handleMarkReadyForPickup = async () => {
    if (!validateChecklist()) return;
    setActionLoading(true);
    try {
      if (isDistributor) {
        const response = await axios.post(
          `${backendUrl}/api/distributor/orders/${id}/hold`,
          {
            deliveryType: selfDeliveryAvailable && deliveryChoice === "SELF_DELIVERY" ? "SELF_DELIVERY" : "NCM",
          },
          { headers: { token } }
        );
        if (!response.data.success) throw new Error(response.data.message || "Could not place order on hold.");
        toast.success(response.data.message || "Order placed on hold for delivery.");
        await fetchAssignment();
        return;
      }

      const res = await axios.post(
        `${backendUrl}/api/delivery-job/ready-for-pickup/${id}`,
        {
          deliveryType: "NCM",
          packagingNotes,
          packageWeight,
          packageDimensions,
          productType,
          productDescription,
          packageType,
          isFragile,
          deliveryInstruction,
          packagingChecklist: {
            ...checklist,
            verifiedAt: new Date().toISOString(),
          },
        },
        { headers: { token } }
      );
      if (res.data.success) {
        toast.success("NCM courier booking submitted successfully.");
        await fetchAssignment();
      }
    } catch (err) {
      const fallbackMessage = err.response?.data?.message || "Failed to book courier with delivery partner.";
      toast.error(fallbackMessage);
    } finally {
      setActionLoading(false);
    }
  };

  const switchDistributorDeliveryMethod = async (deliveryType, returnToHub = false) => {
    if (!isDistributor || actionLoading) return;
    setActionLoading(true);
    try {
      const response = deliveryType === "SELF_DELIVERY"
        ? await axios.post(
            `${backendUrl}/api/distributor/orders/${id}/self-delivery`,
            {},
            { headers: { token } },
          )
        : await axios.post(
            `${backendUrl}/api/distributor/orders/${id}/hold`,
            {
              deliveryType: "NCM",
              ...(returnToHub ? {
                confirmReturnedToHub: selfDeliveryReturnConfirmed,
                returnReason: selfDeliveryReturnReason.trim(),
              } : {}),
            },
            { headers: { token } },
          );
      if (!response.data?.success) throw new Error(response.data?.message || "Delivery method could not be changed.");
      toast.success(response.data.message || "Delivery method updated.");
      setSelfDeliveryReturnConfirmed(false);
      setSelfDeliveryReturnReason("");
      await fetchAssignment();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Delivery method could not be changed.");
    } finally {
      setActionLoading(false);
    }
  };

  const submitSelfDeliveryReturnToHub = async (event) => {
    event.preventDefault();
    if (!selfDeliveryReturnConfirmed || selfDeliveryReturnReason.trim().length < 10) return;
    await switchDistributorDeliveryMethod("NCM", true);
  };

  const handleAccept = async () => {
    setActionLoading(true);
    try {
      const res = await axios.post(
        `${backendUrl}/api/order-assignment/accept/${id}`,
        {},
        { headers: { token } }
      );
      if (res.data.success) {
        toast.success("Order accepted!");
        fetchAssignment();
      }
    } catch (err) {
      toast.error(err.response?.data?.message || "Failed to accept");
    } finally {
      setActionLoading(false);
    }
  };

  const handleReject = async () => {
    const reason = window.prompt("Why are you rejecting this production assignment?", "No capacity");
    if (reason === null) return;

    setActionLoading(true);
    try {
      const res = await axios.post(
        `${backendUrl}/api/order-assignment/reject/${id}`,
        { reason: reason.trim() || "No capacity" },
        { headers: { token } }
      );
      if (res.data.success) {
        toast.info("Assignment rejected. The order has been returned for admin reassignment.");
        navigate("/orders");
      } else {
        toast.error(res.data.message || "Unable to reject assignment");
      }
    } catch (err) {
      toast.error(err.response?.data?.message || "Unable to reject assignment");
    } finally {
      setActionLoading(false);
    }
  };

  const handlePrintPersonalizedLetter = async () => {
    const orderId = assignment?.order?.id || id;
    if (!orderId) {
      toast.error("Order not available for personalized letter print.");
      return;
    }

    setActionLoading(true);
    try {
      const stableIdempotencyKey = `story-letter-${orderId}-${storyLetter?.letter?.id || "draft"}`;
      const res = await axios.post(
        `${backendUrl}/api/personalized-letter/${orderId}/print`,
        { idempotencyKey: stableIdempotencyKey },
        { headers: { token } }
      );

      if (res.data.success && res.data.data?.renderedHtml) {
        const printWindow = window.open("", "_blank", "width=900,height=1100");
        if (printWindow) {
          const printDocument = res.data.data.renderedHtml.includes("<html")
            ? res.data.data.renderedHtml
            : `<!doctype html><html lang="ne"><head><meta charset="UTF-8" /><title>Personalized Story Letter</title><style>@import url("https://fonts.googleapis.com/css2?family=Noto+Sans+Devanagari:wght@400;500;600;700&display=swap"); @page { size: A4; margin: 18mm; } body { margin:0; font-family:"Noto Sans Devanagari","Noto Sans Nepali","Mangal","Arial",sans-serif; color:#111827; } .letter-wrapper { max-width: 760px; margin: 0 auto; padding: 24px; } .letter-inner { white-space: pre-wrap; line-height:1.75; font-size:14px; word-break: break-word; } </style></head><body><div class="letter-wrapper"><div class="letter-inner">${res.data.data.renderedHtml}</div></div></body></html>`;

          printWindow.document.write(printDocument);
          printWindow.document.close();
          printWindow.focus();
          setTimeout(() => printWindow.print(), 400);
        }
        setStoryLetter(res.data.data);
        setChecklist((prev) => ({ ...prev, customerLetterIncluded: true, thankYouLetter: true }));
        toast.success("Personalized letter is ready to print.");
        return;
      }

      if (res.data.success) {
        toast.info(res.data.message || "Personalized letter is available.");
      } else {
        toast.error(res.data.message || "Unable to print personalized letter.");
      }
    } catch (err) {
      toast.error(err.response?.data?.message || "Failed to print personalized letter");
    } finally {
      setActionLoading(false);
    }
  };

  if (loading || !assignment) {
    return (
      <div className="p-12 text-center text-slate-400">
        <div className="w-6 h-6 border-2 border-emerald-500 border-t-transparent rounded-full animate-spin mx-auto mb-2" />
        <p className="text-xs">Loading order assignment...</p>
      </div>
    );
  }

  const order = assignment.order;
  const items = order?.items || [];
  const serializedUnitCodesByItem = getSerializedUnitCodesByItems(order?.serializedUnitSales, items);
  const savedAssignmentNotes = (() => {
    if (!assignment.notes) return {};
    if (typeof assignment.notes === "object") return assignment.notes;
    try {
      return JSON.parse(assignment.notes);
    } catch {
      return {};
    }
  })();
  const deliveryChoice = deliveryChoiceState.assignmentId === id
    ? deliveryChoiceState.value
    : savedAssignmentNotes.deliveryOnHold
      ? assignment.deliveryType
      : "NCM";
  const setDeliveryChoice = (value) => setDeliveryChoiceState({ assignmentId: id, value });
  const delivery = assignment.delivery || null;
  const benefits = order?.fulfillmentBenefits || {};
  const assignmentStatus = String(assignment.status || "").toLowerCase();
  const showSelfDeliveryTracking = isDistributor && String(assignment.deliveryType || "").toUpperCase() === "SELF_DELIVERY";
  const deliveryState = String(delivery?.state || "").toUpperCase();
  const isDispatchLocked = [
    "on_hold",
    "ready_for_pickup",
    "picked_up",
    "in_transit",
    "arrived_at_destination",
    "out_for_delivery",
    "delivered",
    "return_requested",
    "returned",
  ].includes(assignmentStatus) ||
    Boolean(
      delivery?.ncmOrderId ||
      delivery?.pickedUpAt ||
      delivery?.deliveredAt ||
      ["SUBMISSION_PENDING", "NCM_SUBMISSION_STARTED", "NCM_CREATED", "PICKUP_CONFIRMED", "PICKED_UP", "IN_TRANSIT", "ARRIVED_AT_DESTINATION", "OUT_FOR_DELIVERY", "DELIVERED"]
        .includes(deliveryState)
    );

  const pickupReadiness = (() => {
    const fulfillmentProfile = isDistributor ? distributor : manufacturer;
    const branch = (fulfillmentProfile?.ncmPickupBranch || "").trim();
    const address = (fulfillmentProfile?.pickupAddress || "").trim();
    const contactName = (fulfillmentProfile?.pickupContactName || "").trim();
    const contactPhone = (fulfillmentProfile?.pickupContactPhone || "").trim();
    const pickupWindow = (fulfillmentProfile?.pickupWindow || "").trim();

    const missingFields = [];
    if (!branch) missingFields.push("NCM pickup branch assignment");
    if (!address) missingFields.push("pickup address");
    if (!contactName) missingFields.push("contact name");
    if (!contactPhone) missingFields.push("contact phone");
    if (!pickupWindow) missingFields.push("pickup window");

    return {
      isReady: missingFields.length === 0,
      branch,
      missingFields,
    };
  })();

  // Delivery tracking steps definition
  const DELIVERY_STEPS = [
    { key: "ready_for_pickup",       label: "Courier Booked",           emoji: "📋" },
    { key: "picked_up",              label: "Picked Up" },
    { key: "in_transit",             label: "In Transit" },
    { key: "arrived_at_destination", label: "Arrived at Hub" },
    { key: "out_for_delivery",       label: "Out for Delivery" },
    { key: "delivered",              label: "Delivered" },
  ];
  const stepOrder = DELIVERY_STEPS.map((s) => s.key);
  const currentStepIdx = stepOrder.indexOf(assignment.status);

  const MANUFACTURER_WORKFLOW_STEPS = [
    { key: "assigned", label: "Accept order", description: "Confirm this assignment for your hub." },
    { key: "accepted", label: "Stitching & branding", description: "Complete tailoring, labels, and branding." },
    { key: "preparing", label: "Quality check", description: "Inspect the finished garment before letter preparation." },
    { key: "quality_check", label: lettersEnabled ? "Customer letter" : "Quality check", description: lettersEnabled ? "Print and include the compulsory customer letter." : "Confirm the quality check before packing." },
    { key: "letter_ready", label: "Final checklist", description: "Confirm every required item before packing." },
    { key: "checklist_complete", label: "Pack order", description: "Seal the verified order." },
    { key: "packed", label: "Package details", description: "Record weight, dimensions, type, and handling." },
    { key: "package_details_complete", label: "Call delivery partner", description: "Submit the completed parcel for pickup." },
  ];
  const DISTRIBUTOR_WORKFLOW_STEPS = [
    { key: "assigned", label: "Accept order", description: "Confirm this order for your distributor hub." },
    { key: "accepted", label: "Quality check", description: "Verify the received products, variants, and condition." },
    { key: "quality_check", label: lettersEnabled ? "Customer letter" : "Quality check", description: lettersEnabled ? "Print and include the customer’s required letter." : "Verify the received products, variants, and condition." },
    { key: "letter_ready", label: "Packing checklist", description: "Confirm the order contents, address, and parcel readiness." },
    { key: "checklist_complete", label: "Pack order", description: "Securely pack and seal the verified order." },
    { key: "packed", label: "Package details", description: "Enter parcel type and weight; description must be 50 characters or fewer." },
    { key: "package_details_complete", label: "Choose delivery", description: "Choose self-delivery when available or NCM pickup, then hold the packed order." },
    { key: "on_hold", label: "On hold", description: "This order is waiting in the selected delivery queue." },
  ];
  const WORKFLOW_STEPS = isDistributor ? DISTRIBUTOR_WORKFLOW_STEPS : MANUFACTURER_WORKFLOW_STEPS;
  const storedWorkflowStatus = assignment.status === "PENDING_ACCEPTANCE" ? "assigned" : String(assignment.status || "assigned").toLowerCase();
  const workflowStatus = isDistributor && storedWorkflowStatus === "preparing" ? "accepted" : storedWorkflowStatus;
  const matchedWorkflowIndex = WORKFLOW_STEPS.findIndex((step) => step.key === workflowStatus);
  const workflowIndex = matchedWorkflowIndex >= 0
    ? matchedWorkflowIndex
    : ["ready_for_pickup", "picked_up", "in_transit", "out_for_delivery", "delivered"].includes(workflowStatus)
      ? WORKFLOW_STEPS.length - (isDistributor ? 2 : 1)
      : 0;
  const DISTRIBUTOR_DELIVERY_STEPS = [
    { key: "ready_for_pickup", label: "Ready for pickup", description: "The order is ready for collection by the delivery partner." },
    { key: "picked_up", label: "Picked up", description: "The delivery partner has collected the order." },
    { key: "in_transit", label: "In transit", description: "The order is moving through the delivery network." },
    { key: "arrived_at_destination", label: "Arrived at destination", description: "The order has reached its destination hub." },
    { key: "out_for_delivery", label: "Out for delivery", description: "The order is with the delivery rider." },
    { key: "delivered", label: "Delivered", description: "The order has been delivered to the customer." },
  ];
  const DISTRIBUTOR_RETURN_STEPS = [
    { key: "return_requested", label: "Return requested", description: "A return has been requested for this order." },
    { key: "returned", label: "Returned", description: "The order has been returned." },
  ];
  const postDispatchStepIndex = isDistributor
    ? DISTRIBUTOR_DELIVERY_STEPS.findIndex((step) => step.key === workflowStatus)
    : -1;
  const returnStepIndex = isDistributor
    ? DISTRIBUTOR_RETURN_STEPS.findIndex((step) => step.key === workflowStatus)
    : -1;
  const progressSteps = postDispatchStepIndex >= 0
    ? [...WORKFLOW_STEPS, ...DISTRIBUTOR_DELIVERY_STEPS]
    : returnStepIndex >= 0
      ? [...WORKFLOW_STEPS, ...DISTRIBUTOR_DELIVERY_STEPS, ...DISTRIBUTOR_RETURN_STEPS.slice(0, returnStepIndex + 1)]
    : WORKFLOW_STEPS;
  const progressIndex = postDispatchStepIndex >= 0
    ? WORKFLOW_STEPS.length + postDispatchStepIndex
    : returnStepIndex >= 0
      ? WORKFLOW_STEPS.length + DISTRIBUTOR_DELIVERY_STEPS.length + returnStepIndex
      : workflowIndex;
  const selfDeliveryAvailable = Boolean(isDistributor && assignment.selfDeliveryAvailable);
  const requiresHubReturnConfirmation = isDistributor &&
    String(assignment.deliveryType || "").toUpperCase() === "SELF_DELIVERY" &&
    ["dispatched", "on_the_way", "out_for_delivery", "customer_not_found", "undelivered"].includes(assignmentStatus);
  const deliveryActionLabel = workflowStatus === "package_details_complete"
    ? isDistributor
      ? "Hold order"
      : "Book NCM delivery"
    : "Continue";
  const handleWorkflowNext = async () => {
    if (workflowStatus === "assigned") return handleAccept();
    if (isDistributor && workflowStatus === "accepted") return handleStatusChange("quality_check");
    if (workflowStatus === "accepted") return handleStatusChange("preparing", { stitchingBrandingCompleted: true });
    if (workflowStatus === "preparing") {
      setChecklist((prev) => ({ ...prev, qualityVerified: true }));
      return handleStatusChange("quality_check", { stitchingBrandingCompleted: true });
    }
    if (workflowStatus === "quality_check") {
      if (isDistributor && lettersEnabled && !storyLetter?.letter) return toast.warning("Print the compulsory customer letter before continuing.");
      const letterChecklist = isDistributor
        ? { ...checklist, ...(lettersEnabled ? { customerLetterIncluded: true, thankYouLetter: true } : {}) }
        : checklist;
      if (isDistributor && lettersEnabled) setChecklist((prev) => ({ ...prev, customerLetterIncluded: true, thankYouLetter: true }));
      return handleStatusChange("letter_ready", { packagingChecklist: letterChecklist });
    }
    if (workflowStatus === "letter_ready") {
      return openFinalChecklist();
    }
    if (workflowStatus === "checklist_complete") return handleStatusChange("packed");
    if (workflowStatus === "packed") return handleStatusChange("package_details_complete");
    if (workflowStatus === "package_details_complete") return handleMarkReadyForPickup();
  };

  const handleWorkflowPrevious = async () => {
    if (workflowIndex <= 0 || ["ready_for_pickup", "picked_up", "in_transit", "delivered"].includes(workflowStatus)) return;
    return handleStatusChange(WORKFLOW_STEPS[workflowIndex - 1].key);
  };

  const handleChecklistConfirm = async (confirmedChecklist) => {
    if (isDistributor && !orderScanProgress?.complete) {
      toast.warning("Scan every required order unit before confirming packing.");
      return;
    }
    const {
      billMedium,
      paperBillNumber,
      ...verifiedChecklist
    } = confirmedChecklist;
    setChecklist(verifiedChecklist);
    setChecklistModalOpen(false);
    await handleStatusChange("checklist_complete", {
      packagingChecklist: verifiedChecklist,
      ...(isDistributor ? { billMedium, paperBillNumber } : {}),
    });
  };

  return (
    <div className="mx-auto w-full min-w-0 max-w-5xl space-y-4 sm:space-y-6">
      {/* Top Breadcrumb & Actions */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <Link
          to={isDistributor && (workflowStatus === "on_hold" || assignment.deliveryType === "NCM") ? "/ncm" : "/orders"}
          className="inline-flex w-fit items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900"
        >
          <ArrowLeft className="w-4 h-4" />
          Back to Orders
        </Link>
        <div className="flex min-w-0 items-center justify-between gap-3 sm:justify-end">
          <h1 className="min-w-0 truncate font-mono text-sm font-semibold text-slate-800">
            Order #{order?.id || assignment.id}
          </h1>
          <StatusBadge status={assignment.status} />
        </div>
      </div>

      <FulfillmentProgressStepper
      steps={progressSteps}
      currentIndex={progressIndex}
        onPrevious={handleWorkflowPrevious}
        onNext={handleWorkflowNext}
        nextLabel={workflowStatus === "assigned" ? "Accept order" : isDistributor && workflowStatus === "accepted" ? "Confirm quality check" : workflowStatus === "accepted" ? "Start stitching & branding" : workflowStatus === "preparing" ? "Complete quality check" : workflowStatus === "quality_check" ? (isDistributor ? "Confirm letter included" : "Letter printed") : workflowStatus === "checklist_complete" ? "Mark packed" : workflowStatus === "packed" ? "Save package details" : workflowStatus === "package_details_complete" ? deliveryActionLabel : workflowStatus === "on_hold" ? "Waiting for batch dispatch" : "Continue"}
        nextDisabled={isDispatchLocked}
        previousDisabled={workflowIndex <= 0 || isDispatchLocked}
        busy={actionLoading}
      >
        {isDistributor && isDispatchLocked && (
          <div className="mb-4 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs font-semibold text-slate-700">
            This order is in the delivery queue or has been handed to the delivery partner. Its fulfillment details are read-only.
          </div>
        )}
        {marketingCardsEnabled && order?.marketingCardRequired !== false && (!isDistributor || hasAvailableMarketingCard || marketingCard) && (
          <div className={`rounded-2xl border px-4 py-4 ${marketingCard ? "border-emerald-200 bg-emerald-50" : "border-amber-200 bg-amber-50"}`}>
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-black uppercase tracking-wider text-slate-900">Marketing card required</p>
                <p className="mt-1 text-xs text-slate-600">Use one card from your confirmed inventory before packaging handoff.</p>
                {marketingCard && <p className="mt-2 font-mono text-xs font-bold text-emerald-800">Attached: {marketingCard.card?.cardCode || marketingCard.cardCode}</p>}
                {marketingCard?.card?.campaign?.name && <p className="mt-1 text-[11px] font-semibold text-emerald-800">Campaign: {marketingCard.card.campaign.name}</p>}
              </div>
              {!isDispatchLocked && <button type="button" onClick={handleAttachMarketingCard} disabled={marketingCardLoading} className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-slate-950 px-3 py-2 text-[11px] font-bold text-white disabled:opacity-50">{marketingCard && <RefreshCw className="h-3.5 w-3.5" />}{marketingCardLoading ? (marketingCard ? "Refreshing..." : "Attaching...") : marketingCard ? "Refresh card" : "Attach campaign card"}</button>}
            </div>
          </div>
        )}
        {marketingCardsEnabled && isDistributor && order?.marketingCardRequired !== false &&
          hasAvailableMarketingCard === false && !marketingCard && (
            <div className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700">
              No active marketing cards are available at this hub. This order can proceed without a card.
            </div>
          )}
        {lettersEnabled && isDistributor && workflowStatus === "quality_check" && (
          <button type="button" onClick={handlePrintPersonalizedLetter} disabled={actionLoading} className="w-full rounded-2xl border border-violet-200 bg-violet-50 px-4 py-4 text-left transition hover:border-violet-300 hover:bg-violet-100 disabled:opacity-50">
            <span className="flex items-center gap-2 text-sm font-black text-violet-900"><Printer className="h-4 w-4" /> Print compulsory customer letter</span>
            <span className="mt-1 block text-xs text-violet-700">Every customer receives a letter before the order can continue.</span>
          </button>
        )}
        {workflowStatus === "assigned" && (
          <button type="button" onClick={handleReject} disabled={actionLoading} className="mt-3 w-full rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-left text-xs font-bold text-rose-800 transition hover:border-rose-300 hover:bg-rose-100 disabled:opacity-50">
            {isDistributor ? "Reject order assignment" : "Reject production assignment"}
            <span className="mt-1 block text-[10px] font-normal text-rose-700">{isDistributor ? "Use this only when your hub cannot accept or fulfill the order." : "Use this only when your hub cannot produce or accept the order."}</span>
          </button>
        )}
        {workflowStatus === "letter_ready" && isDistributor && order?.orderType !== "DIRECT_DISTRIBUTOR" && (
          <section className="space-y-3 rounded-2xl border border-emerald-200 bg-emerald-50 p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h2 className="text-sm font-black text-emerald-950">Scan online order items while picking</h2>
                <p className="mt-1 text-[11px] text-emerald-900">Only this order&apos;s SKU variants and remaining quantities are accepted. Scanning records pick progress; it does not change stock or order status.</p>
              </div>
              <strong className="rounded-full bg-white px-3 py-1 text-xs text-emerald-900">
                {orderScanProgress?.scannedQuantity || 0}/{orderScanProgress?.expectedQuantity || 0} units
              </strong>
            </div>
            {orderScanError && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-2 text-xs text-rose-800">{orderScanError}</p>}
            {!orderScanProgress && !orderScanError && <p className="text-xs text-slate-600">Loading order scan requirements…</p>}
            {orderScanProgress && (
              <>
                <div className="space-y-1">
                  {orderScanProgress.lines.map((line) => (
                    <p key={line.inventorySkuId} className="flex justify-between gap-3 rounded-lg bg-white px-3 py-2 text-[11px] text-slate-700">
                      <span>{line.productName} · {line.size}/{line.color}</span>
                      <strong>{line.scannedQuantity}/{line.expectedQuantity}</strong>
                    </p>
                  ))}
                </div>
                <form onSubmit={(event) => {
                  event.preventDefault();
                  handleOrderPickScan(orderScanCode);
                }} className="flex flex-wrap gap-2">
                  <input
                    value={orderScanCode}
                    onChange={(event) => setOrderScanCode(event.target.value)}
                    disabled={orderScanBusy || orderScanProgress.complete}
                    placeholder="Scan QR or type/paste a SKU code"
                    className="min-w-0 flex-1 rounded-lg border border-emerald-200 bg-white px-3 py-2 text-xs disabled:opacity-60"
                  />
                  <button type="submit" disabled={orderScanBusy || orderScanProgress.complete || !orderScanCode.trim()} className="rounded-lg bg-emerald-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">
                    {orderScanBusy ? "Recording…" : "Record scan"}
                  </button>
                  <button type="button" onClick={() => setOrderQrScannerOpen(true)} disabled={orderScanBusy || orderScanProgress.complete} className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 bg-white px-3 py-2 text-xs font-bold text-emerald-900 disabled:opacity-50">
                    <Camera className="h-4 w-4" /> Camera
                  </button>
                </form>
                {orderScanProgress.scans.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {orderScanProgress.scans.map((scan) => {
                      const line = orderScanProgress.lines.find((item) => item.inventorySkuId === scan.inventorySkuId);
                      return (
                        <button key={scan.id} type="button" onClick={() => handleUndoOrderPickScan(scan.id)} disabled={orderScanBusy} className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-1 text-[10px] text-slate-700 disabled:opacity-50" title="Remove accidental scan">
                          {line?.size}/{line?.color} <Trash2 className="h-3 w-3 text-rose-600" />
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            )}
            <button type="button" onClick={openFinalChecklist} disabled={!orderScanProgress?.complete || actionLoading} className="rounded-lg bg-indigo-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">
              Open final packing checklist
            </button>
          </section>
        )}
        {workflowStatus === "letter_ready" && (!isDistributor || order?.orderType === "DIRECT_DISTRIBUTOR") && <button type="button" onClick={() => setChecklistModalOpen(true)} className="w-full rounded-2xl border border-indigo-200 bg-indigo-50 px-4 py-4 text-left text-xs font-semibold text-indigo-950 transition hover:border-indigo-300 hover:bg-indigo-100">Open the final checklist to verify every required item before packing.</button>}
        {workflowStatus === "package_details_complete" && isDistributor && (
          <div className="space-y-2.5">
            <p className="text-sm font-semibold text-slate-900">Delivery method</p>
            {selfDeliveryAvailable ? (
              <div className="grid gap-2 sm:grid-cols-2" role="group" aria-label="Delivery method">
                {[
                  {
                    value: "SELF_DELIVERY",
                    title: "Self delivery",
                    description: "Your hub delivers the order.",
                  },
                  {
                    value: "NCM",
                    title: "NCM delivery",
                    description: "Hold for courier pickup.",
                  },
                ].map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={deliveryChoice === option.value}
                    disabled={isDispatchLocked || actionLoading}
                    onClick={() => setDeliveryChoice(option.value)}
                    className={`rounded-lg border p-3 text-left transition disabled:cursor-not-allowed disabled:opacity-60 ${
                      deliveryChoice === option.value
                        ? "border-emerald-700 bg-emerald-50"
                        : "border-slate-200 bg-white hover:border-slate-300"
                    }`}
                  >
                    <span className="block text-sm font-semibold text-slate-900">{option.title}</span>
                    <span className="mt-0.5 block text-xs text-slate-600">{option.description}</span>
                  </button>
                ))}
              </div>
            ) : (
              <p className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-600">
                NCM delivery is required for this destination.
              </p>
            )}
          </div>
        )}
        {workflowStatus === "package_details_complete" && !isDistributor && <p className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-4 text-xs font-semibold text-emerald-900">Package details are complete. Continue to book delivery with NCM.</p>}
        {workflowStatus === "on_hold" && (
          <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-4 text-xs text-amber-950">
            <p className="font-bold">Order held for {assignment.deliveryType === "NCM" ? "NCM batch booking" : "self-delivery"}.</p>
            {assignment.deliveryType === "NCM" && selfDeliveryAvailable && (
              <button
                type="button"
                onClick={() => switchDistributorDeliveryMethod("SELF_DELIVERY")}
                disabled={actionLoading}
                className="mt-3 rounded-lg border border-emerald-300 bg-white px-3 py-2 font-semibold text-emerald-800 disabled:opacity-50"
              >
                {actionLoading ? "Switching..." : "Switch to self-delivery"}
              </button>
            )}
            {assignment.deliveryType === "SELF_DELIVERY" && (
              <button
                type="button"
                onClick={() => switchDistributorDeliveryMethod("NCM")}
                disabled={actionLoading}
                className="mt-3 rounded-lg border border-sky-300 bg-white px-3 py-2 font-semibold text-sky-800 disabled:opacity-50"
              >
                {actionLoading ? "Switching..." : "Switch to NCM"}
              </button>
            )}
            <Link
              to={assignment.deliveryType === "NCM" ? "/ncm" : "/distributor/deliveries"}
              className="mt-2 inline-flex font-bold underline underline-offset-2"
            >
              Open {assignment.deliveryType === "NCM" ? "NCM deliveries" : "self-delivery management"}
            </Link>
          </div>
        )}
        {workflowStatus === "ready_for_pickup" && isDistributor && assignment.deliveryType === "SELF_DELIVERY" && (
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-4 text-xs font-semibold text-emerald-900">
            <p>Self-delivery selected. Track and complete this order in Self-Delivery Management.</p>
            <button
              type="button"
              onClick={() => switchDistributorDeliveryMethod("NCM")}
              disabled={actionLoading}
              className="mt-3 rounded-lg border border-sky-300 bg-white px-3 py-2 text-sky-800 disabled:opacity-50"
            >
              {actionLoading ? "Switching..." : "Switch to NCM before dispatch"}
            </button>
          </div>
        )}
        {requiresHubReturnConfirmation && (
          <form onSubmit={submitSelfDeliveryReturnToHub} className="space-y-3 rounded-2xl border border-amber-300 bg-amber-50 px-4 py-4 text-xs text-amber-950">
            <div>
              <p className="font-bold">Switch dispatched parcel to NCM</p>
              <p className="mt-1">First physically return the parcel to your hub. NCM pickup is not created until you confirm the return below.</p>
            </div>
            <label className="flex items-start gap-2 font-semibold">
              <input
                type="checkbox"
                required
                checked={selfDeliveryReturnConfirmed}
                onChange={(event) => setSelfDeliveryReturnConfirmed(event.target.checked)}
                className="mt-0.5"
              />
              I confirm the parcel is back at this hub and ready for NCM pickup.
            </label>
            <textarea
              required
              minLength={10}
              maxLength={500}
              rows={2}
              value={selfDeliveryReturnReason}
              onChange={(event) => setSelfDeliveryReturnReason(event.target.value)}
              placeholder="Explain why the parcel was returned and needs NCM delivery."
              className="w-full rounded-lg border border-amber-200 bg-white p-3 text-slate-800"
            />
            <button
              type="submit"
              disabled={actionLoading || !selfDeliveryReturnConfirmed || selfDeliveryReturnReason.trim().length < 10}
              className="rounded-lg bg-amber-800 px-3 py-2 font-semibold text-white disabled:opacity-50"
            >
              {actionLoading ? "Confirming..." : "Confirm return & switch to NCM"}
            </button>
          </form>
        )}
      </FulfillmentProgressStepper>

      {/* Main Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left 2 Cols: Order & Packaging Specs */}
        <div className="lg:col-span-2 space-y-6">
          {/* Order Header Card */}
          <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-6">
            <div className="mb-4 flex flex-col gap-2 border-b border-slate-100 pb-3 sm:flex-row sm:items-center sm:justify-between">
              <h2 className="text-base font-semibold text-slate-900">Order items</h2>
              <p className="text-xs text-slate-500">
                Assigned {new Date(assignment.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
              </p>
            </div>

            {/* Items List */}
            <div className="space-y-3">
              {items.map((item, idx) => (
                <div
                  key={idx}
                  className="flex items-center justify-between gap-3 rounded-xl border border-slate-100 bg-slate-50 p-3"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    {item.image ? (
                      <img
                        src={item.image[0] || item.image}
                        alt={item.name}
                        className="h-12 w-12 shrink-0 rounded-lg border border-slate-200 object-cover"
                      />
                    ) : (
                      <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-slate-200 text-slate-400">
                        <Package className="w-6 h-6" />
                      </div>
                    )}
                    <div className="min-w-0">
                      <h4 className="truncate text-sm font-semibold text-slate-900">
                        {item.name || item.product?.name}
                      </h4>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
                        <span>Size {item.size || "Standard"}</span>
                        <span>Qty {item.quantity || 1}</span>
                      </div>
                      <p className="mt-1 break-all font-mono text-[10px] text-slate-500">
                        Product code: {item.productCode || item.skuCode || item.productId || item._id || item.id || "Unavailable"}
                      </p>
                      {(serializedUnitCodesByItem[idx] || []).length > 0 && (
                        <p className="mt-1 break-all font-mono text-[10px] text-slate-600">
                          Unit code(s): {(serializedUnitCodesByItem[idx] || []).join(", ")}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    <span className="block text-sm font-semibold text-slate-900">
                      {currency}
                      {((item.price || 0) * (item.quantity || 1)).toLocaleString()}
                    </span>
                    <span className="text-[10px] text-slate-400">
                      {currency}{item.price} each
                    </span>
                  </div>
                </div>
              ))}
            </div>

            {/* Order Financials Summary */}
            <div className="mt-4 flex flex-col gap-2 border-t border-slate-100 pt-4 text-xs sm:flex-row sm:items-center sm:justify-between">
              <span className="text-slate-500 font-medium">
                Payment Type: <strong className="text-slate-800">{order?.paymentMethod || "COD"}</strong>
              </span>
              <span className="text-sm font-black text-slate-900">
                Total Value: {currency}{order?.amount?.toLocaleString() || 0}
              </span>
            </div>

            {loyaltyEnabled && (benefits.loyaltyTier !== "Standard customer" || benefits.totalDiscount > 0 || benefits.giftDescription || benefits.handwrittenCard || benefits.customPerk) && (
              <div className="mt-4 rounded-xl border border-teal-200 bg-teal-50/60 p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-teal-900">Customer benefits &amp; packing instructions</h3>
                  {benefits.rewardUsage && <span className="text-[10px] font-semibold text-teal-700">{benefits.rewardUsage}</span>}
                </div>
                <p className="text-sm font-black text-slate-900">{benefits.loyaltyTier}</p>
                {benefits.rewardTitle && <p className="text-xs text-slate-700">{benefits.rewardTitle}</p>}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                  {benefits.totalDiscount > 0 && <div className="rounded-lg bg-white/70 border border-teal-100 p-2">Discount applied: <strong>{currency}{benefits.totalDiscount.toLocaleString()}</strong></div>}
                  {benefits.freeShipping && <div className="rounded-lg bg-white/70 border border-teal-100 p-2">Free delivery benefit applied</div>}
                  {benefits.giftDescription && <div className="rounded-lg bg-white/70 border border-teal-100 p-2">Gift: <strong>{benefits.giftDescription}</strong></div>}
                  {lettersEnabled && benefits.handwrittenCard && <div className="rounded-lg bg-amber-50 border border-amber-200 p-2 font-bold text-amber-900">Include a handwritten thank-you card</div>}
                  {benefits.customPerk && <div className="rounded-lg bg-white/70 border border-teal-100 p-2">Perk: <strong>{benefits.customPerk}</strong></div>}
                </div>
                {benefits.offerItems?.length > 0 && (
                  <div className="pt-2 border-t border-teal-100 text-[11px] text-slate-700">
                    <span className="font-bold">Product offers: </span>
                    {benefits.offerItems.map((offer) => `${offer.name} (${offer.discountPercentage}% off)`).join(", ")}
                  </div>
                )}
              </div>
            )}
          </div>

          {showSelfDeliveryTracking && (
            <section className="rounded-2xl border border-emerald-200 bg-white p-4 shadow-xs sm:p-5">
              <div className="mb-3 flex items-center gap-2">
                <Truck className="h-4 w-4 text-emerald-700" />
                <h2 className="text-sm font-bold text-slate-900">Self-delivery tracking</h2>
              </div>
              <ol className="space-y-2">
                {[
                  ["Assigned", assignment.assignedAt || assignment.createdAt],
                  ["Accepted by hub", assignment.acceptedAt],
                  ["Ready for pickup", assignment.readyAt],
                  ["Dispatched", assignment.dispatchedAt],
                  ["On the way", assignment.onTheWayAt],
                  ["Delivered", assignment.deliveredAt],
                  ["Returned to hub", assignment.returnedAt],
                ].map(([label, timestamp]) => (
                  <li key={label} className="flex items-center justify-between gap-3 rounded-lg bg-slate-50 px-3 py-2 text-xs">
                    <span className={`font-semibold ${timestamp ? "text-slate-800" : "text-slate-400"}`}>{label}</span>
                    <time className="text-right text-[11px] text-slate-500">
                      {timestamp ? new Date(timestamp).toLocaleString() : "Pending"}
                    </time>
                  </li>
                ))}
              </ol>
              <p className="mt-3 text-[10px] text-slate-500">
                Current status: <span className="font-semibold capitalize text-slate-700">{String(assignment.status || "unknown").replaceAll("_", " ")}</span>
              </p>
            </section>
          )}

          {/* Pre-Dispatch Packaging Verification Checklist Card */}
          <div className="hidden">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2 text-slate-900 font-bold text-sm">
                <ShieldCheck className="w-5 h-5 text-emerald-600" />
                <span>Pre-Dispatch Packaging Verification Checklist</span>
              </div>
              <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                Dispatch Verification
              </span>
            </div>
            <p className="text-xs text-slate-500">
              Dynamically fetched perks and physical inclusions to be added with this product before handover.
            </p>

            {/* Standard Order Banner if no special perks apply */}
            {loyaltyEnabled && !benefits.giftDescription && !(lettersEnabled && benefits.handwrittenCard) && !benefits.customPerk && (
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 flex items-center gap-2.5">
                <CheckCircle className="w-4 h-4 text-emerald-600 shrink-0" />
                <p className="text-[11px] text-slate-600">
                  <strong>Standard Package:</strong> No mandatory extra loyalty gifts or handwritten letters for this order.
                </p>
              </div>
            )}

            <div className="space-y-3 pt-1">
              <div className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-3 space-y-2">
                <p className="text-[10px] font-bold uppercase tracking-wider text-indigo-800">Required before packing</p>
                {[
                  ["productVerified", "Product and quantity verified"],
                  ["sizeColorVerified", "Size and color verified"],
                  ...(!isDistributor ? [
                    ["stitchingVerified", "Stitching completed and inspected"],
                    ["brandingVerified", "Branding, tags, and labels verified"],
                  ] : []),
                  ["qualityVerified", "Quality check passed"],
                  ...(lettersEnabled ? [["customerLetterIncluded", "Compulsory customer letter included"]] : []),
                  ["addressVerified", "Customer address and phone verified"],
                  ["packagingMaterialsVerified", "Packaging materials and seal verified"],
                ].map(([field, label]) => (
                  <label key={field} className="flex items-center gap-2 rounded-lg bg-white px-2.5 py-2 text-[11px] font-semibold text-slate-700 cursor-pointer">
                    <input type="checkbox" checked={Boolean(checklist[field])} disabled={isDispatchLocked} onChange={() => toggleChecklistField(field)} className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500" />
                    <span>{label}</span>
                  </label>
                ))}
              </div>

              {/* 1. Gifts from loyalty card — only shown if customer earned a gift */}
              {loyaltyEnabled && (benefits.giftDescription || (benefits.giftAmount && benefits.giftAmount > 0)) && (
                <div
                  onClick={() => !isDispatchLocked && setChecklist((prev) => ({ ...prev, loyaltyGift: !prev.loyaltyGift }))}
                  className={`p-3.5 rounded-2xl border transition-all select-none ${
                    isDispatchLocked ? "opacity-80 cursor-default" : "cursor-pointer"
                  } flex items-start gap-3.5 ${
                    checklist.loyaltyGift
                      ? "bg-emerald-50/70 border-emerald-300"
                      : "bg-slate-50 border-slate-200 hover:border-slate-300"
                  }`}
                >
                  <div className="mt-0.5 text-emerald-600 shrink-0">
                    {checklist.loyaltyGift ? (
                      <CheckSquare className="w-5 h-5 text-emerald-600 fill-emerald-100" />
                    ) : (
                      <Square className="w-5 h-5 text-slate-400" />
                    )}
                  </div>
                  <div className="flex-1">
                    <div className="flex items-center gap-2">
                      <Gift className="w-4 h-4 text-emerald-600" />
                      <span className="text-xs font-bold text-slate-900">
                        Gifts from Loyalty Card Included <span className="text-rose-500">*</span>
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      Loyalty card bonus gift, VIP reward, or promotional freebie added to parcel.
                    </p>
                    {benefits.giftDescription && (
                      <span className="inline-block mt-1 text-[10px] font-bold text-emerald-800 bg-emerald-100/70 px-2 py-0.5 rounded-md">
                        Required Item: {benefits.giftDescription}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {/* 2. Handwritten thank-you letter — only shown if requested for this tier */}
              {lettersEnabled && benefits.handwrittenCard && (
                <div
                  onClick={() => !isDispatchLocked && setChecklist((prev) => ({ ...prev, thankYouLetter: !prev.thankYouLetter }))}
                  className={`p-3.5 rounded-2xl border transition-all select-none ${
                    isDispatchLocked ? "opacity-80 cursor-default" : "cursor-pointer"
                  } flex items-start gap-3.5 ${
                    checklist.thankYouLetter
                      ? "bg-emerald-50/70 border-emerald-300"
                      : "bg-slate-50 border-slate-200 hover:border-slate-300"
                  }`}
                >
                  <div className="mt-0.5 text-emerald-600 shrink-0">
                    {checklist.thankYouLetter ? (
                      <CheckSquare className="w-5 h-5 text-emerald-600 fill-emerald-100" />
                    ) : (
                      <Square className="w-5 h-5 text-slate-400" />
                    )}
                  </div>
                  <div className="flex-1">
                    <div className="flex items-center gap-2">
                      <HeartHandshake className="w-4 h-4 text-rose-500" />
                      <span className="text-xs font-bold text-slate-900">
                        Handwritten Thank-You Letter <span className="text-rose-500">*</span>
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      Personalized, handwritten note on {storefrontBranding.storeName} brand paper enclosed inside the package.
                    </p>
                  </div>
                </div>
              )}

              {/* 3. Custom Perk Fulfilled if present */}
              {loyaltyEnabled && benefits.customPerk && (
                <div
                  onClick={() => !isDispatchLocked && setChecklist((prev) => ({ ...prev, customPerkIncluded: !prev.customPerkIncluded }))}
                  className={`p-3.5 rounded-2xl border transition-all select-none ${
                    isDispatchLocked ? "opacity-80 cursor-default" : "cursor-pointer"
                  } flex items-start gap-3.5 ${
                    checklist.customPerkIncluded
                      ? "bg-emerald-50/70 border-emerald-300"
                      : "bg-slate-50 border-slate-200 hover:border-slate-300"
                  }`}
                >
                  <div className="mt-0.5 text-emerald-600 shrink-0">
                    {checklist.customPerkIncluded ? (
                      <CheckSquare className="w-5 h-5 text-emerald-600 fill-emerald-100" />
                    ) : (
                      <Square className="w-5 h-5 text-slate-400" />
                    )}
                  </div>
                  <div className="flex-1">
                    <div className="flex items-center gap-2">
                      <Sparkles className="w-4 h-4 text-teal-600" />
                      <span className="text-xs font-bold text-slate-900">
                        Custom Perk Fulfilled: {benefits.customPerk}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {/* 4. Additional letter */}
              {lettersEnabled && (
                <div
                  onClick={() => !isDispatchLocked && setChecklist((prev) => ({ ...prev, additionalLetter: !prev.additionalLetter }))}
                  className={`p-3.5 rounded-2xl border transition-all select-none ${
                    isDispatchLocked ? "opacity-80 cursor-default" : "cursor-pointer"
                  } flex items-start gap-3.5 ${
                    checklist.additionalLetter
                      ? "bg-emerald-50/70 border-emerald-300"
                      : "bg-slate-50 border-slate-200 hover:border-slate-300"
                  }`}
                >
                  <div className="mt-0.5 text-emerald-600 shrink-0">
                    {checklist.additionalLetter ? (
                      <CheckSquare className="w-5 h-5 text-emerald-600 fill-emerald-100" />
                    ) : (
                      <Square className="w-5 h-5 text-slate-400" />
                    )}
                  </div>
                  <div className="flex-1">
                    <div className="flex items-center gap-2">
                      <FileText className="w-4 h-4 text-indigo-500" />
                      <span className="text-xs font-bold text-slate-900">Additional Letter</span>
                    </div>
                  </div>
                </div>
              )}

              {/* 5. Marketing partner card */}
              {marketingCardsEnabled && (
                <div
                  className={`p-3.5 rounded-2xl border transition-all space-y-3 ${
                    checklist.marketingCard
                      ? "bg-amber-50/50 border-amber-300"
                      : "bg-slate-50 border-slate-200"
                  }`}
                >
                  <div
                    onClick={() => !isDispatchLocked && setChecklist((prev) => ({ ...prev, marketingCard: !prev.marketingCard }))}
                    className={`flex items-start gap-3.5 select-none ${
                      isDispatchLocked ? "opacity-80 cursor-default" : "cursor-pointer"
                    }`}
                  >
                    <div className="mt-0.5 text-amber-600 shrink-0">
                      {checklist.marketingCard ? (
                        <CheckSquare className="w-5 h-5 text-amber-600 fill-amber-100" />
                      ) : (
                        <Square className="w-5 h-5 text-slate-400" />
                      )}
                    </div>
                    <div className="flex-1">
                      <div className="flex items-center gap-2">
                        <CreditCard className="w-4 h-4 text-amber-600" />
                        <span className="text-xs font-bold text-slate-900">Marketing Partner Card</span>
                      </div>
                    </div>
                  </div>

                  {checklist.marketingCard && (
                    <div className="pt-2 border-t border-amber-200/80 pl-8 space-y-1.5 animate-in fade-in duration-150">
                      <label className="block text-[11px] font-bold text-amber-900">
                        Marketing Partner Card ID <span className="text-rose-500">*</span>
                      </label>
                      <input
                        type="text"
                        placeholder="Enter Card ID"
                        value={checklist.marketingCardId}
                        disabled={isDispatchLocked}
                        onChange={(e) => setChecklist((prev) => ({ ...prev, marketingCardId: e.target.value }))}
                        className="w-full bg-white border border-amber-300 rounded-xl px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500 disabled:opacity-60"
                        required={checklist.marketingCard}
                      />
                    </div>
                  )}
                </div>
              )}

              {/* 6. Garment quality check & packaging seal */}
              <div
                onClick={() => !isDispatchLocked && setChecklist((prev) => ({ ...prev, qualityCheck: !prev.qualityCheck }))}
                className={`p-3.5 rounded-2xl border transition-all select-none ${
                  isDispatchLocked ? "opacity-80 cursor-default" : "cursor-pointer"
                } flex items-start gap-3.5 ${
                  checklist.qualityCheck
                    ? "bg-emerald-50/70 border-emerald-300"
                    : "bg-slate-50 border-slate-200 hover:border-slate-300"
                }`}
              >
                <div className="mt-0.5 text-emerald-600 shrink-0">
                  {checklist.qualityCheck ? (
                    <CheckSquare className="w-5 h-5 text-emerald-600 fill-emerald-100" />
                  ) : (
                    <Square className="w-5 h-5 text-slate-400" />
                  )}
                </div>
                <div className="flex-1">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-emerald-600" />
                    <span className="text-xs font-bold text-slate-900">
                      Garment Quality &amp; Packaging Sealed
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    {isDistributor
                      ? "Checked the received product, variants, and condition; securely sealed the parcel."
                      : "Inspected fabric quality, size labels, stitching, and wrapped in a tamper-proof seal."}
                  </p>
                </div>
              </div>
            </div>
          </div>

          {/* Packaging & Quality Specs Card */}
          <div className={`${workflowStatus === "packed" || workflowStatus === "package_details_complete" || isDispatchLocked ? "" : "hidden"} bg-white rounded-2xl border border-slate-200/80 p-6 shadow-xs space-y-4`}>
            <div className="flex items-center gap-2 text-slate-900 font-bold text-sm">
              <ShieldCheck className="w-4 h-4 text-emerald-600" />
              {isDistributor ? "Parcel details for delivery" : "Packaging & Quality Dispatch Parameters"}
            </div>
            <p className="text-xs text-slate-500">
            {isDistributor
              ? isDispatchLocked
                ? "Saved parcel type, contents, weight, and handling notes."
                : "Confirm the parcel type, short contents description, and weight before booking delivery."
              : "Ensure proper packaging, tag inspection, and correct box dimensions before handing over to the delivery partner."}
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Product Type
                </label>
                <input
                  type="text"
                  placeholder="e.g. Shirt, Kurta, Jacket"
                  value={productType}
                  disabled={isDispatchLocked}
                  onChange={(e) => setProductType(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:outline-none focus:border-emerald-500 disabled:cursor-not-allowed disabled:opacity-60"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Package Type
                </label>
                <select
                  value={packageType}
                  disabled={isDispatchLocked}
                  onChange={(e) => setPackageType(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:outline-none focus:border-emerald-500 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <option value="Box">Box</option>
                  <option value="Polybag">Polybag</option>
                  <option value="Envelope">Envelope</option>
                  <option value="Carton">Carton</option>
                  <option value="Gift Box">Gift Box</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Product Description
                </label>
                <textarea
                  rows={2}
                  maxLength={50}
                  placeholder="e.g. Cotton shirt"
                  value={productDescription}
                  disabled={isDispatchLocked}
                  onChange={(e) => setProductDescription(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl p-3 text-xs text-slate-800 focus:outline-none focus:border-emerald-500 disabled:cursor-not-allowed disabled:opacity-60"
                />
                <p className={`mt-1 text-[10px] ${productDescription.length >= 50 ? "text-rose-600" : "text-slate-500"}`}>{productDescription.length}/50 characters · brief parcel description</p>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Delivery Instructions
                </label>
                <textarea
                  rows={2}
                  placeholder="e.g. Leave at gate, call before delivery, handle with care"
                  value={deliveryInstruction}
                  disabled={isDispatchLocked}
                  onChange={(e) => setDeliveryInstruction(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl p-3 text-xs text-slate-800 focus:outline-none focus:border-emerald-500 disabled:cursor-not-allowed disabled:opacity-60"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Package Weight (approx. kg)
                </label>
                <div className="relative">
                  <Weight className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    placeholder="e.g. 0.8 kg"
                    value={packageWeight}
                    disabled={isDispatchLocked}
                    onChange={(e) => setPackageWeight(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-9 pr-3 py-2 text-xs text-slate-800 focus:outline-none focus:border-emerald-500 disabled:cursor-not-allowed disabled:opacity-60"
                  />
                </div>
              </div>

              {!isDistributor && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Package Dimensions (L x W x H cm)
                  </label>
                  <div className="relative">
                    <Layers className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      placeholder="e.g. 30 x 20 x 5 cm"
                      value={packageDimensions}
                      disabled={isDispatchLocked}
                      onChange={(e) => setPackageDimensions(e.target.value)}
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-9 pr-3 py-2 text-xs text-slate-800 focus:outline-none focus:border-emerald-500 disabled:cursor-not-allowed disabled:opacity-60"
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2">
              <div>
                <p className="text-xs font-semibold text-slate-700">Fragile item</p>
                <p className="text-[10px] text-slate-500">Mark this package for extra handling</p>
              </div>
              <button
                type="button"
                disabled={isDispatchLocked}
                onClick={() => setIsFragile((prev) => !prev)}
                className={`relative inline-flex h-6 w-11 items-center rounded-full transition ${isFragile ? "bg-amber-500" : "bg-slate-300"} disabled:cursor-not-allowed disabled:opacity-60`}
              >
                <span className={`inline-block h-4 w-4 rounded-full bg-white transition ${isFragile ? "translate-x-6" : "translate-x-1"}`} />
              </button>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Quality Inspection &amp; Packaging Notes
              </label>
              <textarea
                rows={3}
                placeholder={`e.g. Ironed, tagged with ${storefrontBranding.storeName} hologram, wrapped in waterproof polybag.`}
                value={packagingNotes}
                disabled={isDispatchLocked}
                onChange={(e) => setPackagingNotes(e.target.value)}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl p-3 text-xs text-slate-800 focus:outline-none focus:border-emerald-500 disabled:cursor-not-allowed disabled:opacity-60"
              />
            </div>
          </div>

          {/* Live NCM Delivery Tracking Card — only when delivery data exists */}
          {delivery && (
            <div className="bg-white rounded-2xl border border-slate-200/80 p-6 shadow-xs space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-slate-900 font-bold text-sm">
                  <Truck className="w-4 h-4 text-sky-600" />
                  Live Delivery &amp; Carrier Tracking
                </div>
                {delivery.ncmOrderId && (
                  <span className="font-mono text-[11px] font-bold text-sky-700 bg-sky-50 border border-sky-200 px-2.5 py-1 rounded-lg">
                    Waybill #{delivery.ncmOrderId}
                  </span>
                )}
              </div>

              {/* Route */}
              {(delivery.originBranchName || delivery.destinationBranchName) && (
                <div className="flex items-center gap-2 text-xs p-3 bg-slate-50 rounded-xl border border-slate-100">
                  <MapPin className="w-3.5 h-3.5 text-orange-500 shrink-0" />
                  <span className="font-bold text-orange-700">{delivery.originBranchName || "—"}</span>
                  <span className="text-slate-300">→</span>
                  <span className="font-bold text-emerald-700">{delivery.destinationBranchName || "—"}</span>
                  {delivery.deliveryType && (
                    <span className="ml-auto text-[10px] text-slate-500 font-semibold">{delivery.deliveryType}</span>
                  )}
                </div>
              )}

              {/* NCM Live Status */}
              {delivery.ncmStatus && (
                <div className="p-3 bg-sky-50 border border-sky-200 rounded-xl text-xs text-sky-900">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-sky-500 block mb-1">Courier Status (NCM)</span>
                  <span className="font-black text-sm">{delivery.ncmStatus}</span>
                </div>
              )}

              {/* Step Timeline */}
              {currentStepIdx >= 0 && (
                <div>
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-3">Delivery Progress</span>
                  <div className="space-y-2">
                    {DELIVERY_STEPS.map((step, idx) => {
                      const isCompleted = idx < currentStepIdx;
                      const isCurrent = idx === currentStepIdx;
                      const isPending = idx > currentStepIdx;
                      return (
                        <div key={step.key} className={`flex items-center gap-3 p-2.5 rounded-xl transition-all ${
                          isCurrent ? "bg-sky-50 border border-sky-200" :
                          isCompleted ? "bg-slate-50 border border-slate-100" :
                          "opacity-40"
                        }`}>
                          <span className={`w-7 h-7 rounded-full flex items-center justify-center text-sm shrink-0 ${
                            isCompleted ? "bg-emerald-500 text-white" :
                            isCurrent ? "bg-sky-500 text-white animate-pulse" :
                            "bg-slate-200 text-slate-400"
                          }`}>
                            {isCompleted ? "✓" : idx + 1}
                          </span>
                          <span className={`text-xs font-semibold ${
                            isCurrent ? "text-sky-800 font-black" :
                            isCompleted ? "text-slate-600" :
                            "text-slate-400"
                          }`}>
                            {step.label}
                          </span>
                          {isCurrent && (
                            <span className="ml-auto text-[10px] text-sky-600 font-bold animate-pulse">LIVE</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Event Log */}
              {delivery.comments && delivery.comments.length > 0 && (
                <div>
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-2">NCM Delivery Comments</span>
                  <div className="space-y-1.5 max-h-40 overflow-y-auto">
                    {delivery.comments.slice(0, 8).map((comment, idx) => (
                      <div key={comment.id || idx} className="rounded-lg border border-amber-100 bg-amber-50 p-2.5">
                        <p className="text-[11px] text-amber-900">{comment.comments}</p>
                        <p className="text-[10px] text-amber-700 mt-1">
                          {comment.addedBy || "NCM"} · {new Date(comment.addedAt || comment.createdAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {delivery.events && delivery.events.length > 0 && (
                <div>
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-2">Recent Events</span>
                  <div className="space-y-1.5 max-h-48 overflow-y-auto">
                    {delivery.events.slice(0, 8).map((evt, idx) => (
                      <div key={evt.id || idx} className="flex items-start gap-2.5 p-2 rounded-lg bg-slate-50 border border-slate-100">
                        <div className="w-1.5 h-1.5 rounded-full bg-sky-500 mt-1.5 shrink-0" />
                        <div className="flex-1 min-w-0">
                          <span className="text-[10px] font-bold text-slate-700">
                            {evt.ncmStatus || evt.toState || evt.eventType || "Update"}
                          </span>
                          {evt.payloadJson && (() => {
                            try {
                              const p = typeof evt.payloadJson === "string" ? JSON.parse(evt.payloadJson) : evt.payloadJson;
                              return p?.remarks || p?.reason ? (
                                <p className="text-[10px] text-slate-500 mt-0.5 truncate">{p.remarks || p.reason}</p>
                              ) : null;
                            } catch { return null; }
                          })()}
                        </div>
                        <span className="text-[10px] text-slate-400 whitespace-nowrap shrink-0">
                          {new Date(evt.occurredAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Delivery Timestamps */}
              <div className="grid grid-cols-2 gap-3 text-[11px] pt-2 border-t border-slate-100">
                {delivery.pickedUpAt && (
                  <div>
                    <span className="text-slate-400 block">Picked up</span>
                    <span className="font-bold text-slate-800">{new Date(delivery.pickedUpAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
                  </div>
                )}
                {delivery.deliveredAt && (
                  <div>
                    <span className="text-slate-400 block">Delivered</span>
                    <span className="font-bold text-emerald-700">{new Date(delivery.deliveredAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
                  </div>
                )}
                {delivery.vendorReference && (
                  <div>
                    <span className="text-slate-400 block">Vendor Ref</span>
                    <span className="font-mono font-bold text-slate-700">{delivery.vendorReference}</span>
                  </div>
                )}
                {delivery.state && (
                  <div>
                    <span className="text-slate-400 block">System State</span>
                    <span className="font-mono font-bold text-slate-700 text-[10px]">{delivery.state}</span>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Right Col: Step Actions & Destination */}
        <div className="space-y-6">
          {/* Action Card */}
          <div className="bg-white rounded-2xl border border-slate-200/80 p-6 shadow-xs space-y-4">
            <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
              Hub Workflow Actions
            </h3>

            <div
              className={`rounded-xl border p-3 text-[11px] ${
                pickupReadiness.isReady
                  ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                  : "border-amber-200 bg-amber-50 text-amber-800"
              }`}
            >
              <div className="flex items-center gap-2 font-bold">
                {pickupReadiness.isReady ? (
                  <CheckCircle className="w-4 h-4" />
                ) : (
                  <AlertCircle className="w-4 h-4" />
                )}
                <span>{pickupReadiness.isReady ? "Pickup-ready" : "Pickup blocked"}</span>
              </div>

              <div className="mt-2 space-y-1.5">
                <p>
                  Assigned branch: <strong>{pickupReadiness.branch || "Not assigned"}</strong>
                </p>
                {pickupReadiness.isReady ? (
                  <p>All pickup requirements are complete and dispatch can proceed.</p>
                ) : (
                  <div className="space-y-1">
                    {pickupReadiness.missingFields.map((field) => (
                      <p key={field}>• {field} is missing.</p>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="hidden">
            {assignment.status === "assigned" && (
              <div className="space-y-2">
                <button
                  onClick={handleAccept}
                  disabled={actionLoading}
                  className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs shadow-xs cursor-pointer disabled:opacity-50"
                >
                  Accept Order Assignment
                </button>
                <button
                  onClick={() => handleStatusChange("rejected")}
                  disabled={actionLoading}
                  className="w-full py-2 px-4 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 font-semibold text-xs border border-rose-200 cursor-pointer disabled:opacity-50"
                >
                  Decline Order
                </button>
              </div>
            )}

            {assignment.status === "accepted" && (
              <button
                onClick={() => handleStatusChange("preparing")}
                disabled={actionLoading}
                className="w-full py-2.5 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs shadow-xs cursor-pointer disabled:opacity-50"
              >
                Start Preparation / Tailoring
              </button>
            )}

            {assignment.status === "preparing" && (
              <div className="space-y-2">
                <button
                  onClick={() => handleStatusChange("packed")}
                  disabled={actionLoading}
                  className="w-full py-2.5 px-4 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-bold text-xs shadow-xs cursor-pointer disabled:opacity-50"
                >
                  Mark as Packed &amp; Sealed
                </button>
              </div>
            )}

            {isDistributor && assignment.status === "packed" && (
              <div className="space-y-2">
                {lettersEnabled && <button
                  onClick={handlePrintPersonalizedLetter}
                  disabled={actionLoading}
                  className="w-full py-3 px-4 rounded-xl bg-violet-600 hover:bg-violet-700 text-white font-bold text-xs shadow-md flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  <Printer className="w-4 h-4" />
                  Print Personalized Letter
                </button>}

                {lettersEnabled && storyLetter?.letter && (
                  <div className="rounded-xl border border-violet-200 bg-violet-50 p-3 text-[11px] text-violet-900">
                    <div className="font-bold uppercase tracking-wider text-violet-700">Allocated letter</div>
                    <div className="mt-1 text-sm font-black">#{storyLetter.letter.sequenceNumber || "1"}</div>
                    <div className="text-violet-700">{storyLetter.letter.title || "Personalized Story"}</div>
                  </div>
                )}

                <button
                  onClick={handleMarkReadyForPickup}
                  disabled={actionLoading || !pickupReadiness.isReady}
                  className={`w-full py-3 px-4 rounded-xl font-bold text-xs shadow-md flex items-center justify-center gap-2 ${
                    pickupReadiness.isReady
                      ? "bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white cursor-pointer"
                      : "bg-slate-200 text-slate-500 cursor-not-allowed"
                  }`}
                >
                  <Truck className="w-4 h-4" />
                  {pickupReadiness.isReady ? "Mark Ready for Delivery Pickup" : "Pickup blocked"}
                </button>
                <p className="text-[11px] text-slate-500 text-center">
                  This will notify the nearest available Delivery Partner to collect the package from your hub.
                </p>
              </div>
            )}

            {["ready_for_pickup", "picked_up", "in_transit", "delivered"].includes(
              assignment.status
            ) && (
              <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 space-y-2">
                <div className="flex items-center gap-2 font-bold text-xs">
                  <CheckCircle className="w-4 h-4 text-emerald-600" />
                  Hub Handoff Complete
                </div>
                <p className="text-[11px] text-emerald-700">
                  {assignment.status === "ready_for_pickup"
                    ? "Delivery partner has been assigned / notified for pickup."
                    : `Order is currently in state: ${assignment.status}`}
                </p>
              </div>
            )}
            </div>
          </div>

          {/* Delivery Destination Privacy Card */}
          <div className="bg-white rounded-2xl border border-slate-200/80 p-6 shadow-xs space-y-3">
            <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
              Shipping Destination
            </h3>
            <div className="flex items-start gap-2.5 text-xs">
              <MapPin className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <div>
                <span className="font-bold text-slate-900 block">
                  {order?.address?.city || order?.shippingAddress?.city || "Nepal"}
                </span>
                <span className="text-slate-500 text-[11px]">
                  Region / State: {order?.address?.state || "Bagmati"}
                </span>
                <p className="text-[10px] text-slate-400 mt-1">
                  Full street address is dispatched securely to the delivery driver to preserve customer privacy.
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
      <FulfillmentChecklistModal
        isOpen={checklistModalOpen}
        assignment={assignment}
        checklist={checklist}
        benefits={benefits}
        giftOptions={giftOptions}
        giftOptionsLoading={giftOptionsLoading}
        giftOptionsError={giftOptionsError}
        onRetryGiftOptions={fetchGiftOptions}
        marketingCard={marketingCard}
        hasAvailableMarketingCard={hasAvailableMarketingCard}
        marketingCardLoading={marketingCardLoading}
        onAttachMarketingCard={handleAttachMarketingCard}
        currency={currency}
        busy={actionLoading}
        onClose={() => setChecklistModalOpen(false)}
        onConfirm={handleChecklistConfirm}
        isDistributor={isDistributor}
        allowMarketingCardRefresh={!isDispatchLocked}
        platformFeatures={{ loyaltyEnabled, marketingCardsEnabled, lettersEnabled }}
      />
      {orderQrScannerOpen && (
        <React.Suspense fallback={<div className="fixed inset-0 z-[80] grid place-items-center bg-black/70 text-sm text-white">Opening camera scanner...</div>}>
          <QRCodeScannerModal
            title="Scan order item QR labels"
            onScan={handleOrderPickScan}
            onClose={() => setOrderQrScannerOpen(false)}
          />
        </React.Suspense>
      )}
    </div>
  );
};

export default OrderDetail;
