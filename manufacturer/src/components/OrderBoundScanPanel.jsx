import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import { Camera, Trash2 } from "lucide-react";
import { backendUrl, useManufacturer } from "../context/ManufacturerContext";

const QRCodeScannerModal = React.lazy(() => import("./QRCodeScannerModal"));

const OrderBoundScanPanel = ({
  contextType,
  contextId,
  title = "Scan progress",
  scannerTitle = "Scan approved item QR labels",
  instruction = "Scan a unit QR with the camera, or enter/scan its code below. For legacy un-serialized stock, enter its SKU code.",
  conditionRequired = false,
  disabled = false,
  onProgress,
}) => {
  const { token } = useManufacturer();
  const [progress, setProgress] = useState(null);
  const [scanCode, setScanCode] = useState("");
  const [condition, setCondition] = useState("GOOD");
  const [busy, setBusy] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  const acceptProgress = useCallback((value) => {
    setProgress(value);
    setErrorMessage("");
    onProgress?.(value);
    if (value.complete) setScannerOpen(false);
  }, [onProgress]);

  const loadProgress = useCallback(async () => {
    if (!contextType || !contextId) return;
    try {
      const response = await axios.get(
        `${backendUrl}/api/distributor/warehouse/order-scans/${encodeURIComponent(contextType)}/${encodeURIComponent(contextId)}`,
        { headers: { token } },
      );
      acceptProgress(response.data.progress);
    } catch (error) {
      const message = error.response?.data?.message || "Could not load scan requirements.";
      setErrorMessage(message);
      toast.error(message);
    }
  }, [acceptProgress, contextId, contextType, token]);

  useEffect(() => {
    loadProgress();
  }, [loadProgress]);

  const recordScan = async (value) => {
    const code = String(value || "").trim();
    if (!code || busy || disabled || progress?.complete) return;
    setBusy(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/distributor/warehouse/order-scans`,
        {
          action: "SCAN",
          contextType,
          contextId,
          scanCode: code,
          ...(conditionRequired ? { condition } : {}),
          idempotencyKey: globalThis.crypto?.randomUUID?.() || `scan-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        },
        { headers: { token } },
      );
      acceptProgress(response.data.progress);
      setScanCode("");
      toast.success(`${response.data.progress.scannedQuantity}/${response.data.progress.expectedQuantity} units scanned.`);
    } catch (error) {
      const message = error.response?.data?.message || "Could not record this scan.";
      setErrorMessage(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  const undoScan = async (scanId) => {
    if (busy || disabled) return;
    setBusy(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/distributor/warehouse/order-scans`,
        { action: "UNDO", contextType, contextId, scanId },
        { headers: { token } },
      );
      acceptProgress(response.data.progress);
    } catch (error) {
      const message = error.response?.data?.message || "Could not remove this scan.";
      setErrorMessage(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50 p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[11px] font-bold text-emerald-950">
          {title}
        </p>
        <strong className="rounded-full bg-white px-2.5 py-1 text-[10px] text-emerald-900">
          {progress?.scannedQuantity || 0}/{progress?.expectedQuantity || 0}
        </strong>
      </div>
      <p className="text-[10px] text-emerald-900">
        Scans validate this approved order/request only. They do not update inventory, refunds, or accounting.
      </p>
      <p className="text-[10px] text-emerald-900">
        {instruction}
      </p>
      {errorMessage && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-2 text-[10px] text-rose-800">{errorMessage}</p>}
      {!progress && !errorMessage && <p className="text-[10px] text-slate-600">Loading scan requirements…</p>}
      {progress && (
        <>
          <div className="space-y-1">
            {progress.lines.map((line) => (
              <div key={line.inventorySkuId} className="flex justify-between gap-2 rounded-lg bg-white px-2.5 py-1.5 text-[10px] text-slate-700">
                <span>{line.productName} · {line.size}/{line.color}</span>
                <strong>
                  {line.scannedQuantity}/{line.expectedQuantity}
                  {conditionRequired && ` · good ${line.conditionCounts.GOOD || 0}, damaged ${line.conditionCounts.DAMAGED || 0}`}
                </strong>
              </div>
            ))}
          </div>
          {!progress.complete && (
            <div className="space-y-2">
              <button
                type="button"
                onClick={() => setScannerOpen(true)}
                disabled={busy || disabled}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-800 px-3 py-2.5 text-[11px] font-bold text-white disabled:opacity-50"
              >
                <Camera className="h-4 w-4" /> Scan item QR with camera
              </button>
              <div className="flex flex-wrap gap-2">
                <input
                  value={scanCode}
                  onChange={(event) => setScanCode(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      recordScan(scanCode);
                    }
                  }}
                  disabled={busy || disabled}
                  placeholder="Or enter / scan the item QR, barcode, or SKU code"
                  aria-label="Enter or scan item QR, barcode, or SKU code"
                  className="min-w-0 flex-1 rounded-lg border border-emerald-200 bg-white px-2.5 py-2 text-[10px] disabled:opacity-50"
                />
                {conditionRequired && (
                  <select value={condition} onChange={(event) => setCondition(event.target.value)} disabled={busy || disabled} className="rounded-lg border border-emerald-200 bg-white px-2 py-2 text-[10px]">
                    <option value="GOOD">Good</option>
                    <option value="DAMAGED">Damaged</option>
                  </select>
                )}
                <button type="button" onClick={() => recordScan(scanCode)} disabled={busy || disabled || !scanCode.trim()} className="rounded-lg bg-slate-800 px-3 py-2 text-[10px] font-bold text-white disabled:opacity-50">
                  {busy ? "Saving…" : "Record code"}
                </button>
              </div>
            </div>
          )}
          {progress.scans.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {progress.scans.map((scan) => {
                const line = progress.lines.find((item) => item.inventorySkuId === scan.inventorySkuId);
                return (
                  <div key={scan.id} className="flex flex-col gap-0.5 rounded-lg bg-white px-2 py-1 text-[9px] text-slate-700">
                    <button
                      type="button"
                      onClick={() => undoScan(scan.id)}
                      disabled={busy || disabled}
                      title="Remove accidental scan"
                      className="inline-flex items-center gap-1 text-left disabled:opacity-50"
                    >
                      {line?.size}/{line?.color}{scan.condition ? ` · ${scan.condition.toLowerCase()}` : ""}
                      <Trash2 className="h-3 w-3 text-rose-600" />
                    </button>
                    <span className="break-all font-mono text-[8px] text-slate-500">
                      Scanned code: {scan.scanCode}
                    </span>
                    {scan.purchaser && (
                      <span className="text-[8px] text-slate-500">
                        Purchased by {scan.purchaser.name || "Customer"}
                        {scan.purchaser.phone ? ` · ${scan.purchaser.phone}` : ""}
                        {scan.purchaser.email ? ` · ${scan.purchaser.email}` : ""}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
      {scannerOpen && (
        <React.Suspense fallback={<div className="fixed inset-0 z-[80] grid place-items-center bg-black/70 text-sm text-white">Opening camera scanner...</div>}>
          <QRCodeScannerModal
            title={scannerTitle}
            onScan={recordScan}
            onClose={() => setScannerOpen(false)}
          />
        </React.Suspense>
      )}
    </section>
  );
};

export default OrderBoundScanPanel;
