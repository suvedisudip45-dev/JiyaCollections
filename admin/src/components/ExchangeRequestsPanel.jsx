import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import PropTypes from "prop-types";
import { toast } from "react-toastify";
import { Link } from "react-router-dom";
import { backendUrl, currency } from "../App";

const REASON_LABELS = {
  SIZE_OR_FIT: "Size or fit",
  DEFECTIVE: "Defective product",
  WRONG_ITEM: "Wrong item",
  DAMAGED_IN_TRANSIT: "Damaged in transit",
  OTHER: "Other",
};

const STATUS_STYLES = {
  REQUESTED: "bg-amber-50 text-amber-800 border-amber-200",
  APPROVED: "bg-blue-50 text-blue-800 border-blue-200",
  NCM_SUBMISSION_UNKNOWN: "bg-orange-50 text-orange-800 border-orange-200",
  NCM_WAYBILLS_VERIFYING: "bg-orange-50 text-orange-800 border-orange-200",
  NCM_MANUAL_REQUIRED: "bg-orange-50 text-orange-800 border-orange-200",
  NCM_CREATED: "bg-blue-50 text-blue-800 border-blue-200",
  RETURN_PICKUP_COMPLETE: "bg-cyan-50 text-cyan-800 border-cyan-200",
  RETURN_RECEIVED: "bg-indigo-50 text-indigo-800 border-indigo-200",
  INSPECTED: "bg-violet-50 text-violet-800 border-violet-200",
  COMPLETED: "bg-emerald-50 text-emerald-800 border-emerald-200",
  REJECTED: "bg-rose-50 text-rose-800 border-rose-200",
  NCM_REJECTED: "bg-rose-50 text-rose-800 border-rose-200",
};

const formatMoney = (amount) => `${currency}${Number(amount || 0).toLocaleString("en-NP")}`;
const formatDate = (date) => date ? new Date(date).toLocaleString() : "Not recorded";
const formatOrderDate = (date) => date ? new Date(Number(date)).toLocaleDateString() : "Not recorded";
const readable = (value) => String(value || "").replace(/_/g, " ");
const periodLabel = (journalEntry) => journalEntry
  ? `${journalEntry.accountingPeriod?.periodName || "Period unavailable"}${journalEntry.fiscalYear?.name ? ` ${journalEntry.fiscalYear.name}` : ""}`
  : null;

