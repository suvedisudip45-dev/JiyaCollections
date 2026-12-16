/* eslint-disable react/prop-types */
import { useContext, useEffect, useRef, useState } from "react";
import { AlertCircle, ArrowRight, Clock3, ExternalLink, Play, Sparkles } from "lucide-react";
import { ShopContext } from "../context/ShopContext";
import { getStorefrontName } from "../constants/storefrontContent";
import { getCloudinaryDeliveryUrl } from "../utils/cloudinaryDelivery";

const MINIMUM_VIEW_SECONDS = 5;

export const SponsorAdModal = ({
  isOpen,
  onProceed,
  ad = null,
  partner = {},
  proceedLabel = "Continue to scan",
}) => {
  const storefrontContent = useContext(ShopContext)?.storefrontContent;
  const storeName = getStorefrontName(storefrontContent);
  const dialogRef = useRef(null);
  const videoRef = useRef(null);
  const elapsedRef = useRef(0);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [mediaReady, setMediaReady] = useState(false);
  const [videoPlaying, setVideoPlaying] = useState(false);
  const [mediaError, setMediaError] = useState(false);

  useEffect(() => {
    if (!isOpen || !ad?.mediaUrl) return undefined;

    elapsedRef.current = 0;
    setElapsedSeconds(0);
    setMediaReady(false);
    setVideoPlaying(false);
    setMediaError(false);

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialogRef.current?.focus();

    const preventEscapeClose = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("keydown", preventEscapeClose, true);

    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", preventEscapeClose, true);
    };
  }, [isOpen, ad?.mediaUrl]);

  useEffect(() => {
    if (!isOpen || !ad?.mediaUrl) return undefined;

    let lastTick = performance.now();
    const handleVisibilityChange = () => {
      lastTick = performance.now();
    };
    const timer = window.setInterval(() => {
      const currentTick = performance.now();
      const shouldCountTime =
        document.visibilityState === "visible" &&
        mediaReady &&
        (ad.mediaType !== "VIDEO" || videoPlaying || mediaError);

      if (shouldCountTime) {
        const elapsed = Math.min((currentTick - lastTick) / 1000, 0.25);
        const previousSecondsRemaining = Math.ceil(
          MINIMUM_VIEW_SECONDS - elapsedRef.current
        );
        elapsedRef.current = Math.min(
          elapsedRef.current + elapsed,
          MINIMUM_VIEW_SECONDS
        );
        if (
          Math.ceil(MINIMUM_VIEW_SECONDS - elapsedRef.current) !==
          previousSecondsRemaining
        ) {
          setElapsedSeconds(elapsedRef.current);
        }
      }
      lastTick = currentTick;
    }, 100);

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [isOpen, ad?.mediaType, ad?.mediaUrl, mediaReady, videoPlaying, mediaError]);

  if (!isOpen || !ad || ad.mediaType === "NONE" || !ad.mediaUrl) return null;

  const secondsRemaining = Math.max(
    0,
    Math.ceil(MINIMUM_VIEW_SECONDS - elapsedSeconds)
  );
  const canProceed = secondsRemaining === 0;
  const optimizedMediaUrl = getCloudinaryDeliveryUrl(ad.mediaUrl, {
    width: ad.mediaType === "VIDEO" ? 1280 : 1200,
    quality: ad.mediaType === "VIDEO" ? "auto:eco" : "auto",
  });

  const handleProceed = () => {
    if (canProceed) onProceed();
  };

  const handleDialogKeyDown = (event) => {
    if (event.key !== "Tab") return;
    const focusableElements = dialogRef.current?.querySelectorAll(
      'a[href], button:not([disabled])'
    );
    const focusable = Array.from(focusableElements || []);

    if (focusable.length === 0) {
      event.preventDefault();
      dialogRef.current?.focus();
      return;
    }

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const startVideo = async () => {
    try {
      await videoRef.current?.play();
      setMediaError(false);
    } catch {
      setMediaReady(true);
      setMediaError(true);
    }
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="sponsor-ad-title"
      aria-describedby={ad.description ? "sponsor-ad-description" : undefined}
      tabIndex={-1}
      onKeyDown={handleDialogKeyDown}
      className="fixed inset-0 z-[100] h-[100dvh] w-screen overflow-hidden bg-slate-950 text-white outline-none"
    >
      <div className="absolute inset-0 flex items-center justify-center">
        {ad.mediaType === "VIDEO" ? (
          <>
            <video
              ref={videoRef}
              src={optimizedMediaUrl}
              autoPlay
              muted
              loop
              playsInline
              preload="metadata"
              disablePictureInPicture
              onCanPlay={() => setMediaReady(true)}
              onPlaying={() => {
                setMediaReady(true);
                setVideoPlaying(true);
              }}
              onPause={() => setVideoPlaying(false)}
              onError={() => {
                setMediaReady(true);
                setVideoPlaying(false);
                setMediaError(true);
              }}
              className="pointer-events-none h-full w-full object-contain"
            />
            {!videoPlaying && !mediaError && (
              <button
                type="button"
                onClick={startVideo}
                className="absolute inline-flex items-center gap-3 rounded-full border border-white/30 bg-slate-950/75 px-6 py-4 text-sm font-bold shadow-xl backdrop-blur-md transition hover:bg-slate-900"
              >
                <Play className="h-5 w-5 fill-current" />
                Play sponsored video
              </button>
            )}
          </>
        ) : (
          <img
            src={optimizedMediaUrl}
            alt={ad.headline || `${partner.name || "Partner"} advertisement`}
            onLoad={() => setMediaReady(true)}
            onError={() => {
              setMediaReady(true);
              setMediaError(true);
            }}
            className="h-full w-full object-contain"
          />
        )}

        {mediaError && (
          <div
            role="alert"
            className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-slate-950 px-6 text-center"
          >
            <AlertCircle className="h-10 w-10 text-amber-300" />
            <p className="text-lg font-bold">Advertisement unavailable</p>
            <p className="max-w-md text-sm text-slate-300">
              This ad could not be loaded. You can continue after this message has been shown for five seconds.
            </p>
          </div>
        )}
      </div>

      <div className="pointer-events-none absolute inset-x-0 top-0 h-40 bg-gradient-to-b from-black/75 to-transparent" />
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-72 bg-gradient-to-t from-black/90 via-black/55 to-transparent" />

      <header className="absolute inset-x-0 top-0 z-10 flex items-start justify-between gap-4 px-4 pt-5 sm:px-8 sm:pt-7">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-white/15 bg-white/10 backdrop-blur-md">
            <Sparkles className="h-5 w-5 text-amber-300" />
          </span>
          <div className="min-w-0">
            <p className="text-[10px] font-black uppercase tracking-[0.22em] text-amber-300">
              Sponsored
            </p>
            <p className="truncate text-sm font-bold sm:text-base">
              {partner.name || "Brand Partner"} <span className="text-white/60">×</span> {storeName}
            </p>
          </div>
        </div>
        <span className="shrink-0 rounded-full border border-white/20 bg-black/30 px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-white/80 backdrop-blur-md">
          {ad.mediaType === "VIDEO" ? "Video ad" : "Image ad"}
        </span>
      </header>

      <section className="absolute inset-x-0 bottom-0 z-10 flex flex-col gap-5 px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-16 sm:flex-row sm:items-end sm:justify-between sm:px-8 sm:pb-8 lg:px-12">
        <div className="max-w-3xl">
          <p className="mb-2 text-[10px] font-black uppercase tracking-[0.2em] text-amber-300">
            Partner spotlight
          </p>
          <h1 id="sponsor-ad-title" className="text-2xl font-black leading-tight sm:text-4xl">
            {ad.headline || `${partner.name || "Our partner"} exclusive offer`}
          </h1>
          {ad.description && (
            <p
              id="sponsor-ad-description"
              className="mt-2 max-w-2xl text-sm leading-relaxed text-white/75 sm:text-base"
            >
              {ad.description}
            </p>
          )}
        </div>

        <div className="flex shrink-0 flex-col items-stretch gap-3 sm:min-w-64 sm:items-end">
          {canProceed ? (
            <>
              {ad.externalLink && (
                <a
                  href={ad.externalLink}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center justify-center gap-2 rounded-full border border-white/25 bg-white/10 px-5 py-3 text-xs font-bold text-white backdrop-blur-md transition hover:bg-white/20"
                >
                  Visit partner
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
              <button
                type="button"
                onClick={handleProceed}
                className="inline-flex items-center justify-center gap-2 rounded-full bg-amber-300 px-6 py-3.5 text-sm font-black text-slate-950 shadow-lg shadow-black/20 transition hover:bg-amber-200"
              >
                {proceedLabel}
                <ArrowRight className="h-4 w-4" />
              </button>
            </>
          ) : (
            <div
              role="status"
              aria-live="polite"
              className="inline-flex min-h-12 items-center justify-center gap-2 rounded-full border border-white/20 bg-black/35 px-5 py-3 text-sm font-bold text-white/90 backdrop-blur-md"
            >
              <Clock3 className="h-4 w-4 text-amber-300" />
              Continue in {secondsRemaining}s
            </div>
          )}
          <p className="text-center text-[10px] text-white/60 sm:text-right">
            {mediaError ? "Ad unavailable" : "Thanks for supporting our partner"}
          </p>
        </div>
      </section>
    </div>
  );
};

export default SponsorAdModal;
