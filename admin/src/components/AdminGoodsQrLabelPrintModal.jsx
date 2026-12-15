/* eslint-disable react/prop-types */
import { useEffect, useMemo, useState } from "react";
import QRCode from "qrcode";
import { Printer, X } from "lucide-react";

const AdminGoodsQrLabelPrintModal = ({ purchase, onClose }) => {
  const [qrImages, setQrImages] = useState({});
  const [errorMessage, setErrorMessage] = useState("");
  const labels = useMemo(() => (purchase.lines || []).map((line) => ({
    inventorySkuId: line.inventorySku?.id,
    productName: line.product?.name || "Product",
    size: line.inventorySku?.size || "",
    color: line.inventorySku?.color || "",
    quantity: Number(line.quantity),
  })), [purchase.lines]);
  const labelCopies = useMemo(
    () => labels.flatMap((label) => Array.from({ length: label.quantity }, (_, index) => ({
      ...label,
      copyNumber: index + 1,
    }))),
    [labels],
  );
  const uniqueSkuIds = useMemo(
    () => [...new Set(labels.map((label) => label.inventorySkuId).filter(Boolean))],
    [labels],
  );
  const hasInvalidLine = labels.some((label) => (
    !label.inventorySkuId || !Number.isSafeInteger(label.quantity) || label.quantity <= 0
  ));

  useEffect(() => {
    let cancelled = false;
    if (hasInvalidLine) {
      return () => {
        cancelled = true;
      };
    }

    Promise.all(uniqueSkuIds.map(async (inventorySkuId) => [
      inventorySkuId,
      await QRCode.toDataURL(inventorySkuId, {
        errorCorrectionLevel: "M",
        margin: 1,
        width: 256,
      }),
    ])).then((entries) => {
      if (!cancelled) setQrImages(Object.fromEntries(entries));
    }).catch((error) => {
      if (!cancelled) setErrorMessage(error?.message || "Unable to generate QR label images.");
    });
    return () => {
      cancelled = true;
    };
  }, [hasInvalidLine, uniqueSkuIds]);

  const readyToPrint = labelCopies.length > 0 && uniqueSkuIds.every((skuId) => qrImages[skuId]);

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4">
      <style>{`
        @media print {
          @page { size: A4; margin: 5mm; }
          body * { visibility: hidden !important; }
          #admin-goods-qr-print, #admin-goods-qr-print * { visibility: visible !important; }
          #admin-goods-qr-print {
            position: absolute !important;
            inset: 0 !important;
            width: 100% !important;
            max-width: none !important;
            max-height: none !important;
            overflow: visible !important;
            padding: 0 !important;
            background: #fff !important;
          }
          .admin-goods-qr-print-controls { display: none !important; }
          .admin-goods-qr-label-grid {
            display: grid !important;
            grid-template-columns: repeat(3, 62mm) !important;
            gap: 2mm !important;
          }
          .admin-goods-qr-label {
            box-sizing: border-box !important;
            width: 62mm !important;
            height: 30mm !important;
            break-inside: avoid !important;
            page-break-inside: avoid !important;
            border: 0.25mm solid #888 !important;
            padding: 1.5mm !important;
          }
          .admin-goods-qr-label img { width: 25mm !important; height: 25mm !important; }
        }
      `}</style>
      <section
        id="admin-goods-qr-print"
        className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"
        role="dialog"
        aria-modal="true"
        aria-labelledby="admin-goods-qr-title"
      >
        <header className="admin-goods-qr-print-controls flex items-start justify-between gap-3 border-b border-slate-200 p-4">
          <div>
            <h2 id="admin-goods-qr-title" className="text-sm font-bold text-slate-900">Admin Hub product QR labels</h2>
            <p className="mt-1 text-xs text-slate-600">
              {purchase.supplierName} · {purchase.invoiceNumber || purchase.id.slice(-8)} · {labelCopies.length} labels
            </p>
            <p className="mt-1 text-[10px] text-slate-500">
              Each purchased unit gets the QR for its product, size, and color. VAT-review stock remains held until approved or rejected.
            </p>
            <p className="mt-1 text-[10px] text-slate-600">
              {labels.map((label) => `${label.productName} · ${label.size}/${label.color} × ${label.quantity}`).join(" | ")}
            </p>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg p-1 text-slate-500 hover:bg-slate-100" aria-label="Close QR labels">
            <X className="h-5 w-5" />
          </button>
        </header>

        {errorMessage || hasInvalidLine ? (
          <p role="alert" className="m-4 rounded-lg bg-rose-50 p-3 text-xs text-rose-800">
            {errorMessage || "This purchase has incomplete SKU or quantity data. QR labels cannot be generated."}
          </p>
        ) : !readyToPrint ? (
          <p className="p-8 text-center text-xs text-slate-500">Generating QR labels...</p>
        ) : (
          <>
            <div className="admin-goods-qr-print-controls flex justify-end border-b border-slate-200 p-3">
              <button type="button" onClick={() => window.print()} className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-xs font-bold text-white hover:bg-slate-800">
                <Printer className="h-4 w-4" />
                Print {labelCopies.length} labels
              </button>
            </div>
            <div className="admin-goods-qr-label-grid grid grid-cols-1 gap-2 overflow-auto p-4 sm:grid-cols-2 lg:grid-cols-3">
              {labelCopies.map((label) => (
                <article key={`${label.inventorySkuId}-${label.copyNumber}`} className="admin-goods-qr-label flex h-[112px] items-center gap-2 overflow-hidden rounded-lg border border-slate-300 p-2">
                  <img src={qrImages[label.inventorySkuId]} alt={`QR for ${label.productName} ${label.size} ${label.color}`} className="h-24 w-24 shrink-0" />
                  <div className="min-w-0">
                    <p className="line-clamp-2 text-[11px] font-bold leading-tight text-slate-900">{label.productName}</p>
                    <p className="mt-1 text-[10px] text-slate-700">Size: <strong>{label.size}</strong></p>
                    <p className="text-[10px] text-slate-700">Color: <strong>{label.color}</strong></p>
                    <p className="mt-1 break-all text-[8px] text-slate-500">{label.inventorySkuId.slice(-8)}</p>
                  </div>
                </article>
              ))}
            </div>
          </>
        )}
      </section>
    </div>
  );
};

export default AdminGoodsQrLabelPrintModal;
