import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import PropTypes from "prop-types";
import { toast } from "react-toastify";
import { Link } from "react-router-dom";
import { backendUrl, currency } from "../App";
import Pagination from "./Pagination";
import { getSerializedUnitCodesForItem } from "../utils/serializedUnitCodes";

const PAGE_SIZE = 10;
const money = (value) => `${currency}${Number(value || 0).toLocaleString("en-NP")}`;
const readable = (value) => String(value || "").replace(/_/g, " ");
const refundPayableSummary = (payable) => {
  const cashPaid = Number(payable.paidAmount || 0);
  const outstanding = Number(payable.remainingBalance || 0);
  const cleared = Math.max(0, Number(payable.totalAmount || 0) - outstanding);
  const adjustments = (payable.settlementHistory || [])
    .filter((entry) => Number(entry.adjustmentAmount || 0) > 0 && entry.adjustmentType !== "NONE")
    .map((entry) => `${readable(entry.adjustmentType)} ${money(entry.adjustmentAmount)}`);
  const netDifference = cleared - cashPaid;
  const settlementDifference = adjustments.length
    ? ` · ${adjustments.join(", ")}`
    : Math.abs(netDifference) >= 0.005
      ? netDifference > 0
        ? ` · cleared exceeds cash by ${money(netDifference)}`
        : ` · cash exceeds cleared by ${money(Math.abs(netDifference))}`
      : "";
  return `${readable(payable.status)} · cleared ${money(cleared)} · cash paid ${money(cashPaid)}${settlementDifference}${outstanding > 0 ? ` · outstanding ${money(outstanding)}` : ""}`;
};
const formatDate = (value) => value ? new Date(value).toLocaleString() : "Not recorded";
const formatAttemptOperation = (operation) => ({
  CREATE_RETURN_ORDER: "Create return waybill",
  MARK_ORDER_FOR_RETURN: "Mark original order for return",
  REGISTER_RETURN_WAYBILLS: "Register NCM refund waybills",
  RETURN: "Return status reconciliation",
}[operation] || readable(operation));
const addressLabel = (value) => {
  if (!value) return "Address not recorded";
  if (typeof value !== "object") return String(value);
  return [
    value.ncmCoveredArea,
    value.street || value.address,
    value.city,
    value.district,
    value.province,
  ].filter(Boolean).join(", ") || "Address not recorded";
};
const formatOrderDate = (date) => date ? new Date(Number(date)).toLocaleDateString() : "Not recorded";
const periodLabel = (journalEntry) => journalEntry
  ? `${journalEntry.accountingPeriod?.periodName || "Period unavailable"}${journalEntry.fiscalYear?.name ? ` ${journalEntry.fiscalYear.name}` : ""}`
  : null;
const successfulNcmPickupRefundStatuses = new Set([
  "pickup complete",
  "pickup completed",
  "returned",
  "returned to vendor",
  "sent to vendor",
  "delivered",
  "delivery complete",
  "delivery completed",
]);
const latestNcmPickupStatus = (record) => (record.ncmStatusHistory || [])
  .filter((entry) => entry.leg === "PICKUP")
  .at(-1);
const isNcmPickupRefundComplete = (record) => {
  const entry = latestNcmPickupStatus(record);
  const status = String(entry?.status || entry?.event || "").trim().toLowerCase().replace(/[_-]+/g, " ");
  return successfulNcmPickupRefundStatuses.has(status);
};

