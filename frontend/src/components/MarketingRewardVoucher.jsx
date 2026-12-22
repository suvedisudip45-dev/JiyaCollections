/* eslint-disable react/prop-types */
import { CalendarDays, Gift, TicketPercent } from "lucide-react";
import { formatMarketingCardExpiry } from "../utils/marketingCardExpiry";

const formatAmount = (value) => {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount.toLocaleString() : "—";
};

const MarketingRewardVoucher = ({
  reward,
  selected = false,
  onSelect,
  disabled = false,
  disabledReason = "",
}) => {
  const benefit = reward?.benefit || reward || {};
  const benefitType = String(benefit.benefitType || "").toUpperCase();
  const isDiscount = benefitType === "DISCOUNT";
  const isVoucher = benefitType === "VOUCHER";
  const isGift = benefitType === "GIFT";
  const mainValue = isDiscount
    ? `${formatAmount(benefit.value)}%`
    : isVoucher || isGift
      ? `Rs ${formatAmount(benefit.value)}`
      : "OFFER";
  const offerLabel = isGift
    ? "GIFT VOUCHER"
    : isVoucher
      ? "CASH VOUCHER"
      : isDiscount
        ? "DISCOUNT VOUCHER"
        : "CARD OFFER";
  const campaign = reward?.campaign || {};
  const campaignName = reward?.campaignName || campaign.name || "";
  const offerDescription = benefit.description || "";
  const offerTerms = benefit.terms || "";
  const scope = String(campaign.targetScopeType || "").toUpperCase();
  const locationOffer = scope === "PROVINCE"
    ? campaign.targetProvince
    : scope === "DISTRICT"
      ? campaign.targetDistrict
      : "";
  const minimumOrderValue = Number(campaign.minOrderValue || 0);
  const offerConditions = [
    Number.isFinite(minimumOrderValue) && minimumOrderValue > 0
      ? `Min order Rs ${formatAmount(minimumOrderValue)}`
      : "",
    locationOffer ? `At ${locationOffer}` : "",
  ].filter(Boolean).join(" · ");
  const claimedAt = reward?.claimedAt || benefit.claimedAt;
  const rewardExpiresAt = reward?.rewardExpiresAt || benefit.rewardExpiresAt;
  const expiryLabel = rewardExpiresAt
    ? `Use by ${formatMarketingCardExpiry(new Date(rewardExpiresAt))}`
    : !claimedAt && Number(benefit.rewardValidityDays) > 0
      ? `Valid ${benefit.rewardValidityDays} days after claim`
      : "No reward expiry";
  const selectable = typeof onSelect === "function";
  const voucherContent = (
    <span className={`block overflow-hidden rounded-lg border border-sky-200 shadow-sm ${disabled ? "bg-slate-50" : "bg-white"}`}>
      <span className="flex items-center justify-between gap-2 bg-[#123f78] px-2.5 py-1.5 text-white">
        <span className="flex min-w-0 items-center gap-1.5">
          {isGift ? <Gift size={13} className="shrink-0" /> : <TicketPercent size={13} className="shrink-0" />}
          <span className="truncate text-[9px] font-black uppercase tracking-[0.12em]">{offerLabel}</span>
        </span>
        {selected && <span className="shrink-0 rounded bg-white/15 px-1.5 py-0.5 text-[9px] font-bold">SELECTED</span>}
      </span>

      <span className="flex min-w-0">
        <span className="flex w-[76px] shrink-0 flex-col items-center justify-center bg-sky-50 px-1.5 py-2 text-center">
          <span className="text-sm font-black leading-tight text-[#123f78]">{mainValue}</span>
          <span className="mt-0.5 text-[8px] font-bold uppercase tracking-wide text-slate-500">
            {isGift ? "gift value" : isDiscount || isVoucher ? "off" : "reward"}
          </span>
        </span>
        <span className="min-w-0 flex-1 border-l border-dashed border-sky-200 px-2.5 py-2">
          <span className="block truncate text-[11px] font-extrabold leading-tight text-slate-900" title={benefit.name || "Reward"}>
            {benefit.name || "Reward"}
          </span>
          {offerDescription && (
            <span className="mt-0.5 block truncate text-[10px] leading-tight text-slate-600" title={offerDescription}>
              {offerDescription}
            </span>
          )}
          {offerTerms && (
            <span className="mt-0.5 block truncate text-[9px] leading-tight text-slate-500" title={offerTerms}>
              Terms: {offerTerms}
            </span>
          )}
          {campaignName && (
            <span className="mt-0.5 block truncate text-[9px] text-slate-500" title={campaignName}>
              {campaignName}
            </span>
          )}
          {offerConditions && (
            <span className="mt-0.5 block truncate text-[9px] leading-tight text-slate-500" title={offerConditions}>
              {offerConditions}
            </span>
          )}
        </span>
      </span>

      <span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-sky-100 px-2.5 py-1.5 text-[9px] font-semibold text-slate-600">
        <span className="truncate">
          {benefit.productTier && benefit.productTier !== "ALL"
            ? `${benefit.productTier} tier`
            : "All product tiers"}
          {isDiscount && benefit.maxDiscountAmount
            ? ` · max Rs ${formatAmount(benefit.maxDiscountAmount)}`
            : ""}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-amber-50 px-2.5 py-1 text-[10px] font-black text-amber-900 ring-1 ring-amber-200">
          <CalendarDays size={12} />
          <span>{expiryLabel}</span>
        </span>
      </span>
      {disabledReason && (
        <span className="block border-t border-amber-100 bg-amber-50 px-2.5 py-1 text-[9px] font-semibold leading-tight text-amber-800">
          {disabledReason}
        </span>
      )}
    </span>
  );

  if (!selectable) {
    return <div className={`min-w-0 ${disabled ? "opacity-75" : ""}`} aria-disabled={disabled || undefined}>{voucherContent}</div>;
  }

  return (
    <button
      type="button"
      aria-pressed={selected}
      aria-label={`${benefit.name || offerLabel}, ${mainValue}${isDiscount ? " off" : ""}, ${expiryLabel}${disabledReason ? `, unavailable: ${disabledReason}` : ""}`}
      onClick={onSelect}
      disabled={disabled}
      className={`block w-full min-w-0 rounded-lg text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-600 focus-visible:ring-offset-2 ${
        disabled
          ? "cursor-not-allowed opacity-75"
          : selected ? "ring-2 ring-orange-500 ring-offset-1" : "hover:ring-1 hover:ring-sky-400"
      }`}
    >
      {voucherContent}
    </button>
  );
};

export default MarketingRewardVoucher;
