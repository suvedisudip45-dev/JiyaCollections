import { useEffect, useState } from "react";

const STORAGE_KEY = "jiya-storefront-cookie-consent-v2";
const OPEN_EVENT = "cookie-consent:open";
const CONSENT_VERSION = 2;
const CONSENT_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;
const SHOW_SETTINGS_SHORTCUT = false;

const readConsent = () => {
  const stored = localStorage.getItem(STORAGE_KEY);
  if (!stored) return null;

  let parsed;
  try {
    parsed = JSON.parse(stored);
  } catch (error) {
    console.warn("Stored cookie consent could not be read; asking again.", error);
    return null;
  }

  const updatedAt = Date.parse(parsed?.updatedAt);
  if (
    parsed?.version !== CONSENT_VERSION
    || !Number.isFinite(updatedAt)
    || Date.now() - updatedAt < 0
    || Date.now() - updatedAt > CONSENT_MAX_AGE_MS
  ) {
    return null;
  }

  return {
    necessary: true,
    analytics: parsed.analytics === true,
    marketing: parsed.marketing === true,
  };
};

const getInitialState = () => {
  try {
    const consent = readConsent();
    return {
      consent,
      analytics: consent?.analytics ?? false,
      marketing: consent?.marketing ?? false,
      storageError: "",
    };
  } catch (error) {
    console.error("Unable to read cookie consent from browser storage.", error);
    return {
      consent: null,
      analytics: false,
      marketing: false,
      storageError: "Browser storage is unavailable, so your choice cannot be remembered.",
    };
  }
};