const CustomerReturnRequestsPanel = ({ token }) => {
  const [returns, setReturns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [batchReconciling, setBatchReconciling] = useState(false);
  const [decisionNotes, setDecisionNotes] = useState({});
  const [refundPayers, setRefundPayers] = useState({});
  const [refundPayerSwitchForms, setRefundPayerSwitchForms] = useState({});
  const [inspections, setInspections] = useState({});
  const [resolutions, setResolutions] = useState({});
  const [ncmWaybills, setNcmWaybills] = useState({});
  const [ncmCodEdits, setNcmCodEdits] = useState({});
  const [refundAdjustmentForms, setRefundAdjustmentForms] = useState({});
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState({ page: 1, limit: PAGE_SIZE, total: 0, totalPages: 0 });

  const fetchReturns = useCallback(async () => {
    try {
      setLoading(true);
      const response = await axios.get(`${backendUrl}/api/returns/customer/admin/requests`, {
        headers: { token },
        params: { page, limit: PAGE_SIZE },
      });
      if (response.data.success) {
        setReturns(response.data.returns || []);
        setPagination(response.data.pagination || {
          page,
          limit: PAGE_SIZE,
          total: (response.data.returns || []).length,
          totalPages: Math.ceil((response.data.returns || []).length / PAGE_SIZE),
        });
      }
      else toast.error(response.data.message || "Unable to load return requests");
    } catch (error) {
      toast.error(error.response?.data?.message || "Unable to load return requests");
    } finally {
      setLoading(false);
    }
  }, [page, token]);

  useEffect(() => {
    if (token) fetchReturns();
  }, [token, fetchReturns]);

  const postAction = async (returnId, path, payload, successMessage) => {
    if (busyId) return;
    setBusyId(returnId);
    try {
      const response = await axios.post(`${backendUrl}/api/returns/customer/admin/${returnId}/${path}`, payload, { headers: { token } });
      if (!response.data.success) throw new Error(response.data.message || "Return action failed");
      const record = response.data.returnRecord;
      if (path === "refund-amount") {
        setRefundAdjustmentForms((current) => ({ ...current, [returnId]: undefined }));
        toast.success(successMessage);
        await fetchReturns();
        return;
      }
      if (response.data.partial) {
        const latestStatus = path === "reconcile-ncm"
          ? ` Latest NCM status: ${response.data.latestNcmStatus || "No status reported"}.`
          : "";
        const chargeMessage = response.data.ncmChargeRefreshMessage ? ` ${response.data.ncmChargeRefreshMessage}` : "";
        toast.warning(`${response.data.message || "NCM history was only partially reconciled. Review skipped entries."}${latestStatus}${chargeMessage}`);
      } else if (path === "reconcile-ncm") {
        const chargeMessage = response.data.ncmChargeRefreshMessage ? ` ${response.data.ncmChargeRefreshMessage}` : "";
        if (response.data.ncmChargeRefreshStatus === "NCM_ORDER_DETAIL_UNAVAILABLE") {
          toast.warning(`Latest NCM status: ${response.data.latestNcmStatus || "No status reported"}.${chargeMessage}`);
        } else {
          toast.success(`Latest NCM status: ${response.data.latestNcmStatus || "No status reported"}.${chargeMessage}`);
        }
      } else if (record?.lifecycleStatus === "NCM_REJECTED") {
        toast.error(record.ncmSubmissionError || "NCM rejected the return request");
      } else if (record?.lifecycleStatus === "NCM_SUBMISSION_UNKNOWN") {
        toast.warning("NCM outcome is unknown. Reconcile with the carrier before retrying.");
      } else {
        toast.success(successMessage);
      }
      await fetchReturns();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Return action failed");
    } finally {
      setBusyId("");
    }
  };

  const reconcileActiveNcmCases = async () => {
    if (batchReconciling) return;
    setBatchReconciling(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/returns/admin/ncm/reconcile-active`,
        {},
        { headers: { token }, params: { limit: 25 } },
      );
      const result = response.data;
      if (result.failed || result.partial) {
        toast.warning(`Reconciled ${result.succeeded} active NCM case(s); ${result.failed} failed and ${result.partial} were incomplete.`);
      } else {
        toast.success(`Reconciled ${result.succeeded} active NCM case(s).`);
      }
      await fetchReturns();
    } catch (error) {
      toast.error(error.response?.data?.message || "Unable to reconcile active NCM return/exchange cases.");
    } finally {
      setBatchReconciling(false);
    }
  };

  if (loading) return <div className="py-8 text-center text-sm text-slate-500">Loading customer return requests...</div>;
  return (
    <section className="space-y-3 border-b border-slate-200 pb-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-bold text-slate-900">Customer return workflow ({pagination.total})</h3>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={reconcileActiveNcmCases}
            disabled={batchReconciling}
            className="px-3 py-1.5 border border-blue-300 rounded-md text-xs font-semibold text-blue-800 disabled:opacity-50"
          >
            {batchReconciling ? "Reconciling..." : "Reconcile active NCM"}
          </button>
          <button type="button" onClick={fetchReturns} className="px-3 py-1.5 border border-slate-300 rounded-md text-xs font-semibold text-slate-700">Refresh</button>
        </div>
      </div>
      {!returns.length && <p className="py-5 text-center text-xs text-slate-500">No return requests recorded.</p>}
      {returns.map((record) => {
        const note = decisionNotes[record.id] || "";
        const inspection = inspections[record.id] || { result: "RESTOCKABLE", notes: "" };
        const resolution = resolutions[record.id] || {
          outcome: "FOUND",
          reason: "",
          ncmOrderId: "",
        };
        const latestNcmAttempt = (record.ncmAttempts || []).slice(-1)[0];
        const requiresReturnWaybillId = latestNcmAttempt?.operation === "CREATE_RETURN_ORDER";
        const ncmWaybillForm = ncmWaybills[record.id] || {
          pickupOrderId: "",
          dropoffOrderId: "",
          reason: "",
          pickupCodCharge: record.refundPayer === "NCM" ? "" : "0",
          dropoffCodCharge: record.refundPayer === "NCM" ? "" : "0",
        };
        const ncmCodEdit = ncmCodEdits[record.id] || {
          pickupCodCharge: record.ncmReturnPickupCodCharge == null ? "" : String(record.ncmReturnPickupCodCharge),
          dropoffCodCharge: record.ncmReturnDropoffCodCharge == null ? "" : String(record.ncmReturnDropoffCodCharge),
          reason: "",
        };
        const adminRecordedCodZero =
          /^\d{1,18}(?:\.\d{1,2})?$/.test(String(ncmCodEdit.pickupCodCharge).trim()) &&
          /^\d{1,18}(?:\.\d{1,2})?$/.test(String(ncmCodEdit.dropoffCodCharge).trim()) &&
          Number(ncmCodEdit.pickupCodCharge) === 0 &&
          Number(ncmCodEdit.dropoffCodCharge) === 0;
        const isNcmRoute = record.deliveryRoute === "NCM";
        const isDistributorRoute = record.deliveryRoute === "DISTRIBUTOR";
        const isHubSaleReturn = isDistributorRoute &&
          record.order?.orderType === "DIRECT_DISTRIBUTOR" &&
          String(record.order?.directOrderType || "").toUpperCase() === "HUB_VISIT";
        const selectedRefundPayer = refundPayers[record.id] || (isHubSaleReturn ? "DISTRIBUTOR" : "ADMIN");
        const isNcmRefund = record.refundPayer === "NCM";
        const refundAmount = Number(record.approvedRefundAmount ?? record.totalRefundAmount ?? 0);
        const pickupCod = record.ncmReturnPickupCodCharge == null ? null : Number(record.ncmReturnPickupCodCharge);
        const dropoffCod = record.ncmReturnDropoffCodCharge == null ? null : Number(record.ncmReturnDropoffCodCharge);
        const latestPickupStatus = latestNcmPickupStatus(record);
        const canResolve = isNcmRoute && (record.lifecycleStatus === "NCM_SUBMISSION_UNKNOWN" || (
          record.lifecycleStatus === "SUBMITTING" && Date.now() - new Date(record.ncmSubmissionAttemptedAt || 0).getTime() >= 120000
        ));
        const hasNoHandover = !record.manufacturerReceivedAt && !record.distributorReceivedAt && !record.returnPickupCompletedAt;
        const canResolvePickupException = hasNoHandover && [
          "APPROVED_BY_ADMIN",
          "DISTRIBUTOR_RETURN_PENDING",
          "DISTRIBUTOR_RETURN_PROCESSING",
          "NCM_RETURN_INITIATED",
          "RETURN_IN_TRANSIT",
        ].includes(record.lifecycleStatus);
        const canCloseUnfulfilled = canResolvePickupException &&
          (!isNcmRoute || ["PICKUP_FAILED", "CANCELLED"].includes(String(record.returnPickupStatus || "").toUpperCase()));
        const items = Array.isArray(record.items) ? record.items : [];
        const refundPayables = record.refundPayables || [];
        const adjustmentRequest = [...(record.events || [])].reverse()
          .find((event) => event.eventType === "DISTRIBUTOR_REFUND_ADJUSTMENT_REQUESTED");
        const adjustmentReview = [...(record.events || [])].reverse()
          .find((event) => (
            ["DISTRIBUTOR_REFUND_ADJUSTMENT_APPROVED", "DISTRIBUTOR_REFUND_ADJUSTMENT_REJECTED"].includes(event.eventType) &&
            event.metadata?.adjustmentRequestEventId === adjustmentRequest?.id
          ));
        const requestEvent = record.events?.find((event) => ["REQUESTED", "AUTO_APPROVED_BY_POLICY"].includes(event.eventType));
        const requestedBy = requestEvent?.metadata?.requestedByRole || requestEvent?.actorRole || "UNKNOWN";
        const marketingCardReward = requestEvent?.metadata?.marketingCardReward;
        const evidenceImages = (record.events || []).flatMap((event) => event.metadata?.evidence || []);
        const returnDistributor = record.returnDistributor;
        const refundAdjustment = refundAdjustmentForms[record.id] || {
          amount: String(record.approvedRefundAmount ?? record.totalRefundAmount ?? "0.00"),
          reason: "",
        };
        const hasRefundPaymentEvidence = record.distributorCashEvents?.some((event) =>
          event.eventType === "CUSTOMER_REFUND" &&
          ["PENDING_VERIFICATION", "VERIFIED", "POSTED"].includes(event.status),
        );
        const canAdjustRefund = Boolean(record.approvedAt) &&
          record.refundStatus === "PENDING" &&
          !record.accountingJournalEntryId &&
          !record.inventoryAccountingJournalEntryId &&
          !hasRefundPaymentEvidence &&
          !(isNcmRefund && isNcmPickupRefundComplete(record)) &&
          !["REFUND_PENDING", "REFUNDED", "COMPLETED", "REJECTED_BY_ADMIN", "CLOSED_UNFULFILLED", "DISTRIBUTOR_REFUND_ADJUSTMENT_REVIEW"].includes(record.lifecycleStatus);
        const refundPayerSwitchReason = refundPayerSwitchForms[record.id] || "";
        const canSwitchNcmRefundToAdmin = isNcmRoute &&
          isNcmRefund &&
          record.refundStatus === "PENDING" &&
          record.lifecycleStatus === "RECEIVED_AT_WAREHOUSE" &&
          record.distributorReceivedAt &&
          !record.inspectedAt &&
          !record.completedAt &&
          !record.accountingJournalEntryId &&
          !record.inventoryAccountingJournalEntryId &&
          !hasRefundPaymentEvidence &&
          record.ncmReturnPickupOrderId &&
          (record.ncmReturnDropoffOrderId || record.ncmReturnOrderId);
        const refundAdjustmentAmountValid =
          /^\d{1,18}(?:\.\d{1,2})?$/.test(String(refundAdjustment.amount).trim()) &&
          Number(refundAdjustment.amount) >= 0;
        return (
          <details key={record.id} className="group rounded-lg border border-slate-200 bg-white">
            <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-3 p-4 [&::-webkit-details-marker]:hidden">
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-bold text-slate-900">
                  RMA-{record.id.slice(0, 8).toUpperCase()} · Order #{record.order?.orderReference || String(record.orderId || "").slice(0, 8).toUpperCase()}
                </span>
                <span className="mt-1 block text-[11px] text-slate-600">
                  {record.customerName} · {record.customerPhone || "No phone"} · {new Date(record.createdAt).toLocaleDateString()}
                </span>
              </span>
              <span className="flex flex-wrap items-center gap-2">
                <span className="rounded-full border border-slate-200 bg-slate-50 px-2 py-1 text-[10px] font-bold uppercase text-slate-700">
                  {readable(record.lifecycleStatus)}
                </span>
                <span className="text-xs font-bold text-rose-700">
                  Refund {money(record.approvedRefundAmount ?? record.totalRefundAmount)} · {readable(record.refundStatus)}
                </span>
                <svg className="h-4 w-4 text-slate-500 transition-transform group-open:rotate-180" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                  <path fillRule="evenodd" d="M5.22 7.22a.75.75 0 011.06 0L10 10.94l3.72-3.72a.75.75 0 111.06 1.06l-4.25 4.25a.75.75 0 01-1.06 0L5.22 8.28a.75.75 0 010-1.06z" clipRule="evenodd" />
                </svg>
              </span>
            </summary>
            <div className="space-y-3 border-t border-slate-100 p-4">
              <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Requested by {readable(requestedBy)}</p>
            <div className={`rounded-md border p-3 text-xs ${isNcmRoute ? "border-blue-200 bg-blue-50 text-blue-950" : isDistributorRoute ? "border-violet-200 bg-violet-50 text-violet-950" : "border-amber-200 bg-amber-50 text-amber-950"}`}>
              <p className="font-bold">
                {isNcmRoute
                  ? record.refundPayer === "NCM"
                    ? "NCM refund settlement"
                    : "Admin refund settlement"
                  : isDistributorRoute ? "Assigned distributor handles this return" : "Delivery route needs verification"}
              </p>
              <p className="mt-1">
                {isNcmRoute
                  ? isNcmRefund
                    ? "NCM is selected to pay the customer refund. Register the NCM refund pair; its COD values are recorded separately and may differ from the actual customer refund amount entered in this system."
                    : "Admin is selected to pay the customer refund. Register the NCM return pair with portal-confirmed COD values (including zero); Admin settles the approved refund independently through the system."
                  : isDistributorRoute
                    ? `Approval assigns the return to distributor ${record.distributorId || "(profile unavailable)"} for customer pickup, receipt, QA, and inventory/refund processing.`
                    : "The original delivery route is not recorded on this request. Verify the delivered order route before approving."}
              </p>
              {isNcmRoute && returnDistributor && (
                <p className="mt-2">
                  <span className="font-semibold">Return recipient:</span>{" "}
                  {returnDistributor.name || "Distributor profile unavailable"} · {returnDistributor.pickupAddress || addressLabel(returnDistributor)}
                </p>
              )}
              {isNcmRoute && (
                <p className="mt-1">
                  <span className="font-semibold">Customer return origin:</span>{" "}
                  {addressLabel(record.order?.address)}
                </p>
              )}
            </div>
            {marketingCardReward && (
              <div className={`rounded-md border p-3 text-xs ${marketingCardReward.rewardSuspended ? "border-amber-300 bg-amber-50 text-amber-950" : "border-slate-200 bg-slate-50 text-slate-800"}`}>
                <p className="font-bold">Marketing card / reward status at return request</p>
                <p className="mt-1">
                  Card {marketingCardReward.cardCode || marketingCardReward.cardId} · Physical status: {readable(marketingCardReward.cardStatus)} · Reward: {marketingCardReward.benefitName || "No benefit"} · Status: {readable(marketingCardReward.rewardStatus)}
                </p>
                {marketingCardReward.rewardSuspended && (
                  <p className="mt-1 font-semibold">The card reward was automatically suspended when this return was submitted. Previous reward status: {readable(marketingCardReward.previousRewardStatus)}.</p>
                )}
                {marketingCardReward.partnerBenefitProvided && (
                  <p className="mt-1 font-bold text-rose-800">Partner benefit already provided before the return request{marketingCardReward.benefitProvidedAt ? ` on ${new Date(marketingCardReward.benefitProvidedAt).toLocaleString()}` : ""}. Review this when deciding the return; the partner benefit cannot be recalled automatically.</p>
                )}
                {marketingCardReward.ownStoreBenefitApplied && (
                  <p className="mt-1 font-semibold">
                    {marketingCardReward.ownStoreRewardEntitlementStatus === "ASSIGNED"
                      ? "The Own Store gift has already been assigned to another order; the suspended card reward cannot be used again."
                      : "The Own Store reward was already applied at checkout"}
                    {marketingCardReward.benefitProvidedAt ? ` on ${new Date(marketingCardReward.benefitProvidedAt).toLocaleString()}` : ""}.
                  </p>
                )}
              </div>
            )}
            <div className="grid gap-2 text-xs sm:grid-cols-3">
              <p><span className="text-slate-400">Cause</span><br /><span className="text-slate-800">{record.reason}</span></p>
              {isNcmRoute && <>
                <p><span className="text-slate-400">NCM original order ID</span><br /><span className="font-mono text-slate-800">{record.originalNcmOrderId || "Not linked"}</span></p>
                <p><span className="text-slate-400">NCM pickup waybill</span><br /><span className="font-mono text-slate-800">{record.ncmReturnPickupOrderId || "Not registered"}</span></p>
                <p><span className="text-slate-400">NCM drop-off waybill</span><br /><span className="font-mono text-slate-800">{record.ncmReturnDropoffOrderId || record.ncmReturnOrderId || "Not registered"}</span></p>
                <p><span className="text-slate-400">NCM pickup COD</span><br /><span className="font-semibold text-slate-800">{pickupCod == null ? "Not recorded" : money(pickupCod)}</span></p>
                <p><span className="text-slate-400">NCM drop-off COD</span><br /><span className="font-semibold text-slate-800">{dropoffCod == null ? "Not recorded" : money(dropoffCod)}</span></p>
                {isNcmRefund && pickupCod != null && <p><span className="text-slate-400">Refund vs pickup COD</span><br /><span className="font-semibold text-slate-800">{money(refundAmount - Math.abs(pickupCod))}</span></p>}
                <p><span className="text-slate-400">NCM pickup status</span><br /><span className="font-semibold text-slate-800">{readable(record.returnPickupStatus || "AWAITING_PICKUP")}</span></p>
                <p><span className="text-slate-400">Distributor receipt</span><br /><span className="font-mono text-slate-800">{record.distributorReceivedAt ? new Date(record.distributorReceivedAt).toLocaleString() : "Awaiting receipt"}</span></p>
                <p><span className="text-slate-400">NCM return freight</span><br /><span className="font-semibold text-slate-800">{record.ncmChargeSource === "NCM_ORDER_DETAIL" ? `${money(record.ncmDeliveryCharge)} · exact NCM charge` : "Exact NCM charge unresolved · no estimate accrued"}</span><br /><span className="text-slate-500">Merchant payable when exact charge is verified</span></p>
              </>}
            </div>
            {isNcmRoute && (
              <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-xs text-blue-950">
                <p className="font-bold">Complete NCM return record</p>
                <div className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                  <p><span className="text-blue-700">Original delivery waybill</span><br /><span className="font-mono font-semibold">{record.originalNcmOrderId || "Not recorded"}</span></p>
                  <p><span className="text-blue-700">Pickup waybill</span><br /><span className="font-mono font-semibold">{record.ncmReturnPickupOrderId || "Not registered"}</span></p>
                  <p><span className="text-blue-700">Drop-off waybill</span><br /><span className="font-mono font-semibold">{record.ncmReturnDropoffOrderId || record.ncmReturnOrderId || "Not registered"}</span></p>
                  <p><span className="text-blue-700">Pickup status</span><br /><span className="font-semibold">{readable(record.returnPickupStatus || "AWAITING_PICKUP")}</span></p>
                  <p><span className="text-blue-700">Pickup completed</span><br /><span className="font-semibold">{formatDate(record.returnPickupCompletedAt)}</span></p>
                  <p><span className="text-blue-700">Distributor received</span><br /><span className="font-semibold">{formatDate(record.distributorReceivedAt)}</span></p>
                  <p><span className="text-blue-700">Inspected</span><br /><span className="font-semibold">{formatDate(record.inspectedAt)}</span></p>
                  <p><span className="text-blue-700">Pickup waybill COD</span><br /><span className="font-semibold">{pickupCod == null ? "Not recorded" : money(pickupCod)}</span></p>
                  <p><span className="text-blue-700">Drop-off waybill COD</span><br /><span className="font-semibold">{dropoffCod == null ? "Not recorded" : money(dropoffCod)}</span></p>
                  {isNcmRefund && pickupCod != null && <p><span className="text-blue-700">Refund amount less pickup COD</span><br /><span className="font-semibold">{money(refundAmount - Math.abs(pickupCod))}</span></p>}
                  <p><span className="text-blue-700">Carrier charge</span><br /><span className="font-semibold">{record.ncmChargeSource === "NCM_ORDER_DETAIL" ? money(record.ncmDeliveryCharge) : "Exact charge unresolved · not accrued"}</span></p>
                  <p><span className="text-blue-700">Charge source</span><br /><span className="font-semibold">{readable(record.ncmChargeSource || "Not recorded")}</span></p>
                  <p><span className="text-blue-700">Charge payer</span><br /><span className="font-semibold">{readable(record.ncmChargePayer || "MERCHANT")}</span></p>
                  <p><span className="text-blue-700">Submission attempted</span><br /><span className="font-semibold">{formatDate(record.ncmSubmissionAttemptedAt)}</span></p>
                  <p><span className="text-blue-700">NCM error</span><br /><span className="font-semibold text-rose-800">{record.ncmSubmissionError || "None"}</span></p>
                  <p><span className="text-blue-700">Latest attempt</span><br /><span className="font-semibold">{latestNcmAttempt ? `${formatAttemptOperation(latestNcmAttempt.operation)} · ${latestNcmAttempt.result}` : "None"}</span></p>
                </div>
              </div>
            )}
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <p className="text-[10px] font-bold uppercase text-slate-500">Financial &amp; accounting summary</p>
              <div className="mt-2 grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
                <p><span className="text-slate-400">Original invoice</span><br /><span className="font-semibold text-slate-800">{money(record.order?.amount)} · {formatOrderDate(record.order?.date)}</span></p>
                <p><span className="text-slate-400">Approved return amount</span><br /><span className="font-semibold text-slate-800">{money(record.approvedRefundAmount ?? record.totalRefundAmount)}</span></p>
                <p><span className="text-slate-400">Refund payer</span><br /><span className="font-semibold text-slate-800">{readable(record.refundPayer || "ADMIN")}</span></p>
                <p><span className="text-slate-400">Route / logistics</span><br /><span className="font-semibold text-slate-800">{isNcmRoute ? "NCM Courier" : isDistributorRoute ? "Distributor Self-Delivery" : "Unconfirmed"} · {isNcmRoute ? record.ncmChargeSource === "NCM_ORDER_DETAIL" ? money(record.ncmDeliveryCharge) : "Awaiting exact NCM charge" : money(record.logisticsSettlementAmount)}</span><br /><span className="text-slate-500">{isNcmRoute ? "Exact carrier charge: merchant payable" : "Configured logistics settlement"}</span></p>
                <p><span className="text-slate-400">Refund status</span><br /><span className="font-semibold text-slate-800">{readable(record.refundStatus)}</span></p>
              </div>
              {refundPayables.length > 0 && (
                <p className="mt-2 text-xs text-slate-700">
                  Linked refund payable: {refundPayables.map(refundPayableSummary).join(" | ")}
                </p>
              )}
              {isDistributorRoute && record.lifecycleStatus === "DISTRIBUTOR_RETURN_PENDING" && (
                <p className="mt-2 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
                  Refund and sales-return accounting remain pending until the assigned distributor receives and inspects the item. A separate payout record does not complete this return.
                </p>
              )}
              {adjustmentRequest && (
                <p className="mt-2 text-xs text-slate-700">
                  Distributor adjustment request: {money(adjustmentRequest.metadata?.proposedAmount)} · {adjustmentRequest.metadata?.adjustmentReason || adjustmentRequest.reason || "No reason recorded"}
                  {adjustmentReview && <> · Admin {readable(adjustmentReview.eventType)}: {adjustmentReview.reason || "No review reason recorded"}</>}
                </p>
              )}
              {refundAmount > 0
                && (record.refundPayer || "ADMIN") === "ADMIN"
                && (
                  refundPayables.length > 0 ||
                  (isNcmRoute && record.approvedAt && record.distributorReceivedAt && record.refundStatus === "PENDING") ||
                  ["REFUND_PENDING", "REFUNDED"].includes(record.lifecycleStatus)
                ) && (
                  <Link
                    to={`/payables?search=${encodeURIComponent(`RMA #${record.id.slice(0, 8)}`)}`}
                    className="mt-2 inline-flex text-xs font-bold text-blue-700 underline"
                  >
                    Open customer refund payable
                  </Link>
                )}
              {record.journalEntry ? (
                <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-slate-200 pt-2 text-xs">
                  <Link to={`/journal-entries?search=${encodeURIComponent(record.journalEntry.journalNumber)}`} className="font-bold text-blue-700 underline">
                    Journal {record.journalEntry.journalNumber}
                  </Link>
                  <span className="text-emerald-700">Posted to period: {periodLabel(record.journalEntry)}</span>
                  {record.taxCreditNoteNumber && <span className="text-slate-600">Credit note: {record.taxCreditNoteNumber}</span>}
                </div>
              ) : (
                <p className="mt-3 border-t border-slate-200 pt-2 text-xs font-semibold text-amber-800">Return accounting journal not posted yet.</p>
              )}
            </div>
            <div className="space-y-1 text-xs text-slate-700">
              {items.map((item, index) => {
                const unitCodes = getSerializedUnitCodesForItem(record.order?.serializedUnitSales, item);
                return (
                  <p key={`${item.productId}-${index}`}>
                    {item.name} · {item.size || "One size"}{item.color ? ` · ${item.color}` : ""} · Qty {item.quantity} · Refund estimate {money(item.refundAmount)}
                    {unitCodes.length > 0 && ` · Unit code(s): ${unitCodes.join(", ")}`}
                  </p>
                );
              })}
            </div>
            {canSwitchNcmRefundToAdmin && (
              <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3">
                <p className="text-xs font-bold text-amber-950">NCM has not paid the customer? Switch this refund to Admin</p>
                <p className="text-[11px] text-amber-900">
                  The backend will verify both current NCM labels report zero COD, refresh both recorded values, and create the Admin payable for {money(refundAmount)}. Only proceed after confirming NCM has not already paid the customer.
                </p>
                <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
                  <input
                    value={refundPayerSwitchReason}
                    onChange={(event) => setRefundPayerSwitchForms({
                      ...refundPayerSwitchForms,
                      [record.id]: event.target.value,
                    })}
                    className="min-w-0 rounded-md border border-amber-300 px-3 py-2 text-xs"
                    placeholder="Reason and confirmation NCM has not paid (required)"
                  />
                  <button
                    disabled={busyId === record.id || refundPayerSwitchReason.trim().length < 5}
                    onClick={() => {
                      if (window.confirm(`Switch RMA-${record.id.slice(0, 8).toUpperCase()} to Admin-funded and create an unpaid customer payable for ${money(refundAmount)}?`)) {
                        postAction(record.id, "refund-payer", { reason: refundPayerSwitchReason }, "Refund switched to Admin; customer payable created");
                      }
                    }}
                    className="rounded-md bg-amber-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50"
                  >
                    Verify NCM COD and switch payer
                  </button>
                </div>
              </div>
            )}
            {canAdjustRefund && (
              <div className="space-y-2 rounded-md border border-blue-200 bg-blue-50 p-3">
                <p className="text-xs font-bold text-blue-950">Adjust approved customer refund</p>
                <p className="text-[11px] text-blue-900">
                  Enter the exact actual amount to settle. This is not limited to a system-generated estimate. {isNcmRefund
                    ? "NCM COD remains as recorded on the labels; any difference is shown for reconciliation."
                    : "The Admin settlement amount is recorded independently of waybill COD values."}
                </p>
                <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto]">
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={refundAdjustment.amount}
                    onChange={(event) => setRefundAdjustmentForms({
                      ...refundAdjustmentForms,
                      [record.id]: { ...refundAdjustment, amount: event.target.value },
                    })}
                    className="min-w-0 rounded-md border border-blue-300 px-3 py-2 text-xs"
                    aria-label="Approved customer refund amount"
                  />
                  <input
                    value={refundAdjustment.reason}
                    onChange={(event) => setRefundAdjustmentForms({
                      ...refundAdjustmentForms,
                      [record.id]: { ...refundAdjustment, reason: event.target.value },
                    })}
                    className="min-w-0 rounded-md border border-blue-300 px-3 py-2 text-xs"
                    placeholder="Reason for amount change (required)"
                  />
                  <button
                    disabled={busyId === record.id || !refundAdjustmentAmountValid || refundAdjustment.reason.trim().length < 5}
                    onClick={() => postAction(record.id, "refund-amount", {
                      amount: refundAdjustment.amount,
                      reason: refundAdjustment.reason,
                    }, "Approved customer refund amount updated")}
                    className="rounded-md bg-blue-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50"
                  >
                    Update refund
                  </button>
                </div>
              </div>
            )}
            {isNcmRoute && record.ncmSubmissionError && <p className="rounded-md border border-rose-200 bg-rose-50 p-2 text-xs text-rose-800">NCM response: {record.ncmSubmissionError}</p>}
            {record.lifecycleStatus === "DISTRIBUTOR_REFUND_ADJUSTMENT_REVIEW" && (
              <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-xs">
                <p className="font-bold text-amber-950">Distributor refund adjustment requires Admin approval before the customer is paid.</p>
                <p>
                  Current approved: {money(record.approvedRefundAmount)} · Requested: {money(adjustmentRequest?.metadata?.proposedAmount)}
                </p>
                <p>Distributor reason: {adjustmentRequest?.metadata?.adjustmentReason || adjustmentRequest?.reason || "Not recorded"}</p>
                <input
                  value={note}
                  onChange={(event) => setDecisionNotes({ ...decisionNotes, [record.id]: event.target.value })}
                  className="w-full border border-amber-300 rounded-md px-3 py-2 text-xs"
                  placeholder="Admin review reason (required)"
                />
                <div className="flex flex-wrap gap-2">
                  <button
                    disabled={busyId === record.id || note.trim().length < 3}
                    onClick={() => postAction(record.id, "distributor-refund-adjustment-review", { decision: "APPROVE", reviewNotes: note }, "Refund adjustment approved; distributor may now pay the approved amount")}
                    className="px-3 py-2 rounded-md bg-emerald-700 text-white text-xs font-bold disabled:opacity-50"
                  >
                    Approve adjusted amount
                  </button>
                  <button
                    disabled={busyId === record.id || note.trim().length < 3}
                    onClick={() => postAction(record.id, "distributor-refund-adjustment-review", { decision: "REJECT", reviewNotes: note }, "Refund adjustment rejected; original approved amount remains")}
                    className="px-3 py-2 rounded-md bg-rose-700 text-white text-xs font-bold disabled:opacity-50"
                  >
                    Reject adjustment
                  </button>
                </div>
              </div>
            )}
            {isNcmRoute && record.ncmAttempts?.length > 0 && (
              <details className="text-[11px] text-slate-600">
                <summary className="cursor-pointer font-semibold">NCM attempt history ({record.ncmAttempts.length})</summary>
                <div className="mt-2 space-y-2">
                  {record.ncmAttempts.map((attempt) => (
                    <div key={attempt.id} className="rounded-md bg-slate-50 p-2">
                      <p className="font-semibold">{formatAttemptOperation(attempt.operation)} · Attempt {attempt.attemptNumber} · {attempt.result} · HTTP {attempt.httpStatus || "—"}</p>
                      <p>Started {formatDate(attempt.startedAt)} · Finished {formatDate(attempt.finishedAt)}</p>
                      {attempt.errorCode && <p className="text-rose-700">{attempt.errorCode}: {attempt.errorMessage || "No error detail"}</p>}
                      {attempt.requestJson && <details className="mt-1"><summary className="cursor-pointer font-semibold">Carrier request</summary><pre className="mt-1 whitespace-pre-wrap break-all">{JSON.stringify(attempt.requestJson, null, 2)}</pre></details>}
                      {attempt.errorMessage && <p className="text-rose-700">{attempt.errorMessage}</p>}
                      {attempt.responseJson && <details className="mt-1"><summary className="cursor-pointer font-semibold">Carrier response</summary><pre className="mt-1 whitespace-pre-wrap break-all">{JSON.stringify(attempt.responseJson, null, 2)}</pre></details>}
                    </div>
                  ))}
                </div>
              </details>
            )}
            {isNcmRoute && record.ncmStatusHistory?.length > 0 && (
              <details className="text-[11px] text-slate-600">
                <summary className="cursor-pointer font-semibold">Raw NCM status history ({record.ncmStatusHistory.length})</summary>
                <div className="mt-2 space-y-2">
                  {record.ncmStatusHistory.map((entry) => (
                    <div key={entry.id} className="rounded-md border border-blue-200 bg-blue-50 p-2">
                      <p className="font-semibold">{entry.status || entry.event || "Unknown status"} · {entry.leg} · {entry.source}</p>
                      <p>Carrier timestamp: {formatDate(entry.occurredAt)} · Recorded: {formatDate(entry.createdAt)}</p>
                      <pre className="mt-1 whitespace-pre-wrap break-all">{JSON.stringify(entry.rawJson, null, 2)}</pre>
                    </div>
                  ))}
                </div>
              </details>
            )}
            {isNcmRoute && record.events?.length > 0 && (
              <details className="text-[11px] text-slate-600">
                <summary className="cursor-pointer font-semibold">NCM return event timeline ({record.events.length})</summary>
                <div className="mt-2 space-y-2">
                  {[...(record.events || [])].filter((event) =>
                    event.eventType.includes("NCM") || ["DISTRIBUTOR_NCM_RETURN_INSPECTED", "REFUND_PENDING", "REFUNDED"].includes(event.eventType)
                  ).map((event) => (
                    <div key={event.id} className="rounded-md border border-slate-200 bg-slate-50 p-2">
                      <p className="font-semibold">{readable(event.eventType)} · {formatDate(event.occurredAt)}</p>
                      <p>{readable(event.fromStatus || "START")} → {readable(event.toStatus || "UNCHANGED")} · {readable(event.actorRole || "SYSTEM")}</p>
                      {event.reason && <p>{event.reason}</p>}
                      {event.metadata && <pre className="mt-1 whitespace-pre-wrap break-all">{JSON.stringify(event.metadata, null, 2)}</pre>}
                    </div>
                  ))}
                </div>
              </details>
            )}
            {record.lifecycleStatus === "PENDING_ADMIN_REVIEW" && (
              <div className="grid gap-2 border-t border-slate-100 pt-3 sm:grid-cols-[1fr_auto]">
                <input value={note} onChange={(event) => setDecisionNotes({ ...decisionNotes, [record.id]: event.target.value })} className="min-w-0 border border-slate-300 rounded-md px-3 py-2 text-xs" placeholder="Decision reason (required)" />
                <div className="flex gap-2">
                  {isNcmRoute && (
                    <select
                      value={selectedRefundPayer}
                      onChange={(event) => setRefundPayers({ ...refundPayers, [record.id]: event.target.value })}
                      className="min-w-0 rounded-md border border-slate-300 px-2 py-2 text-xs"
                      aria-label="Customer return refund payer"
                    >
                      <option value="ADMIN">Admin pays customer; both NCM CODs are 0</option>
                      <option value="NCM">NCM pays customer; refund amount is adjustable</option>
                    </select>
                  )}
                  {isDistributorRoute && !isHubSaleReturn && (
                    <select
                      value={selectedRefundPayer}
                      onChange={(event) => setRefundPayers({ ...refundPayers, [record.id]: event.target.value })}
                      className="min-w-0 rounded-md border border-slate-300 px-2 py-2 text-xs"
                      aria-label="Customer return refund payer"
                    >
                      <option value="ADMIN">Admin pays the customer</option>
                      <option value="DISTRIBUTOR">Distributor pays and submits evidence for reimbursement</option>
                    </select>
                  )}
                  {isHubSaleReturn && (
                    <span className="self-center text-[11px] font-semibold text-slate-600">
                      Hub-sale returns are funded by the selling distributor.
                    </span>
                  )}
                  <button disabled={busyId === record.id || note.trim().length < 3 || (!isNcmRoute && !isDistributorRoute)} onClick={() => postAction(record.id, "decision", { decision: "APPROVE", reason: note, ...(isNcmRoute || isDistributorRoute ? { refundPayer: selectedRefundPayer } : {}) }, isDistributorRoute ? "Return approved and assigned to the distributor" : "Return approved; register the NCM refund waybills")} className="px-3 py-2 rounded-md bg-emerald-700 text-white text-xs font-bold disabled:opacity-50">Approve</button>
                  <button disabled={busyId === record.id || note.trim().length < 3} onClick={() => postAction(record.id, "decision", { decision: "REJECT", reason: note }, "Return rejected")} className="px-3 py-2 rounded-md bg-rose-700 text-white text-xs font-bold disabled:opacity-50">Reject</button>
                  <button disabled={busyId === record.id || note.trim().length < 3} onClick={() => postAction(record.id, "decision", { decision: "REQUEST_EVIDENCE", reason: note }, "More product images requested from the customer")} className="px-3 py-2 rounded-md border border-amber-300 bg-amber-50 text-amber-900 text-xs font-bold disabled:opacity-50">Request more images</button>
                </div>
                {isNcmRoute && (
                  <p className="text-[11px] text-slate-600 sm:col-span-2">
                    The approved customer refund amount can be adjusted after approval and before NCM confirms a successful pickup refund. Admin-funded returns require zero COD on both NCM labels.
                  </p>
                )}
              </div>
            )}
            {evidenceImages.length > 0 && (
              <div className="rounded-lg border border-slate-200 bg-white p-3">
                <p className="mb-2 text-[10px] font-bold uppercase tracking-wide text-slate-500">Customer product evidence ({evidenceImages.length})</p>
                <div className="flex flex-wrap gap-2">
                  {evidenceImages.map((image, index) => (
                    <a key={`${record.id}-evidence-${index}`} href={image.url} target="_blank" rel="noreferrer" className="rounded-md border border-slate-200 p-1">
                      <img src={image.url} alt={`Return evidence ${index + 1}`} className="h-20 w-20 rounded object-cover" />
                    </a>
                  ))}
                </div>
              </div>
            )}
            {isNcmRoute && record.ncmReturnPickupOrderId && record.refundPayer !== "NCM" && (
              <div className="grid gap-2 rounded-md border border-slate-300 bg-slate-50 p-3 sm:grid-cols-[1fr_1fr_2fr_auto]">
                <p className="text-[11px] text-slate-600 sm:col-span-4">
                  Admin pays the customer directly, so both NCM pickup and drop-off COD values must be 0.
                </p>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={ncmCodEdit.pickupCodCharge}
                  onChange={(event) => setNcmCodEdits({ ...ncmCodEdits, [record.id]: { ...ncmCodEdit, pickupCodCharge: event.target.value } })}
                  className="rounded-md border border-slate-300 px-3 py-2 text-xs"
                  placeholder="Recorded pickup COD (Admin: 0 only)"
                />
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={ncmCodEdit.dropoffCodCharge}
                  onChange={(event) => setNcmCodEdits({ ...ncmCodEdits, [record.id]: { ...ncmCodEdit, dropoffCodCharge: event.target.value } })}
                  className="rounded-md border border-slate-300 px-3 py-2 text-xs"
                  placeholder="Recorded drop-off COD (Admin: 0 only)"
                />
                <input
                  value={ncmCodEdit.reason}
                  onChange={(event) => setNcmCodEdits({ ...ncmCodEdits, [record.id]: { ...ncmCodEdit, reason: event.target.value } })}
                  className="rounded-md border border-slate-300 px-3 py-2 text-xs"
                  placeholder="Reason for recorded COD update"
                />
                <button
                  disabled={busyId === record.id || ncmCodEdit.reason.trim().length < 5 || !adminRecordedCodZero}
                  onClick={() => postAction(record.id, "ncm-cod", ncmCodEdit, "Recorded NCM COD values updated")}
                  className="rounded-md bg-slate-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50"
                >
                  Update recorded COD
                </button>
              </div>
            )}
            {isNcmRoute && ["APPROVED_BY_ADMIN", "NCM_REJECTED"].includes(record.lifecycleStatus) && !record.ncmReturnOrderId && (
              <div className="space-y-2 rounded-md border border-blue-200 bg-blue-50 p-3">
                <p className="text-xs font-bold text-blue-950">Register the existing NCM refund waybills</p>
                <p className="text-[11px] text-blue-900">
                  {isNcmRefund
                    ? "Register the pickup and drop-off IDs created by NCM's refund flow. NCM pays the customer; the approved refund amount remains editable before successful pickup confirmation, while both label COD values are tracked separately."
                    : "Set both pickup and drop-off COD to 0 in the NCM portal. The backend verifies both live labels are zero; Admin then pays the approved refund separately."}
                </p>
                <div className="grid gap-2 sm:grid-cols-2">
                  <input
                    value={ncmWaybillForm.pickupOrderId}
                    onChange={(event) => setNcmWaybills({ ...ncmWaybills, [record.id]: { ...ncmWaybillForm, pickupOrderId: event.target.value } })}
                    className="min-w-0 border border-blue-300 rounded-md px-3 py-2 text-xs"
                    placeholder="Customer pickup waybill ID"
                    inputMode="numeric"
                  />
                  <input
                    value={ncmWaybillForm.dropoffOrderId}
                    onChange={(event) => setNcmWaybills({ ...ncmWaybills, [record.id]: { ...ncmWaybillForm, dropoffOrderId: event.target.value } })}
                    className="min-w-0 border border-blue-300 rounded-md px-3 py-2 text-xs"
                    placeholder="Distributor drop-off waybill ID"
                    inputMode="numeric"
                  />
                  <input
                    value={ncmWaybillForm.reason}
                    onChange={(event) => setNcmWaybills({ ...ncmWaybills, [record.id]: { ...ncmWaybillForm, reason: event.target.value } })}
                    className="min-w-0 border border-blue-300 rounded-md px-3 py-2 text-xs sm:col-span-2"
                    placeholder="NCM portal verification note (required)"
                  />
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={isNcmRefund ? ncmWaybillForm.pickupCodCharge ?? "" : "0"}
                    onChange={(event) => setNcmWaybills({ ...ncmWaybills, [record.id]: { ...ncmWaybillForm, pickupCodCharge: event.target.value } })}
                    disabled={!isNcmRefund}
                    className="min-w-0 border border-blue-300 rounded-md px-3 py-2 text-xs disabled:bg-slate-100"
                    placeholder={isNcmRefund ? "NCM pickup COD" : "NCM pickup COD (fixed at 0)"}
                  />
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={isNcmRefund ? ncmWaybillForm.dropoffCodCharge ?? "" : "0"}
                    onChange={(event) => setNcmWaybills({ ...ncmWaybills, [record.id]: { ...ncmWaybillForm, dropoffCodCharge: event.target.value } })}
                    disabled={!isNcmRefund}
                    className="min-w-0 border border-blue-300 rounded-md px-3 py-2 text-xs disabled:bg-slate-100"
                    placeholder={isNcmRefund ? "NCM drop-off COD" : "NCM drop-off COD (fixed at 0)"}
                  />
                </div>
                <button
                  disabled={
                    busyId === record.id ||
                    !/^\d+$/.test(ncmWaybillForm.pickupOrderId) ||
                    !/^\d+$/.test(ncmWaybillForm.dropoffOrderId) ||
                    ncmWaybillForm.reason.trim().length < 5 ||
                    !/^\d{1,18}(?:\.\d{1,2})?$/.test(String(ncmWaybillForm.pickupCodCharge ?? "").trim()) ||
                    !/^\d{1,18}(?:\.\d{1,2})?$/.test(String(ncmWaybillForm.dropoffCodCharge ?? "").trim())
                  }
                  onClick={() => postAction(record.id, "ncm-waybills", {
                    ...ncmWaybillForm,
                    ...(isNcmRefund ? {} : { pickupCodCharge: "0", dropoffCodCharge: "0" }),
                  }, "NCM refund waybills verified and registered")}
                  className="px-3 py-2 rounded-md bg-blue-800 text-white text-xs font-bold disabled:opacity-50"
                >
                  Verify and register waybills
                </button>
              </div>
            )}
            {canResolve && (
              <div className="grid gap-2 rounded-md border border-orange-200 bg-orange-50 p-3 sm:grid-cols-[auto_1fr_1fr_auto]">
                <select value={resolution.outcome} onChange={(event) => setResolutions({ ...resolutions, [record.id]: { ...resolution, outcome: event.target.value } })} className="border border-orange-300 rounded-md px-2 py-2 text-xs">
                  <option value="FOUND">{requiresReturnWaybillId ? "NCM confirms new return waybill was created" : "NCM confirms vendor return was applied"}</option>
                  <option value="NOT_CREATED">{requiresReturnWaybillId ? "NCM confirms no return waybill was created" : "NCM confirms vendor return was not applied"}</option>
                </select>
                {resolution.outcome === "FOUND" && requiresReturnWaybillId && (
                  <input
                    value={resolution.ncmOrderId}
                    onChange={(event) => setResolutions({ ...resolutions, [record.id]: { ...resolution, ncmOrderId: event.target.value } })}
                    className="border border-orange-300 rounded-md px-3 py-2 text-xs"
                    placeholder="Confirmed NCM return order ID"
                  />
                )}
                <input value={resolution.reason} onChange={(event) => setResolutions({ ...resolutions, [record.id]: { ...resolution, reason: event.target.value } })} className="border border-orange-300 rounded-md px-3 py-2 text-xs" placeholder="Record what NCM confirmed" />
                <button disabled={busyId === record.id || resolution.reason.trim().length < 5 || (resolution.outcome === "FOUND" && requiresReturnWaybillId && !/^\d+$/.test(resolution.ncmOrderId))} onClick={() => postAction(record.id, "resolve-ncm", resolution, "NCM return outcome recorded")} className="px-3 py-2 rounded-md bg-orange-800 text-white text-xs font-bold disabled:opacity-50">Resolve NCM outcome</button>
              </div>
            )}
            {canResolvePickupException && (
              <div className="space-y-2 rounded-md border border-orange-200 bg-orange-50 p-3">
                <p className="text-xs font-semibold text-orange-950">
                  No product handover is recorded. Retry keeps the return open; closing is allowed only after NCM confirms a failed/cancelled pickup.
                </p>
                <input
                  value={note}
                  onChange={(event) => setDecisionNotes({ ...decisionNotes, [record.id]: event.target.value })}
                  className="w-full border border-orange-300 rounded-md px-3 py-2 text-xs"
                  placeholder="Admin action and evidence note (required)"
                />
                <div className="flex flex-wrap gap-2">
                  <button
                    disabled={busyId === record.id || note.trim().length < 5}
                    onClick={() => postAction(record.id, "exception-resolution", { action: "RETRY", reason: note }, "Pickup retry recorded; the return remains open")}
                    className="px-3 py-2 rounded-md bg-blue-800 text-white text-xs font-bold disabled:opacity-50"
                  >
                    Record retry
                  </button>
                  {canCloseUnfulfilled && (
                    <button
                      disabled={busyId === record.id || note.trim().length < 5}
                      onClick={() => postAction(record.id, "exception-resolution", { action: "CLOSE_UNFULFILLED", reason: note }, "Return closed as unfulfilled; no refund or inventory posting was made")}
                      className="px-3 py-2 rounded-md border border-rose-300 text-rose-800 text-xs font-bold disabled:opacity-50"
                    >
                      Close unfulfilled
                    </button>
                  )}
                </div>
              </div>
            )}
            {isNcmRoute && record.ncmReturnOrderId && (
              <button
                disabled={busyId === record.id}
                onClick={() => postAction(record.id, "reconcile-ncm", {}, "NCM return status refreshed")}
                className="px-3 py-2 rounded-md border border-blue-300 text-blue-800 text-xs font-bold disabled:opacity-50"
              >
                Reconcile latest NCM status
              </button>
            )}
            {record.lifecycleStatus === "RECEIVED_AT_WAREHOUSE" &&
              record.deliveryRoute === "NCM" &&
              record.inspectedAt &&
              record.distributorReceivedAt && (
                <div className="space-y-2 rounded-md border border-emerald-200 bg-emerald-50 p-3">
                  <p className="text-xs font-semibold text-emerald-950">
                    Distributor physical receipt and quality inspection are recorded ({record.inspectionResult}). Admin review is still required to finalize the return and refund accounting.
                  </p>
                  <button
                    disabled={busyId === record.id}
                    onClick={() => postAction(record.id, "inspection", {
                      result: record.inspectionResult,
                      notes: record.notes || "Admin confirmed the distributor's recorded inspection.",
                    }, "Distributor inspection finalized")}
                    className="px-3 py-2 rounded-md bg-emerald-800 text-white text-xs font-bold disabled:opacity-50"
                  >
                    Finalize distributor inspection
                  </button>
                </div>
              )}
            {record.lifecycleStatus === "RECEIVED_AT_WAREHOUSE" &&
              record.deliveryRoute === "NCM" &&
              !record.inspectedAt && (
                <p className="rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                  NCM delivery is confirmed. The assigned distributor must physically receive and inspect the parcel before Admin finalizes the return.
                </p>
              )}
            {record.lifecycleStatus === "RECEIVED_AT_WAREHOUSE" && !record.inspectedAt && record.deliveryRoute !== "NCM" && (
              <div className="grid gap-2 border-t border-slate-100 pt-3 sm:grid-cols-[auto_1fr_auto]">
                <select value={inspection.result} onChange={(event) => setInspections({ ...inspections, [record.id]: { ...inspection, result: event.target.value } })} className="border border-slate-300 rounded-md px-2 py-2 text-xs">
                  <option value="RESTOCKABLE">Passed, restockable</option><option value="DAMAGED">Damaged, refund only</option><option value="MISSING">Missing</option><option value="DISPUTED">Disputed</option>
                </select>
                <input value={inspection.notes} onChange={(event) => setInspections({ ...inspections, [record.id]: { ...inspection, notes: event.target.value } })} className="border border-slate-300 rounded-md px-3 py-2 text-xs" placeholder="Inspection notes for damaged/missing/disputed" />
                <button disabled={busyId === record.id || (inspection.result !== "RESTOCKABLE" && inspection.notes.trim().length < 5)} onClick={() => postAction(record.id, "inspection", inspection, "Return inspection recorded")} className="px-3 py-2 rounded-md bg-slate-900 text-white text-xs font-bold disabled:opacity-50">Record inspection</button>
              </div>
            )}
            {record.lifecycleStatus === "REFUND_PENDING" && record.refundPayer !== "DISTRIBUTOR" && (
              <div className="space-y-1">
                <button
                  disabled={busyId === record.id || (isNcmRefund && refundAmount > 0 && !isNcmPickupRefundComplete(record))}
                  onClick={() => postAction(record.id, "refunded", {}, "Return refund completed")}
                  className="px-3 py-2 rounded-md border border-emerald-300 text-emerald-800 text-xs font-bold disabled:opacity-50"
                >
                  {refundAmount <= 0
                    ? "Complete return (no refund due)"
                    : isNcmRefund
                      ? "Confirm NCM pickup refund status"
                      : "Confirm Admin payable settled"}
                </button>
                {isNcmRefund && refundAmount > 0 && !isNcmPickupRefundComplete(record) && (
                  <p className="text-[11px] text-amber-800">
                    Waiting for a successful NCM pickup status{latestPickupStatus ? `; latest: ${readable(latestPickupStatus.status || latestPickupStatus.event)}` : ""}.
                  </p>
                )}
              </div>
            )}
            </div>
          </details>
        );
      })}
      <Pagination
        page={pagination.page || page}
        totalPages={pagination.totalPages}
        total={pagination.total}
        limit={pagination.limit || PAGE_SIZE}
        onPageChange={setPage}
        loading={loading}
      />
    </section>
  );
};

CustomerReturnRequestsPanel.propTypes = {
  token: PropTypes.string.isRequired,
};

export default CustomerReturnRequestsPanel;
