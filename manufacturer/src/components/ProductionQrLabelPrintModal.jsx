import React, { useEffect, useMemo, useState } from "react";
import QRCode from "qrcode";
import { Printer, X } from "lucide-react";
import { createPortal } from "react-dom";

const LABELS_PER_A4_PAGE = 24;

const ProductionQrLabelPrintModal = ({ request, labels, onClose }) => {
  const [qrImages, setQrImages] = useState({});
  const [errorMessage, setErrorMessage] = useState("");
  const labelCopies = useMemo(
    () => labels.flatMap((label) => Array.from({ length: label.quantity }, (_, index) => ({
      ...label,
      code: label.unitCode || label.inventorySkuId,
      copyNumber: index + 1,
    }))),
    [labels],
  );
  const labelPages = useMemo(() => {
    const pages = [];
    for (let index = 0; index < labelCopies.length; index += LABELS_PER_A4_PAGE) {
      pages.push(labelCopies.slice(index, index + LABELS_PER_A4_PAGE));
    }
    return pages;
  }, [labelCopies]);
  const uniqueCodes = useMemo(
    () => [...new Set(labelCopies.map((label) => label.code))],
    [labelCopies],
  );

  useEffect(() => {
    let cancelled = false;
    Promise.all(uniqueCodes.map(async (code) => [
      code,
      await QRCode.toDataURL(code, {
        errorCorrectionLevel: "M",
        margin: 4,
        width: 512,
      }),
    ])).then((entries) => {
      if (!cancelled) setQrImages(Object.fromEntries(entries));
    }).catch((error) => {
      if (!cancelled) setErrorMessage(error?.message || "Unable to generate QR label images.");
    });
    return () => {
      cancelled = true;
    };
  }, [uniqueCodes]);

  const readyToPrint = labelCopies.length > 0 && uniqueCodes.every((code) => qrImages[code]);

  return createPortal(
    <div id="production-qr-print-overlay" className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4">
      <style>{`
        @media print {
          @page { size: A4 portrait; margin: 5mm; }
          html, body {
            width: 200mm !important;
            min-width: 200mm !important;
            height: auto !important;
            min-height: 0 !important;
            margin: 0 !important;
            padding: 0 !important;
            overflow: visible !important;
          }
          body > *:not(#production-qr-print-overlay) { display: none !important; }
          #production-qr-print-overlay {
            position: static !important;
            display: block !important;
            width: 200mm !important;
            height: auto !important;
            min-height: 0 !important;
            margin: 0 auto !important;
            padding: 0 !important;
            overflow: visible !important;
            background: #fff !important;
          }
          #production-qr-print {
            position: static !important;
            display: block !important;
            width: 100% !important;
            height: auto !important;
            max-width: none !important;
            max-height: none !important;
            overflow: visible !important;
            padding: 0 !important;
            margin: 0 !important;
            border-radius: 0 !important;
            box-shadow: none !important;
            background: #fff !important;
          }
          .qr-print-controls { display: none !important; }
          .qr-label-pages {
            display: block !important;
            width: 200mm !important;
            padding: 0 !important;
            overflow: visible !important;
          }
          .qr-label-page {
            box-sizing: border-box !important;
            width: 200mm !important;
            height: 287mm !important;
            margin: 0 !important;
            padding: 0 !important;
            overflow: hidden !important;
            break-after: page !important;
            page-break-after: always !important;
            break-inside: avoid !important;
            page-break-inside: avoid !important;
          }
          .qr-label-page:last-child {
            break-after: auto !important;
            page-break-after: auto !important;
          }
          .qr-label-grid {
            display: grid !important;
            grid-template-columns: repeat(3, 62mm) !important;
            align-content: start !important;
            justify-content: center !important;
            gap: 2mm !important;
            width: 200mm !important;
            padding: 0 !important;
            overflow: visible !important;
          }
          .qr-product-label {
            display: flex !important;
            box-sizing: border-box !important;
            width: 62mm !important;
            height: 30mm !important;
            break-inside: avoid !important;
            page-break-inside: avoid !important;
            border: 0.25mm solid #888 !important;
            border-radius: 0 !important;
            padding: 1mm !important;
            overflow: hidden !important;
          }
          .qr-product-label img {
            display: block !important;
            flex: 0 0 25mm !important;
            width: 25mm !important;
            height: 25mm !important;
            max-width: none !important;
            object-fit: contain !important;
          }
        }
      `}</style>
      <section id="production-qr-print" className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <header className="qr-print-controls flex items-start justify-between gap-3 border-b border-slate-200 p-4">
          <div>
            <h2 className="text-sm font-bold text-slate-900">Product QR labels</h2>
            <p className="mt-1 text-xs text-slate-600">
              {request.product?.name || "Production item"} · {labelCopies.length} labels for accepted good units
            </p>
            <p className="mt-1 text-[10px] text-slate-500">
              Each copy has the same QR for its product, size, and color. Choose label stock in the print dialog.
            </p>
            <p className="mt-1 text-[10px] text-slate-500">Print using A4 portrait at 100% scale.</p>
            <p className="mt-1 text-[10px] text-slate-600">
              {labels.map((label) => `${label.size}/${label.color} × ${label.quantity}`).join(" · ")}
            </p>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg p-1 text-slate-500 hover:bg-slate-100" aria-label="Close QR labels">
            <X className="h-5 w-5" />
          </button>
        </header>

        {errorMessage ? (
          <p role="alert" className="m-4 rounded-lg bg-rose-50 p-3 text-xs text-rose-800">{errorMessage}</p>
        ) : !readyToPrint ? (
          <p className="p-8 text-center text-xs text-slate-500">Generating QR labels...</p>
        ) : (
          <>
            <div className="qr-print-controls flex justify-end border-b border-slate-200 p-3">
              <button type="button" onClick={() => window.print()} className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-xs font-bold text-white hover:bg-slate-800">
                <Printer className="h-4 w-4" />
                Print {labelCopies.length} labels
              </button>
            </div>
            <div className="qr-label-pages flex flex-col gap-4 overflow-auto p-4">
              {labelPages.map((page, pageIndex) => (
                <div key={`page-${pageIndex + 1}`} className="qr-label-page">
                  <div className="qr-label-grid grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {page.map((label) => (
                      <article key={`${label.code}-${label.copyNumber}`} className="qr-product-label flex h-[112px] items-center gap-2 overflow-hidden rounded-lg border border-slate-300 p-2">
                        <img src={qrImages[label.code]} alt={`QR for ${label.productName} ${label.size} ${label.color}`} className="h-24 w-24 shrink-0" />
                        <div className="min-w-0">
                          <p className="line-clamp-2 text-[11px] font-bold leading-tight text-slate-900">{label.productName}</p>
                          <p className="mt-1 text-[10px] text-slate-700">Size: <strong>{label.size}</strong></p>
                          <p className="text-[10px] text-slate-700">Color: <strong>{label.color}</strong></p>
                          <p className="mt-1 text-[8px] font-semibold uppercase tracking-wide text-slate-500">{label.unitCode ? "Unit code" : "SKU code"}</p>
                          <p className="text-[11px] font-black tracking-[0.12em] text-slate-900">{label.unitCode || label.skuCode || label.inventorySkuId.slice(-8)}</p>
                        </div>
                      </article>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </section>
    </div>,
    document.body,
  );
};

export default ProductionQrLabelPrintModal;
