import { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import {
  CreditCard,
  RefreshCw,
  Camera,
  CameraOff,
  Gift,
  Store,
  ShieldCheck,
  ArrowRight,
  AlertTriangle,
} from "lucide-react";
import { ShopContext } from "../context/ShopContext";
import { useContext } from "react";
import DigitalScratchCard from "../components/DigitalScratchCard";
import SponsorAdModal from "../components/SponsorAdModal";
import MarketingRewardVoucher from "../components/MarketingRewardVoucher";

const notifyRequestError = (error, fallback) => {
  if (error.response?.status === 401) return;
  toast.error(error.response?.data?.message || error.message || fallback);
};

const MarketingCards = () => {
  const { backendUrl, token, navigate, platformFeatures } = useContext(ShopContext);
  const marketingCardsEnabled = platformFeatures?.marketingCardsEnabled !== false;
  const loyaltyEnabled = platformFeatures?.loyaltyEnabled === true;
  const [cards, setCards] = useState([]);
  const [loyalty, setLoyalty] = useState(null);
  const [loading, setLoading] = useState(Boolean(token));
  const [loyaltyLoading, setLoyaltyLoading] = useState(Boolean(token && loyaltyEnabled));
  const [working, setWorking] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const visibleCards = cards
    .map((card) => ({
      ...card,
      benefits: (Array.isArray(card.benefits) ? card.benefits : [])
        .filter((benefit) => String(benefit.status || "").toUpperCase() !== "REDEEMED"),
    }))
    .filter((card) => {
      const cardExpired = card.cardExpiresAt && new Date(card.cardExpiresAt).getTime() < now;
      const hasUnexpiredClaimedReward = card.benefits.some((benefit) => (
        ["CLAIMED", "SUSPENDED"].includes(String(benefit.status || "").toUpperCase()) &&
        (!benefit.rewardExpiresAt || new Date(benefit.rewardExpiresAt).getTime() >= now)
      ));
      return (!card.hasBenefit || card.benefits.length > 0) &&
        (!cardExpired || hasUnexpiredClaimedReward);
    });
  const activeLoyaltyReward = loyalty?.activeReward?.isEligible ? loyalty.activeReward : null;

  // Verification step state
  const [step, setStep] = useState(1); // 1: Scan QR, 2: Reveal offer
  const [scannedOfferResult, setScannedOfferResult] = useState(null); // { hasBenefit, benefit, partner, message }
  const canClaimScannedReward = Boolean(
    scannedOfferResult?.campaign?.isOwnStore &&
    ["DISCOUNT", "GIFT", "VOUCHER"].includes(scannedOfferResult?.benefit?.benefitType)
  );
  const [sponsorAdOpen, setSponsorAdOpen] = useState(false);
  const [isScratchRevealed, setIsScratchRevealed] = useState(false);

  // Camera scanner state
  const [scannerOpen, setScannerOpen] = useState(false);
  const [scannerError, setScannerError] = useState("");
  const videoRef = useRef(null);
  const scannerStreamRef = useRef(null);
  const scannerFrameRef = useRef(null);

  useEffect(() => {
    const intervalId = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(intervalId);
  }, []);

  const loadCards = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      const response = await axios.get(`${backendUrl}/api/marketing-cards/customer/cards`, { headers: { token } });
      if (!response.data.success) throw new Error(response.data.message);
      setCards(response.data.cards || []);
    } catch (error) {
      notifyRequestError(error, "Unable to load your marketing cards.");
    } finally {
      setLoading(false);
    }
  }, [backendUrl, token]);

  const loadLoyalty = useCallback(async () => {
    if (!token || !loyaltyEnabled) return;
    setLoyaltyLoading(true);
    try {
      const response = await axios.get(`${backendUrl}/api/loyalty/my-status`, { headers: { token } });
      if (!response.data.success) throw new Error(response.data.message);
      setLoyalty(response.data.loyalty || null);
    } catch (error) {
      notifyRequestError(error, "Unable to load your loyalty rewards.");
    } finally {
      setLoyaltyLoading(false);
    }
  }, [backendUrl, loyaltyEnabled, token]);

  useEffect(() => {
    if (!token) {
      setCards([]);
      setLoyalty(null);
      setLoading(false);
      setLoyaltyLoading(false);
      setScannerOpen(false);
      setScannerError("");
      setStep(1);
      setScannedOfferResult(null);
      setIsScratchRevealed(false);
      setSponsorAdOpen(false);
      return;
    }
    loadCards();
  }, [loadCards, token]);

  useEffect(() => {
    if (!token || !loyaltyEnabled) {
      setLoyalty(null);
      setLoyaltyLoading(false);
      return;
    }
    loadLoyalty();
  }, [loadLoyalty, loyaltyEnabled, token]);

  // Scan and validate the QR token directly; card ownership is enforced by the API.
  const submitQrToken = useCallback(
    async (tokenValue) => {
      if (!token) {
        navigate("/login", { state: { from: "/marketing-cards" } });
        return;
      }
      if (!tokenValue?.trim()) return;
      setWorking(true);
      try {
        const response = await axios.post(
          `${backendUrl}/api/marketing-cards/customer/cards/scan`,
          { token: tokenValue.trim() },
          { headers: { token } }
        );
        if (!response.data.success) throw new Error(response.data.message);

        const result = response.data.card;
        if (!result?.success || !result.cardId) {
          throw new Error(response.data.message || "This QR code is invalid or not allocated to your account.");
        }
        setScannedOfferResult(result);
        setIsScratchRevealed(false);
        setStep(2);
        setScannerOpen(false);
        setScannerError("");
        if (result.ad) setSponsorAdOpen(true);
        toast.success(result.message || "Card validated. Scratch to reveal your reward.");
      } catch (error) {
        setScannerOpen(false);
        setScannerError(error.response?.data?.message || error.message || "This QR code is invalid or not allocated to your account. Please try another card.");
        notifyRequestError(error, "This QR code is invalid or not allocated to your account.");
      } finally {
        setWorking(false);
      }
    },
    [backendUrl, navigate, token]
  );

  const revealScannedCard = async () => {
    if (!scannedOfferResult?.cardId) return null;
    setWorking(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/marketing-cards/customer/cards/${scannedOfferResult.cardId}/reveal`,
        {},
        { headers: { token } }
      );
      if (!response.data.success || !response.data.card) {
        throw new Error(response.data.message || "Unable to reveal this card.");
      }
      setScannedOfferResult((current) => ({ ...current, ...response.data.card }));
      setIsScratchRevealed(true);
      return response.data.card;
    } catch (error) {
      notifyRequestError(error, "Unable to reveal this card. Please scratch it again.");
      return null;
    } finally {
      setWorking(false);
    }
  };

  // Step 3: Activate Card (Customer cannot self-redeem, they activate to claim at store)
  const handleActivateCard = async () => {
    if (!scannedOfferResult?.cardId) return;
    setWorking(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/marketing-cards/customer/cards/${scannedOfferResult.cardId}/activate`,
        {},
        { headers: { token } }
      );
      if (!response.data.success) throw new Error(response.data.message);

      toast.success("Card activated! Bring your physical card to the partner store to claim.");
      // Reset form & reload cards
      setStep(1);
      setScannedOfferResult(null);
      await loadCards();
    } catch (error) {
      notifyRequestError(error, "Unable to activate card.");
    } finally {
      setWorking(false);
    }
  };

  const handleClaimReward = async (cardId) => {
    setWorking(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/marketing-cards/customer/claim-reward`,
        { cardId },
        { headers: { token } }
      );
      if (!response.data.success) throw new Error(response.data.message);
      toast.success(response.data.message || "Reward claimed and ready to use at checkout.");
      if (scannedOfferResult?.cardId === cardId) handleResetVerification();
      await loadCards();
    } catch (error) {
      notifyRequestError(error, "Unable to claim this reward.");
    } finally {
      setWorking(false);
    }
  };

  const handleResetVerification = () => {
    setStep(1);
    setScannedOfferResult(null);
    setScannerOpen(false);
    setScannerError("");
    setSponsorAdOpen(false);
    setIsScratchRevealed(false);
  };

  const resumePendingCard = (card) => {
    setScannedOfferResult({
      success: true,
      cardId: card.id,
      cardCode: card.cardCode,
      partner: card.partner,
      campaign: card.campaign,
    });
    setIsScratchRevealed(false);
    setStep(2);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  // Live Camera QR Scanner lifecycle
  useEffect(() => {
    if (!scannerOpen || !token) return undefined;
    let active = true;
    let videoElement;

    const startScanner = async () => {
      if (!navigator.mediaDevices?.getUserMedia || !("BarcodeDetector" in window)) {
        setScannerError("QR scanning is not supported in this browser. Try a current browser with camera scanning enabled.");
        return;
      }
      try {
        const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
        if (!active || !videoRef.current) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        scannerStreamRef.current = stream;
        videoElement = videoRef.current;
        videoElement.srcObject = stream;
        await videoElement.play();

        const scan = async () => {
          if (!active || !videoElement) return;
          try {
            const results = await detector.detect(videoElement);
            const value = results.find((result) => result.rawValue)?.rawValue;
            if (value) {
              await submitQrToken(value);
              return;
            }
          } catch {
            setScannerError("Scanning... Keep the QR code steady inside the camera frame.");
          }
          scannerFrameRef.current = window.requestAnimationFrame(scan);
        };
        scan();
      } catch {
        setScannerError("Camera access was unavailable. Allow camera permission and try again.");
      }
    };

    setScannerError("");
    startScanner();

    return () => {
      active = false;
      if (scannerFrameRef.current) window.cancelAnimationFrame(scannerFrameRef.current);
      scannerStreamRef.current?.getTracks().forEach((track) => track.stop());
      scannerStreamRef.current = null;
      if (videoElement) videoElement.srcObject = null;
    };
  }, [scannerOpen, submitQrToken, token]);

  return (
    <div className="mx-auto max-w-5xl py-8 sm:py-12 px-4">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[var(--line)] pb-6">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-[var(--muted)]">
            {token ? "Customer card benefits" : "For card holders"}
          </p>
          <h1 className="mt-2 text-3xl font-black tracking-tight text-[var(--ink)]">
            {marketingCardsEnabled ? "Card Scan" : "My Rewards & Cards"}
          </h1>
          <p className="mt-2 max-w-xl text-sm text-[var(--muted)]">
            {token && marketingCardsEnabled
              ? "Scan public or organization-assigned Own Store cards, or claim distributor-issued Own Store and partner cards attached to your delivered orders."
              : token
                ? "Review your existing cards and claimed rewards. New card scans and claims are paused."
              : "Sign in to scan the QR code on your card, reveal available offers, and claim eligible rewards."}
          </p>
        </div>
        {token && (
          <button
            type="button"
            onClick={() => {
              loadCards();
              loadLoyalty();
            }}
            className="inline-flex items-center gap-2 border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-xs font-bold text-[var(--ink)] hover:bg-slate-100 transition"
          >
            <RefreshCw size={14} /> Refresh
          </button>
        )}
      </div>

      {/* Main Verification & Activation Flow */}
      {marketingCardsEnabled ? (
      <div className="mt-8 rounded-2xl border border-[var(--line)] bg-[var(--paper)] p-6 sm:p-8 shadow-sm">
        {/* Step Indicator */}
        <div className="mb-6 flex flex-wrap items-center justify-between gap-4 border-b border-[var(--line)] pb-4">
          <div className="flex items-center gap-2">
            <span
              className={`flex h-7 w-7 items-center justify-center rounded-full text-xs font-black ${
                step >= 1 ? "bg-[var(--ink)] text-white" : "bg-slate-200 text-slate-600"
              }`}
            >
              1
            </span>
            <span className={`text-xs font-bold ${step === 1 ? "text-[var(--ink)]" : "text-[var(--muted)]"}`}>
              Scan Card
            </span>
            <ArrowRight size={14} className="text-slate-400" />
            <span
              className={`flex h-7 w-7 items-center justify-center rounded-full text-xs font-black ${
                step >= 2 ? "bg-emerald-600 text-white" : "bg-slate-200 text-slate-600"
              }`}
            >
              2
            </span>
            <span className={`text-xs font-bold ${step === 2 ? "text-emerald-700" : "text-[var(--muted)]"}`}>
              Scratch &amp; Reveal
            </span>
          </div>
          {step > 1 && (
            <button
              type="button"
              onClick={handleResetVerification}
              className="text-xs font-bold text-slate-500 hover:text-slate-800 underline"
            >
              Start Over
            </button>
          )}
        </div>

        {/* STEP 1: Direct QR scan */}
        {step === 1 && (
          <div className="space-y-6">
            <div className="flex items-center gap-3">
              <Camera size={22} className="text-slate-800" />
              <div>
                <h2 className="text-sm font-black uppercase tracking-wider text-[var(--ink)]">Scan your card QR code</h2>
              </div>
            </div>
            <div className="grid gap-6">
              <div className="mx-auto flex w-full max-w-xl flex-col items-center justify-center rounded-2xl border-2 border-dashed border-[var(--line)] bg-white p-6 text-center">
                {scannerOpen ? (
                  <div
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="card-qr-scanner-title"
                    className="fixed inset-0 z-[100] flex h-screen h-[100dvh] w-screen flex-col overflow-hidden bg-black text-white"
                  >
                    <div
                      className="z-10 flex shrink-0 items-center justify-between gap-4 bg-black/80 px-4 pb-3"
                      style={{ paddingTop: "max(1rem, env(safe-area-inset-top))" }}
                    >
                      <div className="min-w-0">
                        <h2 id="card-qr-scanner-title" className="text-base font-bold">Scan card QR</h2>
                        <p className="mt-0.5 text-xs text-white/70">Keep the code steady inside the frame.</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setScannerOpen(false)}
                        aria-label="Close camera scanner"
                        className="flex min-h-11 shrink-0 items-center gap-2 rounded-xl bg-white/15 px-3 py-2 text-xs font-bold text-white hover:bg-white/25"
                      >
                        <CameraOff size={16} /> Close
                      </button>
                    </div>

                    <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black">
                      <video
                        ref={videoRef}
                        className="absolute inset-0 h-full w-full object-cover"
                        muted
                        playsInline
                        aria-label="Card QR scanner camera preview"
                      />
                      <div className="pointer-events-none absolute inset-0 bg-black/20" />
                      <div className="pointer-events-none relative aspect-square w-[min(78vw,360px)] rounded-3xl border-2 border-white/90 ring-1 ring-white/60">
                        <span className="absolute -bottom-10 left-0 w-full text-center text-xs font-semibold text-white drop-shadow">
                          Align the full QR code inside this frame
                        </span>
                      </div>
                    </div>

                    <div
                      className="z-10 shrink-0 bg-black/80 px-4 pb-4 pt-5 text-center"
                      style={{ paddingBottom: "max(1rem, env(safe-area-inset-bottom))" }}
                    >
                      {scannerError
                        ? <p role="alert" className="text-sm font-medium text-rose-300">{scannerError}</p>
                        : <p className="text-sm text-white/80">Move your camera closer or farther until the QR code is clear.</p>}
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-700">
                      <Camera size={26} />
                    </div>
                    <div>
                      <h4 className="text-sm font-bold text-[var(--ink)]">Scan Physical Card QR</h4>
                      <p className="mt-1 text-xs text-[var(--muted)]">
                        Point your camera at the QR code printed on your physical card.
                      </p>
                    </div>
                    {token ? (
                      <button
                        type="button"
                        disabled={working}
                        onClick={() => setScannerOpen(true)}
                        className="marketing-card-scan-button inline-flex items-center gap-2 rounded-xl bg-[var(--ink)] px-5 py-2.5 text-xs font-bold uppercase tracking-wider text-white hover:bg-slate-800 transition"
                      >
                        <Camera size={15} /> Start Camera Scanner
                      </button>
                    ) : (
                      <div className="space-y-3">
                        <p className="text-xs font-medium text-slate-600">Log in or create an account to scan your card.</p>
                        <button
                          type="button"
                          onClick={() => navigate("/login", { state: { from: "/marketing-cards" } })}
                          className="marketing-card-scan-button inline-flex items-center gap-2 rounded-xl bg-[var(--ink)] px-5 py-2.5 text-xs font-bold uppercase tracking-wider text-white hover:bg-slate-800 transition"
                        >
                          <Camera size={15} /> Log In to Scan
                        </button>
                      </div>
                    )}
                    {scannerError && <p role="alert" className="max-w-sm text-xs text-rose-700 font-medium">{scannerError}</p>}
                  </div>
                )}
              </div>

            </div>
          </div>
        )}

        {/* STEP 2: Reveal Offer & Activate Card */}
        {step === 2 && scannedOfferResult && (
          <div className="space-y-6">
            {/* Gamified Digital Scratch Card */}
            <div className="space-y-3 text-center">
              <DigitalScratchCard
                key={scannedOfferResult.cardId}
                onRevealed={revealScannedCard}
              />
            </div>

            {isScratchRevealed && (scannedOfferResult.hasBenefit && scannedOfferResult.benefit ? (
              <div className="rounded-2xl border-2 border-amber-300 bg-amber-50/70 p-6 sm:p-8 text-center space-y-4 shadow-sm">
                <div>
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-200/80 px-3 py-1 text-[11px] font-black uppercase tracking-wider text-amber-900">
                    🎉 Reward Unlocked!
                  </span>
                  <h3 className="mt-3 text-2xl font-black text-slate-900">
                    {scannedOfferResult.benefit.name}
                  </h3>
                  <p className="mt-1 text-sm font-bold text-amber-800">
                    {scannedOfferResult.benefit.benefitType === "DISCOUNT"
                      ? `${scannedOfferResult.benefit.value}% Discount Offer${scannedOfferResult.benefit.maxDiscountAmount ? ` (up to Rs ${scannedOfferResult.benefit.maxDiscountAmount})` : ""}`
                      : scannedOfferResult.benefit.benefitType === "VOUCHER"
                      ? `Rs ${scannedOfferResult.benefit.value} Voucher`
                      : scannedOfferResult.benefit.value
                      ? `Value: Rs ${scannedOfferResult.benefit.value}`
                      : scannedOfferResult.benefit.benefitType}
                  </p>
                  {scannedOfferResult.benefit.description && (
                    <p className="mt-2 text-xs text-slate-600 max-w-md mx-auto">
                      {scannedOfferResult.benefit.description}
                    </p>
                  )}
                  <p className="mt-1 text-[11px] font-semibold text-slate-600">
                    Eligible product tier: {scannedOfferResult.benefit.productTier === "ALL" || !scannedOfferResult.benefit.productTier
                      ? "All tiers"
                      : `${scannedOfferResult.benefit.productTier} tier`}
                  </p>
                  {scannedOfferResult.benefit.terms && (
                    <p className="mt-1 text-[11px] text-slate-500 italic">
                      Terms: {scannedOfferResult.benefit.terms}
                    </p>
                  )}
                </div>

                <div className="pt-2">
                  <button
                    type="button"
                    disabled={working}
                    onClick={() => canClaimScannedReward
                      ? handleClaimReward(scannedOfferResult.cardId)
                      : handleActivateCard()}
                    className="w-full max-w-sm rounded-xl bg-slate-900 py-3.5 text-sm font-bold uppercase tracking-wider text-white shadow-md hover:bg-slate-800 disabled:opacity-50 transition"
                  >
                    {working
                      ? (canClaimScannedReward ? "Claiming Reward..." : "Activating Card...")
                      : (canClaimScannedReward ? "✨ Claim Reward" : "✨ Activate Card Now")}
                  </button>
                  {!canClaimScannedReward && (
                    <p className="mt-2 text-[11px] text-slate-500">
                      Once activated, take your physical card to {scannedOfferResult.partner?.name}&apos;s store to claim.
                    </p>
                  )}
                </div>
              </div>
            ) : (
              <div className="rounded-2xl border border-slate-200 bg-white p-6 sm:p-8 text-center space-y-4">
                <div>
                  <h3 className="text-lg font-bold text-[var(--ink)]">No reward</h3>
                </div>
                <button
                  type="button"
                  onClick={handleResetVerification}
                  className="rounded-xl border border-slate-300 px-5 py-2.5 text-xs font-bold text-slate-700 hover:bg-slate-50"
                >
                  Verify Another Card
                </button>
              </div>
            ))}
            {step === 2 && scannedOfferResult?.scanLimits && (
              <div className="rounded-xl border border-[var(--line)] bg-[var(--paper)] p-4 text-xs text-[var(--ink)]">
                <p className="font-bold">Own Store scan limits for this campaign</p>
                <p className="mt-1">
                  This week: {scannedOfferResult.scanLimits.weekly.used}/{scannedOfferResult.scanLimits.weekly.limit} cards · {scannedOfferResult.scanLimits.weekly.remaining} remaining
                </p>
                {scannedOfferResult.scanLimits.campaign && (
                  <p>
                    Campaign account limit: {scannedOfferResult.scanLimits.campaign.used}/{scannedOfferResult.scanLimits.campaign.limit} scans · {scannedOfferResult.scanLimits.campaign.remaining} remaining
                  </p>
                )}
                {scannedOfferResult.scanLimits.organization && (
                  <p>
                    {scannedOfferResult.assignedOrganization || scannedOfferResult.partner?.name}, campaign limit: {scannedOfferResult.scanLimits.organization.used}/{scannedOfferResult.scanLimits.organization.limit} cards · {scannedOfferResult.scanLimits.organization.remaining} remaining
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </div>
      ) : (
        <div className="mt-8 rounded-2xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900">
          New marketing card scans and claims are paused. Rewards already claimed remain available until their own reward expiry.
        </div>
      )}

      {/* Sponsor Ad Interstitial Modal */}
      {sponsorAdOpen && scannedOfferResult?.ad && (
        <SponsorAdModal
          isOpen={sponsorAdOpen}
          onProceed={() => setSponsorAdOpen(false)}
          proceedLabel="Continue to scratch card"
          ad={scannedOfferResult.ad}
          partner={scannedOfferResult.partner}
        />
      )}

      {token && loyaltyEnabled && (
        <section className="mt-8 space-y-4" aria-labelledby="loyalty-rewards-heading">
          <div className="flex items-center gap-2 border-b border-[var(--line)] pb-3">
            <Gift size={18} className="text-violet-700" />
            <h2 id="loyalty-rewards-heading" className="text-sm font-black uppercase tracking-wider text-[var(--ink)]">
              Loyalty Card Rewards
            </h2>
          </div>
          {loyaltyLoading ? (
            <p className="py-6 text-sm text-[var(--muted)]">Loading your loyalty rewards...</p>
          ) : activeLoyaltyReward ? (
            <article className="relative overflow-hidden rounded-2xl border border-violet-200 bg-gradient-to-br from-violet-50 via-white to-fuchsia-50 p-5 shadow-sm sm:p-6">
              <div className="absolute -right-8 -top-10 h-36 w-36 rounded-full bg-violet-200/40 blur-3xl" />
              <div className="relative flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0">
                  <p className="text-[10px] font-black uppercase tracking-[0.18em] text-violet-700">
                    {loyalty.currentLevel?.name || "Loyalty member"} reward
                  </p>
                  <h3 className="mt-1 text-lg font-black text-slate-900">
                    {activeLoyaltyReward.title || loyalty.currentLevel?.rewardTitle || "Your loyalty reward"}
                  </h3>
                  {(activeLoyaltyReward.description || loyalty.currentLevel?.rewardDescription) && (
                    <p className="mt-1 max-w-xl text-sm text-slate-600">
                      {activeLoyaltyReward.description || loyalty.currentLevel.rewardDescription}
                    </p>
                  )}
                </div>
                <span className="inline-flex shrink-0 items-center rounded-full border border-violet-200 bg-white/80 px-3 py-1.5 text-xs font-extrabold text-violet-800 shadow-sm">
                  {activeLoyaltyReward.remainingUses} use{activeLoyaltyReward.remainingUses === 1 ? "" : "s"} available
                </span>
              </div>
              {Array.isArray(activeLoyaltyReward.perkTags) && activeLoyaltyReward.perkTags.length > 0 && (
                <div className="relative mt-4 flex flex-wrap gap-2">
                  {activeLoyaltyReward.perkTags.map((perk) => (
                    <span
                      key={perk}
                      className="rounded-full border border-violet-200 bg-white/90 px-3 py-1.5 text-xs font-bold text-violet-900 shadow-sm"
                    >
                      {perk}
                    </span>
                  ))}
                </div>
              )}
              <p className="relative mt-4 border-t border-violet-100 pt-3 text-xs font-semibold text-violet-800">
                Available to use at checkout
              </p>
            </article>
          ) : (
            <p className="rounded-xl border border-dashed border-slate-200 bg-slate-50 px-4 py-5 text-sm text-slate-500">
              No active loyalty rewards right now. Available rewards will appear here.
            </p>
          )}
        </section>
      )}

      {/* Activated Cards Section */}
      {token && <div className="mt-12 space-y-4">
        <div className="flex items-center justify-between border-b border-[var(--line)] pb-3">
          <div className="flex items-center gap-2">
            <ShieldCheck size={18} className="text-slate-800" />
            <h2 className="text-sm font-black uppercase tracking-wider text-[var(--ink)]">My Activated Cards</h2>
          </div>
          <span className="text-xs text-[var(--muted)]">
            {visibleCards.length} card{visibleCards.length === 1 ? "" : "s"}
          </span>
        </div>

        {loading ? (
          <p className="py-10 text-sm text-[var(--muted)]">Loading your cards...</p>
        ) : visibleCards.length === 0 ? (
          <div className="border-b border-[var(--line)] py-12 text-center">
            <CreditCard className="mx-auto mb-3 text-[var(--muted)]" size={28} />
            <p className="text-sm font-bold text-[var(--ink)]">No active card rewards</p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              Activated cards appear here, and rewards are removed after they are used. Public and organization-assigned Own Store cards do not require an order; distributor-issued Own Store cards must be attached to your delivered order.
            </p>
          </div>
        ) : (
          <div className="grid gap-5 md:grid-cols-2">
            {visibleCards.map((card) => {
              const isCardExpired = card.cardExpiresAt && new Date(card.cardExpiresAt).getTime() < now;
              return (
              <article key={card.id} className="rounded-2xl border border-[var(--line)] bg-white p-5 shadow-sm space-y-4">
                <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-3">
                  <div>
                    <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                      Partner: {card.partner.name}
                    </span>
                    <h3 className="font-mono text-base font-black text-[var(--ink)]">{card.cardCode}</h3>
                    <p className="text-xs text-slate-500">{card.campaign.name}</p>
                  </div>
                  <span className={`rounded-full border px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                    isCardExpired
                      ? "border-slate-200 bg-slate-100 text-slate-700"
                      : "border-emerald-200 bg-emerald-50 text-emerald-800"
                  }`}>
                    {isCardExpired ? "CARD EXPIRED" : card.status}
                  </span>
                </div>

                {card.revealPending ? (
                  <div className="space-y-3 rounded-xl bg-slate-50 p-3.5 border border-slate-100">
                    <div className="flex items-center gap-3">
                      <span className="text-2xl">🎁</span>
                      <div>
                        <p className="text-xs font-bold text-slate-800">Scratch to reveal</p>
                        <p className="text-[11px] text-slate-500">The result is hidden until you scratch this card.</p>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={working}
                      onClick={() => resumePendingCard(card)}
                      className="w-full rounded-lg bg-slate-900 px-3 py-2 text-xs font-bold text-white hover:bg-slate-800 disabled:opacity-50"
                    >
                      Scratch to reveal
                    </button>
                  </div>
                ) : !card.hasBenefit || card.benefits.length === 0 ? (
                  <div className="flex items-center gap-3 rounded-xl bg-slate-50 p-3.5 border border-slate-100">
                    <p className="text-xs font-bold text-slate-800">
                      {card.isRejected ? "This card was rejected by the marketing partner and cannot be used." : "No reward"}
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {card.benefits.map((benefit) => {
                      const isClaimed = benefit.status === "CLAIMED";
                      const isSuspended = benefit.status === "SUSPENDED";
                      const isRewardExpired = benefit.rewardExpiresAt &&
                        new Date(benefit.rewardExpiresAt).getTime() < now;
                      return (
                        <div key={benefit.id} className="space-y-2">
                          <MarketingRewardVoucher
                            reward={{
                              benefit,
                              campaign: card.campaign,
                              rewardExpiresAt: benefit.rewardExpiresAt,
                            }}
                          />
                          <div className="rounded-lg border border-amber-100 bg-amber-50/60 p-2.5 space-y-1.5">
                            {isSuspended ? (
                              <p className="text-[11px] font-bold uppercase text-rose-700 flex items-center gap-1">
                                <AlertTriangle size={13} /> Reward suspended while the return request is reviewed.
                              </p>
                            ) : card.campaign.isOwnStore ? (
                              <div className="space-y-2">
                                {isClaimed && (
                                  <p className={`text-[11px] ${isRewardExpired ? "font-bold text-rose-700" : "text-slate-600"}`}>
                                    {isRewardExpired ? "Reward expired." : "Available at checkout."}
                                  </p>
                                )}
                                {!isClaimed && !isSuspended && (
                                  <button
                                    type="button"
                                    disabled={working || isCardExpired || !marketingCardsEnabled}
                                    onClick={() => handleClaimReward(card.id)}
                                    className="w-full rounded-lg bg-[#d85b3f] px-3 py-2 text-xs font-bold text-white hover:bg-[#bd4c34] disabled:opacity-50"
                                  >
                                    {working ? "Claiming..." : isCardExpired ? "Card expired" : "Claim reward"}
                                  </button>
                                )}
                              </div>
                            ) : (
                              <div className="rounded-lg bg-white p-3 border border-amber-200/70 text-[11px] text-slate-700 space-y-1">
                                <div className="flex items-center gap-1.5 font-bold text-slate-900">
                                  <Store size={13} className="text-amber-700" /> In-Store Claim Instructions:
                                </div>
                                <p className="text-slate-600">
                                  Take this physical card to <strong>{card.partner.name}</strong>&apos;s store. Present the card to the cashier to scan and redeem your offer.
                                </p>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </article>
              );
            })}
          </div>
        )}
      </div>}
    </div>
  );
};

export default MarketingCards;