const ExchangeRequestsPanel = ({ token }) => {
  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [decisionReasons, setDecisionReasons] = useState({});
  const [replacementCodAmounts, setReplacementCodAmounts] = useState({});
  const [inspectionForms, setInspectionForms] = useState({});
  const [ncmResolutionForms, setNcmResolutionForms] = useState({});
  const [manualWaybillForms, setManualWaybillForms] = useState({});
  const [replacementVerificationForms, setReplacementVerificationForms] = useState({});
  const [createForm, setCreateForm] = useState({ orderId: "", productId: "", size: "", color: "", quantity: 1, reasonCode: "DEFECTIVE", reasonDetails: "" });
  const [showCreateForm, setShowCreateForm] = useState(false);

  const fetchRequests = useCallback(async () => {
    try {
      setLoading(true);
      const response = await axios.get(`${backendUrl}/api/returns/exchange/admin`, {
        headers: { token },
      });
      if (response.data.success) setRequests(response.data.requests || []);
      else toast.error(response.data.message || "Unable to load exchange requests");
    } catch (error) {
      toast.error(error.response?.data?.message || "Unable to load exchange requests");
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (token) fetchRequests();
  }, [token, fetchRequests]);

  const postAction = async (requestId, path, payload, successMessage) => {
    if (busyId) return;
    setBusyId(requestId);
    try {
      const response = await axios.post(`${backendUrl}/api/returns/exchange/admin/${requestId}/${path}`, payload, {
        headers: { token },
      });
      if (response.data.success) {
        const request = response.data.request;
        const latestStatuses = response.data.latestNcmStatuses;
        const latestStatusMessage = latestStatuses
          ? `Latest NCM statuses · Return: ${latestStatuses.return || "none"} · Replacement: ${latestStatuses.replacement || "none"}`
          : "";
        if (response.data.partial) {
          toast.warning(`${response.data.message || "NCM exchange history was only partially reconciled. Review skipped entries."}${path === "reconcile" ? ` ${latestStatusMessage}` : ""}`);
        } else if (path === "reconcile" && latestStatuses) {
          toast.success(latestStatusMessage);
        } else if (request?.status === "NCM_REJECTED") toast.error(request.ncmSubmissionError || "NCM rejected the exchange request");
        else if (request?.status === "NCM_SUBMISSION_UNKNOWN") toast.warning("NCM outcome is unknown. Reconcile with the carrier before retrying.");
        else if (request?.status === "NCM_MANUAL_REQUIRED") toast.warning("NCM requires manual exchange creation because it cannot apply the selected items or variant automatically.");
        else if (request?.status === "APPROVED_FOR_DISTRIBUTOR") toast.success("Exchange approved and assigned to the distributor for return pickup and replacement delivery.");
        else if (response.data.ncmSubmission === "AWAITING_DISTRIBUTOR_SETTLEMENT") toast.info("Exchange approved. NCM submission will start after the distributor payment or refund is verified.");
        else if (response.data.ncmSubmission === "NCM_CREATED") toast.success("Payment evidence verified and the NCM exchange was created.");
        else if (response.data.ncmSubmission === "NCM_SUBMISSION_UNKNOWN") toast.warning("Payment evidence verified, but the NCM exchange outcome is unknown. Reconcile with NCM.");
        else if (response.data.ncmSubmission === "NCM_REJECTED") toast.error("Payment evidence verified, but NCM rejected the exchange.");
        else toast.success(successMessage);
        await fetchRequests();
      } else {
        toast.error(response.data.message || "Exchange action failed");
      }
    } catch (error) {
      toast.error(error.response?.data?.message || "Exchange action failed");
      await fetchRequests();
    } finally {
      setBusyId("");
    }
  };

  const createExchange = async (event) => {
    event.preventDefault();
    if (!createForm.orderId || !createForm.productId || Number(createForm.quantity) < 1) return;
    setBusyId("create");
    try {
      const response = await axios.post(`${backendUrl}/api/returns/exchange/admin`, {
        orderId: createForm.orderId.trim(),
        requestKey: crypto.randomUUID(),
        reasonCode: createForm.reasonCode,
        reasonDetails: createForm.reasonDetails.trim(),
        items: [{ productId: createForm.productId.trim(), size: createForm.size.trim(), color: createForm.color.trim(), quantity: Number(createForm.quantity) }],
      }, { headers: { token } });
      if (!response.data.success) throw new Error(response.data.message || "Unable to create exchange request");
      toast.success("Exchange request created for admin review.");
      setCreateForm({ orderId: "", productId: "", size: "", color: "", quantity: 1, reasonCode: "DEFECTIVE", reasonDetails: "" });
      setShowCreateForm(false);
      await fetchRequests();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to create exchange request");
    } finally {
      setBusyId("");
    }
  };

  const inspect = (request) => {
    const form = inspectionForms[request.id] || { result: "RESTOCKABLE", notes: "" };
    postAction(request.id, "inspection", form, "Return inspection recorded");
  };

  if (loading) return <div className="py-12 text-center text-sm text-slate-500">Loading exchange requests...</div>;
  return (
    <div className="space-y-3 py-4">
      <div className="flex items-center justify-between">
        <p className="text-xs text-slate-500">{requests.length} exchange request{requests.length === 1 ? "" : "s"}</p>
        <div className="flex gap-2">
          <button onClick={() => setShowCreateForm((value) => !value)} className="px-3 py-1.5 bg-slate-900 text-white rounded-md text-xs font-semibold">{showCreateForm ? "Close form" : "Create exchange"}</button>
          <button onClick={fetchRequests} className="px-3 py-1.5 border border-slate-300 rounded-md text-xs font-semibold text-slate-700">Refresh</button>
        </div>
      </div>
      {showCreateForm && (
        <form onSubmit={createExchange} className="grid gap-2 border border-slate-200 rounded-lg bg-slate-50 p-3 sm:grid-cols-2">
          <input required value={createForm.orderId} onChange={(event) => setCreateForm({ ...createForm, orderId: event.target.value })} className="border border-slate-300 rounded-md px-3 py-2 text-xs" placeholder="Delivered order ID" />
          <input required value={createForm.productId} onChange={(event) => setCreateForm({ ...createForm, productId: event.target.value })} className="border border-slate-300 rounded-md px-3 py-2 text-xs" placeholder="Purchased product ID" />
          <div className="grid grid-cols-3 gap-2">
            <input value={createForm.size} onChange={(event) => setCreateForm({ ...createForm, size: event.target.value })} className="min-w-0 border border-slate-300 rounded-md px-2 py-2 text-xs" placeholder="Size" />
            <input value={createForm.color} onChange={(event) => setCreateForm({ ...createForm, color: event.target.value })} className="min-w-0 border border-slate-300 rounded-md px-2 py-2 text-xs" placeholder="Color" />
            <input type="number" min="1" step="1" required value={createForm.quantity} onChange={(event) => setCreateForm({ ...createForm, quantity: event.target.value })} className="min-w-0 border border-slate-300 rounded-md px-2 py-2 text-xs" aria-label="Quantity" />
          </div>
          <select value={createForm.reasonCode} onChange={(event) => setCreateForm({ ...createForm, reasonCode: event.target.value })} className="border border-slate-300 rounded-md px-3 py-2 text-xs">
            <option value="SIZE_OR_FIT">Size or fit</option><option value="DEFECTIVE">Defective product</option><option value="WRONG_ITEM">Wrong item</option><option value="DAMAGED_IN_TRANSIT">Damaged in transit</option><option value="OTHER">Other</option>
          </select>
          <input value={createForm.reasonDetails} onChange={(event) => setCreateForm({ ...createForm, reasonDetails: event.target.value })} className="border border-slate-300 rounded-md px-3 py-2 text-xs sm:col-span-2" placeholder="Admin note or customer explanation" />
          <button disabled={busyId === "create"} className="justify-self-end px-3 py-2 bg-blue-800 text-white rounded-md text-xs font-bold disabled:opacity-50 sm:col-span-2">Create request for review</button>
        </form>
      )}
      {!requests.length && <div className="py-12 text-center text-sm text-slate-500">No exchange requests yet.</div>}
      {requests.map((request) => {
        const items = Array.isArray(request.items) ? request.items : [];
        const decisionReason = decisionReasons[request.id] || "";
        const replacementCodAmount = replacementCodAmounts[request.id] ??
          String(request.priceDifferenceCodAmount ?? Math.max(0, Number(request.priceDifference || 0)));
        const waivedUpgradeAmount = Math.max(
          0,
          Number(request.priceDifference || 0) - Number(request.priceDifferenceCodAmount || 0),
        );
        const inspection = inspectionForms[request.id] || { result: "RESTOCKABLE", notes: "" };
        const ncmResolution = ncmResolutionForms[request.id] || {
          outcome: "FOUND",
          ncmReturnOrderId: "",
          ncmReplacementOrderId: "",
          returnPickupMode: "CUSTOMER_DOOR_PICKUP",
          reason: "",
        };
        const manualWaybills = manualWaybillForms[request.id] || {
          ncmReturnOrderId: "",
          ncmReplacementOrderId: "",
          returnPickupMode: "CUSTOMER_DOOR_PICKUP",
          reason: "",
          replacementItemsVerified: false,
        };
        const replacementVerification = replacementVerificationForms[request.id] || {
          reason: "",
          verifiedInNcmPortal: false,
        };
        const isNcmRoute = request.deliveryRoute === "NCM";
        const isDistributorRoute = request.deliveryRoute === "DISTRIBUTOR";
        const awaitingDistributorSettlement = isNcmRoute &&
          Number(request.priceDifference || 0) < 0 &&
          !request.distributorCashEvents?.some((event) =>
            event.eventType === "EXCHANGE_DOWNGRADE_REFUND" &&
            event.status === "VERIFIED" &&
            Number(event.amount) === Math.abs(Number(request.priceDifference)),
          );
        const hasNcmCreateAttempt = request.ncmAttempts?.some((attempt) => attempt.operation === "CREATE_EXCHANGE");
        const canSubmitApprovedNcm = isNcmRoute &&
          request.status === "APPROVED" &&
          !awaitingDistributorSettlement &&
          !request.ncmReturnOrderId &&
          !request.ncmReplacementOrderId &&
          !request.ncmSubmissionAttemptedAt &&
          !hasNcmCreateAttempt;
        const statusClass = STATUS_STYLES[request.status] || "bg-slate-50 text-slate-700 border-slate-200";
        const canInspect = isNcmRoute && request.manufacturerReceivedAt && !request.inspectedAt;
        const canRetryReturnPickupAddress = isNcmRoute &&
          request.status === "NCM_CREATED" &&
          [
            "NCM_RETURN_PICKUP_ADDRESS_UPDATE_FAILED:",
            "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED:",
            "NCM_EXCHANGE_COD_AMOUNT_UNAVAILABLE:",
            "NCM_EXCHANGE_REPLACEMENT_RECIPIENT_INCOMPLETE:",
            "NCM_EXCHANGE_REPLACEMENT_RECIPIENT_MISMATCH:",
            "NCM_WAYBILL_LABEL_LOOKUP_FAILED:",
            "NCM_WAYBILL_LABEL_INVALID:",
          ].some((prefix) => String(request.ncmSubmissionError || "").startsWith(prefix));
        const canResolveNcm = isNcmRoute && (request.status === "NCM_SUBMISSION_UNKNOWN" || (
          request.status === "SUBMITTING" && Date.now() - new Date(request.ncmSubmissionAttemptedAt || 0).getTime() >= 120000
        ));
        const canRecoverWaybillVerification = isNcmRoute &&
          request.status === "NCM_WAYBILLS_VERIFYING" &&
          Date.now() - new Date(request.updatedAt || 0).getTime() >= 120000;
        const canManuallyRegisterWaybills = isNcmRoute &&
          !awaitingDistributorSettlement &&
          (["NCM_REJECTED", "NCM_MANUAL_REQUIRED"].includes(request.status) || canRecoverWaybillVerification);
        const canVerifyReplacement = isNcmRoute &&
          request.ncmReplacementOrderId &&
          request.ncmReplacementVerificationStatus !== "VERIFIED";
        const registeredWaybillsEvent = request.events?.filter((event) => event.eventType === "NCM_EXCHANGE_WAYBILLS_REGISTERED").at(-1);
        const registeredReturnPickupMode = registeredWaybillsEvent?.metadata?.returnPickupMode;
        const requestEvent = request.events?.find((event) => event.eventType === "REQUESTED");
        const marketingCardReward = requestEvent?.metadata?.marketingCardReward;

        return (
          <article key={request.id} className="border border-slate-200 rounded-lg bg-white p-4 space-y-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-bold text-slate-900">Exchange {request.id.slice(0, 8).toUpperCase()}</h3>
                  <span className={`px-2 py-0.5 border rounded-full text-[10px] font-bold uppercase ${statusClass}`}>
                    {request.status.replace(/_/g, " ")}
                  </span>
                </div>
                <p className="text-xs text-slate-500 mt-1">Order #{request.order?.orderReference || request.orderId} · Requested {formatDate(request.createdAt)}</p>
                <p className="mt-1 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                  Requested by {readable(requestEvent?.actorRole || "UNKNOWN")}
                </p>
              </div>
              <p className="text-xs font-semibold text-slate-700">Lifetime returned units: {request.lifetimeReturnedUnits}</p>
            </div>

            <div className={`rounded-md border p-3 text-xs ${isNcmRoute ? "border-blue-200 bg-blue-50 text-blue-950" : isDistributorRoute ? "border-violet-200 bg-violet-50 text-violet-950" : "border-amber-200 bg-amber-50 text-amber-950"}`}>
              <p className="font-bold">
                {isNcmRoute ? "NCM handles this exchange" : isDistributorRoute ? "Assigned distributor handles this exchange" : "Delivery route not recorded"}
              </p>
              {isNcmRoute && request.ncmReplacementVerificationStatus && (
                <p className="mt-2 font-semibold">
                  NCM replacement verification: {readable(request.ncmReplacementVerificationStatus)}
                </p>
              )}
              <p className="mt-1">
                {isNcmRoute
                  ? "NCM creates separate return and replacement waybills. The return leg uses zero COD; any approved upgrade difference is collected by NCM as COD on the replacement leg. NCM carrier fees remain merchant costs."
                  : isDistributorRoute
                    ? `Approval assigns this request to distributor ${request.distributorId || "(profile unavailable)"}. The distributor receives and inspects the return, then dispatches and delivers the reserved replacement.`
                    : "Verify the original delivery method. The backend will resolve the current order route during approval."}
              </p>
            </div>
            {marketingCardReward && (
              <div className={`rounded-md border p-3 text-xs ${marketingCardReward.partnerBenefitProvided || marketingCardReward.ownStoreBenefitApplied ? "border-amber-300 bg-amber-50 text-amber-950" : "border-slate-200 bg-slate-50 text-slate-800"}`}>
                <p className="font-bold">Marketing card / reward status at exchange request</p>
                <p className="mt-1">
                  Card {marketingCardReward.cardCode || marketingCardReward.cardId} · Physical status: {readable(marketingCardReward.cardStatus)} · Reward: {marketingCardReward.benefitName || "No benefit"} · Status: {readable(marketingCardReward.rewardStatus)}
                </p>
                {marketingCardReward.exchangeLocked && <p className="mt-1">The reward is temporarily locked during this exchange and will be available again if it was not already used.</p>}
                {marketingCardReward.partnerBenefitProvided && (
                  <p className="mt-1 font-bold text-rose-800">The marketing partner already provided this benefit{marketingCardReward.benefitProvidedAt ? ` on ${formatDate(marketingCardReward.benefitProvidedAt)}` : ""}. The original card stays with the exchange; no new card is required.</p>
                )}
                {marketingCardReward.ownStoreBenefitApplied && (
                  <p className="mt-1 font-semibold">
                    {marketingCardReward.ownStoreRewardEntitlementStatus === "ASSIGNED"
                      ? "The Own Store gift has already been assigned to another order."
                      : "The Own Store reward was already applied at checkout"}
                    {marketingCardReward.benefitProvidedAt ? ` on ${formatDate(marketingCardReward.benefitProvidedAt)}` : ""}. The original card stays with the exchange; no new card is required.
                  </p>
                )}
                {!marketingCardReward.partnerBenefitProvided && !marketingCardReward.ownStoreBenefitApplied && (
                  <p className="mt-1">The original card and reward stay with the exchange; no new card is required.</p>
                )}
              </div>
            )}
            {awaitingDistributorSettlement && ["APPROVED", "NCM_MANUAL_REQUIRED", "NCM_REJECTED"].includes(request.status) && (
              <p className="rounded-md border border-amber-200 bg-amber-50 p-2 text-xs font-semibold text-amber-900">
              {request.status === "APPROVED"
                ? "NCM submission is on hold until the distributor's exact-amount customer refund is verified."
                : "NCM waybill registration is on hold until the distributor's exact-amount customer refund is verified."}
              </p>
            )}

            <div className="grid gap-3 text-xs sm:grid-cols-3">
              <div><p className="text-slate-400">Customer</p><p className="font-semibold text-slate-800">{request.customer?.name || request.customerName}</p><p className="text-slate-500">{request.customer?.phone || request.customerPhone || "No phone"}</p></div>
              <div><p className="text-slate-400">Manufacturer</p><p className="font-semibold text-slate-800">{request.manufacturerName || "Not assigned"}</p></div>
              <div><p className="text-slate-400">Return reason</p><p className="font-semibold text-slate-800">{REASON_LABELS[request.reasonCode] || request.reasonCode}</p><p className="text-slate-600">{request.reasonDetails || "No extra details"}</p></div>
            </div>

            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <p className="text-[10px] font-bold uppercase text-slate-500">Financial &amp; accounting summary</p>
              <div className="mt-2 grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
                <p><span className="text-slate-400">Original invoice</span><br /><span className="font-semibold text-slate-800">{formatMoney(request.order?.amount)} · {formatOrderDate(request.order?.date)}</span></p>
                <p><span className="text-slate-400">Replacement value</span><br /><span className="font-semibold text-slate-800">{formatMoney(request.replacementTotalValue)}</span></p>
                <p><span className="text-slate-400">Requested item value</span><br /><span className="font-semibold text-slate-800">{formatMoney(request.originalTotalValue)} · Difference {formatMoney(request.priceDifference)}</span></p>
                <p><span className="text-slate-400">Route / logistics</span><br /><span className="font-semibold text-slate-800">{isNcmRoute ? "NCM Courier" : isDistributorRoute ? "Distributor Self-Delivery" : "Unconfirmed"} · {formatMoney(request.ncmTotalCharge ?? request.logisticsSettlementAmount)}</span><br /><span className="text-slate-500">Payer: {isNcmRoute ? request.ncmChargePayer || "MERCHANT" : isDistributorRoute ? "MERCHANT" : "Unconfirmed"}</span></p>
              </div>
              {isNcmRoute && Number(request.priceDifference || 0) > 0 && (
                <p className="mt-2 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
                  Customer upgrade COD: {formatMoney(request.priceDifferenceCodAmount)} on replacement waybill #{request.ncmReplacementOrderId || "created after approval"}. NCM collects this amount from the customer at delivery; waived upgrade difference: {formatMoney(waivedUpgradeAmount)}. The return waybill remains zero COD; reconcile NCM&apos;s actual remittance separately from the original order.
                </p>
              )}
              {isNcmRoute && Number(request.priceDifference || 0) < 0 && (
                <p className="mt-2 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
                  Customer refund: {formatMoney(Math.abs(Number(request.priceDifference)))}. The assigned distributor pays the customer and submits screenshot evidence for Admin verification; the resulting amount is payable to the distributor.
                </p>
              )}
              {request.distributorCashEvents?.map((payment) => (
                <div key={payment.id} className="mt-2 rounded-md border border-slate-200 bg-white p-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-slate-800">
                      {payment.eventType === "EXCHANGE_UPGRADE_COLLECTION" ? "Upgrade collected" : "Downgrade refunded"} · {formatMoney(payment.amount)} · {readable(payment.status)}
                    </span>
                    {payment.evidenceUrl && <a href={payment.evidenceUrl} target="_blank" rel="noreferrer" className="font-semibold text-blue-700 underline">View payment screenshot</a>}
                  </div>
                  {payment.externalReference && <p className="mt-1 text-slate-500">Reference: {payment.externalReference}</p>}
                  {payment.status === "PENDING_VERIFICATION" && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button disabled={busyId === request.id} onClick={() => postAction(request.id, "payment-review", { cashEventId: payment.id, decision: "VERIFY" }, "Distributor payment evidence verified")} className="rounded-md bg-emerald-700 px-2 py-1.5 font-bold text-white disabled:opacity-50">Verify payment</button>
                      <button disabled={busyId === request.id} onClick={() => postAction(request.id, "payment-review", { cashEventId: payment.id, decision: "REJECT", reviewNotes: decisionReasons[request.id] || "" }, "Payment evidence rejected")} className="rounded-md bg-rose-700 px-2 py-1.5 font-bold text-white disabled:opacity-50">Reject evidence</button>
                    </div>
                  )}
                </div>
              ))}
              {request.journalEntry ? (
                <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-slate-200 pt-2 text-xs">
                  <Link to={`/journal-entries?search=${encodeURIComponent(request.journalEntry.journalNumber)}`} className="font-bold text-blue-700 underline">
                    Journal {request.journalEntry.journalNumber}
                  </Link>
                  <span className="text-emerald-700">Posted to period: {periodLabel(request.journalEntry)}</span>
                </div>
              ) : (
                <p className="mt-3 border-t border-slate-200 pt-2 text-xs font-semibold text-amber-800">Exchange accounting journal not posted yet.</p>
              )}
            </div>

            <div className="border-t border-slate-100 pt-3">
              <p className="text-[10px] font-bold uppercase text-slate-400 mb-1">Requested items</p>
              <div className="space-y-1">
                {items.map((item, index) => (
                  <div key={`${item.productId}-${index}`} className="flex flex-wrap justify-between gap-2 text-xs text-slate-700">
                    <span>{item.name} · {item.size || "One size"} {item.color ? `· ${item.color}` : ""} · Qty {item.quantity}</span>
                    <span>{formatMoney(item.unitPrice)} each</span>
                  </div>
                ))}
              </div>
            </div>

            <div className="border-t border-slate-100 pt-3">
              <p className="text-[10px] font-bold uppercase text-slate-400 mb-1">Replacement plan</p>
              <div className="space-y-1 text-xs text-slate-700">
                {(Array.isArray(request.replacementItems) && request.replacementItems.length ? request.replacementItems : items).map((item, index) => (
                  <p key={`${item.productId}-${index}`}>{item.name || "Product"} · {item.size || "One size"}{item.color ? ` · ${item.color}` : ""} · Qty {item.quantity}</p>
                ))}
                <p className="font-semibold">Estimated price adjustment: {formatMoney(request.priceDifference || 0)}</p>
                {request.replacementStockReservedAt && <p className="text-emerald-700">Replacement stock reserved {formatDate(request.replacementStockReservedAt)}{request.replacementStockConsumedAt ? ` · consumed ${formatDate(request.replacementStockConsumedAt)}` : request.replacementStockReleasedAt ? ` · released ${formatDate(request.replacementStockReleasedAt)}` : ""}</p>}
                {isNcmRoute && <p className="text-amber-800">NCM exchange-create accepts the original order ID only. Verify the NCM replacement waybill matches this reserved variant before fulfillment.</p>}
                {isDistributorRoute && <p className="text-violet-800">The distributor portal provides the receive/inspect, dispatch, and delivered steps. Reserved replacement stock is consumed at dispatch.</p>}
              </div>
            </div>

            {isNcmRoute && (request.ncmReturnOrderId || request.ncmReplacementOrderId) && (
              <div className="rounded-md bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
                NCM return #{request.ncmReturnOrderId || "Pending"} · Pickup: {request.returnPickupStatus || "Pending"} · Replacement #{request.ncmReplacementOrderId || "Pending"} · {request.replacementStatus || "Pending"} · Customer-origin mode: {registeredReturnPickupMode ? readable(registeredReturnPickupMode) : "NCM exchange default"} · Charge payer: {request.ncmChargePayer || "MERCHANT"}
              </div>
            )}
            {request.originalPaperBillRequested && (
              <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-700">
                Original {request.originalPaperBillDocumentType === "VAT_TAX_INVOICE" ? "VAT invoice" : "PAN bill"}: {request.originalPaperBillNumber || "requested; number not recorded"}
                <span className="block">The original bill remains the only bill for this exchange.</span>
                {request.replacementPaperBillNumber && (
                  <span className="block text-amber-800">
                    Legacy replacement-bill record: {request.replacementPaperBillNumber}
                  </span>
                )}
              </div>
            )}
            {isNcmRoute && request.status === "REQUESTED" && Number(request.priceDifference || 0) > 0 && (
              <label className="block rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                Replacement-waybill COD (maximum {formatMoney(request.priceDifference)})
                <span className="mt-1 block text-[11px] font-normal">
                  Enter the amount NCM should collect. Any uncollected upgrade difference is waived and reflected in the exchange accounting.
                </span>
                <input
                  type="number"
                  min="0"
                  max={Number(request.priceDifference)}
                  step="0.01"
                  value={replacementCodAmount}
                  onChange={(event) => setReplacementCodAmounts({
                    ...replacementCodAmounts,
                    [request.id]: event.target.value,
                  })}
                  className="mt-2 block w-full rounded-md border border-amber-300 bg-white px-3 py-2 text-xs"
                  aria-label="Replacement-waybill COD"
                />
              </label>
            )}
            {isNcmRoute && (request.ncmSubmissionError || request.ncmAttempts?.length > 0) && (
              <div className="rounded-md border border-rose-200 bg-rose-50 p-3 text-[11px] text-rose-900 space-y-1">
                {request.ncmSubmissionError && <p><strong>Latest NCM response:</strong> {request.ncmSubmissionError}</p>}
                <p><strong>Recorded NCM charge:</strong> Return {request.ncmReturnCharge == null ? "not supplied" : formatMoney(request.ncmReturnCharge)} · Replacement {request.ncmReplacementCharge == null ? "not supplied" : formatMoney(request.ncmReplacementCharge)} · Total {request.ncmTotalCharge == null ? "not supplied" : formatMoney(request.ncmTotalCharge)}</p>
                {request.ncmAttempts?.length > 0 && <details><summary className="cursor-pointer font-bold">NCM attempts ({request.ncmAttempts.length})</summary><div className="mt-1 space-y-1">{request.ncmAttempts.map((attempt) => <div key={attempt.id}>Attempt {attempt.attemptNumber} · {attempt.result} · HTTP {attempt.httpStatus || "—"}{attempt.responseJson ? <pre className="whitespace-pre-wrap break-all">{JSON.stringify(attempt.responseJson)}</pre> : null}</div>)}</div></details>}
              </div>
            )}
            {isNcmRoute && request.status === "SUBMITTING" && !canResolveNcm && (
              <p className="text-xs text-orange-900 bg-orange-50 border border-orange-200 rounded-md p-2">NCM submission is still being confirmed. Manual resolution becomes available after two minutes.</p>
            )}
            {isNcmRoute && request.status === "NCM_MANUAL_REQUIRED" && (
              <p className="rounded-md border border-orange-300 bg-orange-50 p-3 text-xs text-orange-950">
                NCM exchange-create accepts only the original waybill and cannot guarantee this selected item/variant. Create the approved exchange in NCM manually, then register both waybills below. Any downgrade refund must be verified first.
              </p>
            )}
            {canVerifyReplacement && (
              <div className="space-y-2 rounded-md border border-orange-300 bg-orange-50 p-3">
                <p className="text-xs font-semibold text-orange-950">
                  {request.ncmReplacementVerificationStatus === "MISMATCH"
                    ? "The carrier details do not match the approved replacement. Resolve the discrepancy with NCM; Admin attestation cannot override a structured mismatch."
                    : "Verify the product, variant, and quantity in NCM. If the carrier exposes matching item details, the service can verify them directly."}
                </p>
                <p className="text-[11px] text-orange-900">
                  After confirming, reconcile the latest NCM statuses to apply any delivery update held during verification.
                </p>
                <input
                  value={replacementVerification.reason}
                  onChange={(event) => setReplacementVerificationForms({
                    ...replacementVerificationForms,
                    [request.id]: { ...replacementVerification, reason: event.target.value },
                  })}
                  className="w-full rounded-md border border-orange-300 px-3 py-2 text-xs"
                  placeholder="What did you verify?"
                />
                {request.ncmReplacementVerificationStatus !== "MISMATCH" && (
                  <label className="flex items-start gap-2 text-[11px] text-orange-950">
                    <input
                      type="checkbox"
                      checked={replacementVerification.verifiedInNcmPortal}
                      onChange={(event) => setReplacementVerificationForms({
                        ...replacementVerificationForms,
                        [request.id]: { ...replacementVerification, verifiedInNcmPortal: event.target.checked },
                      })}
                    />
                    I verified the actual replacement product, variant, and quantity in NCM.
                  </label>
                )}
                <button
                disabled={busyId === request.id || replacementVerification.reason.trim().length < 5}
                  onClick={() => postAction(request.id, "verify-replacement", replacementVerification, "NCM replacement verified")}
                  className="rounded-md bg-orange-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50"
                >
                  Confirm verified replacement
                </button>
              </div>
            )}
            {isNcmRoute && request.status === "NCM_WAYBILLS_VERIFYING" && !canRecoverWaybillVerification && (
              <p className="text-xs text-orange-900 bg-orange-50 border border-orange-200 rounded-md p-2">NCM waybill labels are being checked. Wait for verification to finish before retrying.</p>
            )}
            {canResolveNcm && (
              <div className="space-y-2 rounded-md bg-orange-50 border border-orange-200 p-3">
                <p className="text-xs text-orange-900">NCM may have created this exchange. Check the NCM portal before resolving; do not retry an unknown request.</p>
                <div className="grid gap-2 sm:grid-cols-2">
                  <select value={ncmResolution.outcome} onChange={(event) => setNcmResolutionForms({ ...ncmResolutionForms, [request.id]: { ...ncmResolution, outcome: event.target.value } })} className="border border-orange-300 rounded-md px-3 py-2 text-xs">
                    <option value="FOUND">Exchange exists in NCM</option>
                    <option value="NOT_CREATED">NCM confirms no exchange was created</option>
                  </select>
                  {ncmResolution.outcome === "FOUND" && <>
                    <select value={ncmResolution.returnPickupMode} onChange={(event) => setNcmResolutionForms({ ...ncmResolutionForms, [request.id]: { ...ncmResolution, returnPickupMode: event.target.value } })} className="border border-orange-300 rounded-md px-2 py-2 text-xs">
                      <option value="CUSTOMER_DOOR_PICKUP">Customer door pickup</option>
                      <option value="CUSTOMER_DROPOFF_AT_BRANCH">Customer drops off at NCM branch</option>
                    </select>
                    <input type="number" min="1" value={ncmResolution.ncmReturnOrderId} onChange={(event) => setNcmResolutionForms({ ...ncmResolutionForms, [request.id]: { ...ncmResolution, ncmReturnOrderId: event.target.value } })} className="border border-orange-300 rounded-md px-3 py-2 text-xs" placeholder="NCM return order ID" />
                    <input type="number" min="1" value={ncmResolution.ncmReplacementOrderId} onChange={(event) => setNcmResolutionForms({ ...ncmResolutionForms, [request.id]: { ...ncmResolution, ncmReplacementOrderId: event.target.value } })} className="border border-orange-300 rounded-md px-3 py-2 text-xs" placeholder="NCM replacement order ID" />
                  </>}
                  <input value={ncmResolution.reason} onChange={(event) => setNcmResolutionForms({ ...ncmResolutionForms, [request.id]: { ...ncmResolution, reason: event.target.value } })} className="border border-orange-300 rounded-md px-3 py-2 text-xs sm:col-span-2" placeholder="What did you verify in NCM?" />
                </div>
                <button
                  disabled={busyId === request.id || ncmResolution.reason.trim().length < 5 || (ncmResolution.outcome === "FOUND" && (!ncmResolution.ncmReturnOrderId || !ncmResolution.ncmReplacementOrderId))}
                  onClick={() => postAction(request.id, "resolve-ncm", ncmResolution, "NCM outcome recorded")}
                  className="px-3 py-2 rounded-md bg-orange-800 text-white text-xs font-bold disabled:opacity-50"
                >Resolve verified outcome
                </button>
              </div>
            )}

            {request.status === "REQUESTED" && (
              <div className="flex flex-col gap-2 border-t border-slate-100 pt-3">
                <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  value={decisionReason}
                  onChange={(event) => setDecisionReasons({ ...decisionReasons, [request.id]: event.target.value })}
                  className="min-w-0 flex-1 border border-slate-300 rounded-md px-3 py-2 text-xs"
                  placeholder="Decision note (required)"
                />
                <button disabled={busyId === request.id || decisionReason.trim().length < 3} onClick={() => postAction(request.id, "decision", { decision: "APPROVE", reason: decisionReason, ...(isNcmRoute && Number(request.priceDifference || 0) > 0 ? { replacementCodAmount: Number(replacementCodAmount) } : {}) }, isDistributorRoute ? "Exchange approved and assigned to distributor" : "Exchange approved and submitted to NCM")} className="px-3 py-2 rounded-md bg-emerald-700 text-white text-xs font-bold disabled:opacity-50">Approve</button>
                <button disabled={busyId === request.id || decisionReason.trim().length < 3} onClick={() => postAction(request.id, "decision", { decision: "REJECT", reason: decisionReason }, "Exchange request rejected")} className="px-3 py-2 rounded-md bg-rose-700 text-white text-xs font-bold disabled:opacity-50">Reject</button>
                </div>
              </div>
            )}

            {canSubmitApprovedNcm && (
              <div className="flex flex-col gap-2 rounded-md border border-blue-200 bg-blue-50 p-3 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-xs text-blue-950">
                  Approval is saved, but no NCM submission or waybill is recorded. If NCM confirms no exchange exists, retry this same approved request.
                </p>
                <button
                  disabled={busyId === request.id}
                  onClick={() => postAction(request.id, "retry-ncm", {}, "Exchange submitted to NCM")}
                  className="shrink-0 rounded-md bg-blue-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50"
                >
                  Retry NCM submission
                </button>
              </div>
            )}

            {canManuallyRegisterWaybills && (
              <div className="space-y-2">
                {request.status === "NCM_REJECTED" && <div className="flex flex-col gap-2 sm:flex-row">
                  <button disabled={busyId === request.id} onClick={() => postAction(request.id, "retry-ncm", {}, "Exchange resubmission attempted")} className="px-3 py-2 rounded-md bg-slate-900 text-white text-xs font-bold disabled:opacity-50">Retry automatic NCM exchange</button>
                  <button disabled={busyId === request.id || decisionReason.trim().length < 3} onClick={() => postAction(request.id, "decision", { decision: "REJECT", reason: decisionReason }, "Exchange request closed; card unlocked")} className="px-3 py-2 rounded-md border border-rose-300 text-rose-800 text-xs font-bold disabled:opacity-50">Close exchange request</button>
                  <input value={decisionReason} onChange={(event) => setDecisionReasons({ ...decisionReasons, [request.id]: event.target.value })} className="min-w-0 flex-1 border border-slate-300 rounded-md px-3 py-2 text-xs" placeholder="Reason for closing" />
                </div>}
                <div className="grid gap-2 rounded-md border border-blue-200 bg-blue-50 p-3 sm:grid-cols-2">
                  <p className="text-[11px] text-blue-950 sm:col-span-2">Create the approved exchange in the NCM portal from the original waybill, choose the customer-origin mode and approved replacement item, then enter both generated IDs. Include the NCM branch in your note for branch drop-off. The app verifies both labels&apos; recipient/COD and replacement items when NCM exposes structured details; otherwise Admin attestation is required.</p>
                  <select value={manualWaybills.returnPickupMode} onChange={(event) => setManualWaybillForms({ ...manualWaybillForms, [request.id]: { ...manualWaybills, returnPickupMode: event.target.value } })} className="border border-blue-300 rounded-md px-2 py-2 text-xs">
                    <option value="CUSTOMER_DOOR_PICKUP">Customer door pickup</option>
                    <option value="CUSTOMER_DROPOFF_AT_BRANCH">Customer drops off at NCM branch</option>
                  </select>
                  <input type="number" min="1" value={manualWaybills.ncmReturnOrderId} onChange={(event) => setManualWaybillForms({ ...manualWaybillForms, [request.id]: { ...manualWaybills, ncmReturnOrderId: event.target.value } })} className="border border-blue-300 rounded-md px-3 py-2 text-xs" placeholder="NCM return waybill ID" />
                  <input type="number" min="1" value={manualWaybills.ncmReplacementOrderId} onChange={(event) => setManualWaybillForms({ ...manualWaybillForms, [request.id]: { ...manualWaybills, ncmReplacementOrderId: event.target.value } })} className="border border-blue-300 rounded-md px-3 py-2 text-xs" placeholder="NCM replacement waybill ID" />
                  <input value={manualWaybills.reason} onChange={(event) => setManualWaybillForms({ ...manualWaybillForms, [request.id]: { ...manualWaybills, reason: event.target.value } })} className="border border-blue-300 rounded-md px-3 py-2 text-xs sm:col-span-2" placeholder="What did you verify in the NCM portal?" />
                  <label className="flex items-start gap-2 text-[11px] text-blue-950 sm:col-span-2">
                    <input type="checkbox" checked={manualWaybills.replacementItemsVerified} onChange={(event) => setManualWaybillForms({ ...manualWaybillForms, [request.id]: { ...manualWaybills, replacementItemsVerified: event.target.checked } })} />
                    If NCM order details do not expose line items, I verified the approved replacement product, variant, and quantity in NCM.
                  </label>
                  <button
                    disabled={busyId === request.id || !manualWaybills.ncmReturnOrderId || !manualWaybills.ncmReplacementOrderId || manualWaybills.reason.trim().length < 5}
                    onClick={() => postAction(request.id, "ncm-waybills", manualWaybills, "NCM exchange waybills verified and registered")}
                    className="justify-self-start rounded-md bg-blue-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50 sm:col-span-2"
                  >Verify &amp; register waybills</button>
                </div>
              </div>
            )}
            {canRetryReturnPickupAddress && (
              <button
                disabled={busyId === request.id}
                onClick={() => postAction(request.id, "retry-ncm", {}, "NCM exchange waybill settings verified")}
                className="px-3 py-2 rounded-md bg-slate-900 text-white text-xs font-bold disabled:opacity-50"
              >
                Retry NCM waybill setup
              </button>
            )}
            {isNcmRoute && request.ncmReturnOrderId && request.ncmReplacementOrderId && (
              <button disabled={busyId === request.id} onClick={() => postAction(request.id, "reconcile", {}, "NCM exchange statuses refreshed")} className="px-3 py-2 rounded-md border border-slate-300 text-slate-700 text-xs font-bold disabled:opacity-50">Reconcile latest NCM statuses</button>
            )}

            {canInspect && (
              <div className="grid gap-2 border-t border-slate-100 pt-3 sm:grid-cols-[1fr_2fr_auto]">
                <select value={inspection.result} onChange={(event) => setInspectionForms({ ...inspectionForms, [request.id]: { ...inspection, result: event.target.value } })} className="border border-slate-300 rounded-md px-3 py-2 text-xs">
                  <option value="RESTOCKABLE">Restockable</option>
                  <option value="DAMAGED">Damaged</option>
                  <option value="MISSING">Missing</option>
                  <option value="DISPUTED">Disputed</option>
                </select>
                <input value={inspection.notes} onChange={(event) => setInspectionForms({ ...inspectionForms, [request.id]: { ...inspection, notes: event.target.value } })} className="border border-slate-300 rounded-md px-3 py-2 text-xs" placeholder="Inspection notes" />
                <button disabled={busyId === request.id || (inspection.result !== "RESTOCKABLE" && inspection.notes.trim().length < 5)} onClick={() => inspect(request)} className="px-3 py-2 rounded-md bg-slate-900 text-white text-xs font-bold disabled:opacity-50">Record inspection</button>
              </div>
            )}

            {request.inspectedAt && <p className="text-[11px] text-slate-500">Inspected {formatDate(request.inspectedAt)} · {request.inspectionResult}: {request.inspectionNotes || "No notes"}</p>}
            {request.decisionReason && <p className="text-[11px] text-slate-500">Admin decision: {request.decisionReason}</p>}
          </article>
        );
      })}
    </div>
  );
};

ExchangeRequestsPanel.propTypes = {
  token: PropTypes.string.isRequired,
};

export default ExchangeRequestsPanel;