const CookieConsent = () => {
  const [initialState] = useState(getInitialState);
  const [consent, setConsent] = useState(initialState.consent);
  const [view, setView] = useState(initialState.consent ? "closed" : "prompt");
  const [analytics, setAnalytics] = useState(initialState.analytics);
  const [marketing, setMarketing] = useState(initialState.marketing);
  const [storageError, setStorageError] = useState(initialState.storageError);
  const analyticsId = "storefront-cookie-analytics";
  const marketingId = "storefront-cookie-marketing";

  useEffect(() => {
    const openPreferences = () => {
      setAnalytics(consent?.analytics ?? false);
      setMarketing(consent?.marketing ?? false);
      setView("preferences");
    };
    window.addEventListener(OPEN_EVENT, openPreferences);
    return () => window.removeEventListener(OPEN_EVENT, openPreferences);
  }, [consent]);

  useEffect(() => {
    if (view === "closed") return undefined;
    const closeOnEscape = (event) => {
      if (event.key === "Escape") setView("closed");
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [view]);

  const saveConsent = (analyticsAllowed, marketingAllowed) => {
    const nextConsent = {
      version: CONSENT_VERSION,
      necessary: true,
      analytics: analyticsAllowed,
      marketing: marketingAllowed,
      updatedAt: new Date().toISOString(),
    };

    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(nextConsent));
    } catch (error) {
      console.error("Unable to save cookie consent in browser storage.", error);
      setStorageError("Your choice could not be saved. Enable browser storage and try again.");
      return;
    }

    const savedConsent = {
      necessary: true,
      analytics: analyticsAllowed,
      marketing: marketingAllowed,
    };
    setConsent(savedConsent);
    setAnalytics(analyticsAllowed);
    setMarketing(marketingAllowed);
    setView("closed");
    setStorageError("");
    window.dispatchEvent(new CustomEvent("cookie-consent:updated", { detail: savedConsent }));
  };

  const openPreferences = () => {
    setAnalytics(consent?.analytics ?? false);
    setMarketing(consent?.marketing ?? false);
    setView("preferences");
  };

  return (
    <>
      {view !== "closed" && (
        <div className="fixed inset-0 z-[10000] flex items-end justify-start bg-black/90 px-7 pb-0 pt-5 sm:p-7">
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="storefront-cookie-title"
            className="cookie-consent-dialog relative min-h-[250px] max-h-[calc(100vh-1.25rem)] w-full max-w-[420px] overflow-y-auto rounded-xl border border-transparent bg-white px-8 pb-8 pt-7 text-[#18182b] shadow-2xl sm:p-7"
          >
            <button
              type="button"
              onClick={() => setView("closed")}
              aria-label="Close cookie settings"
              className="cookie-consent-close absolute right-7 top-6 inline-flex h-8 w-8 items-center justify-center rounded text-3xl leading-none text-[#18182b] hover:bg-gray-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#18182b]"
            >
              <svg aria-hidden="true" viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
            <h2 id="storefront-cookie-title" className="pr-10 text-2xl font-bold tracking-tight">
              {view === "policy" ? "Cookie Policy" : "Cookies Settings"}
            </h2>

            {view === "prompt" && (
              <>
                <p className="cookie-consent-description mt-3 text-sm leading-[1.4] text-[#252535]">
                  We use cookies and similar technologies to improve your experience. By clicking Accept,
                  you agree to this, as outlined in our{" "}
                  <button
                    type="button"
                    onClick={() => setView("policy")}
                    className="underline underline-offset-2 hover:text-black"
                  >
                    Cookie Policy
                  </button>.
                </p>
                {storageError && <p role="alert" className="mt-3 text-sm text-red-700">{storageError}</p>}
                <div className="mt-6 flex gap-4">
                  <button
                    type="button"
                    onClick={() => saveConsent(true, true)}
                    className="min-h-[52px] flex-1 rounded-lg bg-[#19192e] px-4 py-3 text-base font-bold text-white hover:bg-[#2a2a44] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#19192e]"
                  >
                    Accept
                  </button>
                  <button
                    type="button"
                    onClick={openPreferences}
                    className="min-h-[52px] flex-1 rounded-lg bg-[#f0eff2] px-4 py-3 text-base font-bold text-[#19192e] hover:bg-[#e6e5e9] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#19192e]"
                  >
                    Preferences
                  </button>
                </div>
              </>
            )}

            {view === "preferences" && (
              <div className="mt-4 space-y-3">
                <p className="text-sm leading-5 text-slate-600">
                  Choose which optional technologies this portal may use. Your settings are saved on this device for 180 days.
                </p>
                <label className="flex cursor-not-allowed items-start gap-3 rounded-lg border border-slate-200 p-3">
                  <input type="checkbox" checked disabled className="mt-1 accent-[#19192e]" />
                  <span>
                    <span className="block text-sm font-semibold">Necessary (always on)</span>
                    <span className="block text-xs leading-5 text-slate-600">Required for sign-in, security, and core portal functions.</span>
                  </span>
                </label>
                <label htmlFor={analyticsId} className="flex cursor-pointer items-start gap-3 rounded-lg border border-slate-200 p-3">
                  <input id={analyticsId} type="checkbox" checked={analytics} onChange={(event) => setAnalytics(event.target.checked)} className="mt-1 accent-[#19192e]" />
                  <span>
                    <span className="block text-sm font-semibold">Analytics</span>
                    <span className="block text-xs leading-5 text-slate-600">Optional usage measurement technologies.</span>
                  </span>
                </label>
                <label htmlFor={marketingId} className="flex cursor-pointer items-start gap-3 rounded-lg border border-slate-200 p-3">
                  <input id={marketingId} type="checkbox" checked={marketing} onChange={(event) => setMarketing(event.target.checked)} className="mt-1 accent-[#19192e]" />
                  <span>
                    <span className="block text-sm font-semibold">Marketing</span>
                    <span className="block text-xs leading-5 text-slate-600">Optional marketing technologies.</span>
                  </span>
                </label>
                {storageError && <p role="alert" className="text-sm text-red-700">{storageError}</p>}
                <div className="flex flex-wrap justify-end gap-2 pt-2">
                  <button type="button" onClick={() => saveConsent(false, false)} className="rounded-lg bg-[#f0eff2] px-3 py-2 text-sm font-semibold text-[#19192e] hover:bg-[#e6e5e9]">Reject optional</button>
                  <button type="button" onClick={() => saveConsent(analytics, marketing)} className="rounded-lg bg-[#f0eff2] px-3 py-2 text-sm font-semibold text-[#19192e] hover:bg-[#e6e5e9]">Save preferences</button>
                  <button type="button" onClick={() => saveConsent(true, true)} className="rounded-lg bg-[#19192e] px-3 py-2 text-sm font-semibold text-white hover:bg-[#2a2a44]">Accept</button>
                </div>
              </div>
            )}

            {view === "policy" && (
              <div className="mt-4 space-y-3 text-sm leading-6 text-slate-600">
                <p>Necessary cookies and browser storage support sign-in, security, and essential portal features.</p>
                <p>Optional analytics and marketing technologies are disabled unless you enable them in Preferences. This portal currently does not load analytics or advertising trackers.</p>
                <p>Your consent choice is stored separately for this portal for up to 180 days. You can reopen these settings at any time.</p>
                <button type="button" onClick={() => setView("prompt")} className="rounded-lg bg-[#f0eff2] px-4 py-2 text-sm font-semibold text-[#19192e] hover:bg-[#e6e5e9]">Back to settings</button>
              </div>
            )}
          </section>
        </div>
      )}
      {SHOW_SETTINGS_SHORTCUT && view === "closed" && (
        <button
          type="button"
          onClick={openPreferences}
          className="fixed bottom-4 right-4 z-[70] rounded-full border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 shadow-lg hover:bg-slate-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
        >
          Cookie settings
        </button>
      )}
    </>
  );
};

export default CookieConsent;
