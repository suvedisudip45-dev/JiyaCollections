import React, { useEffect, useRef, useState } from "react";
import { BrowserQRCodeReader } from "@zxing/browser";
import { Camera, X } from "lucide-react";

const REARM_DELAY_MS = 700;

const QRCodeScannerModal = ({ onScan, onClose, title = "Scan product QR code" }) => {
  const videoRef = useRef(null);
  const controlsRef = useRef(null);
  const onScanRef = useRef(onScan);
  const onCloseRef = useRef(onClose);
  const scanLockedRef = useRef(false);
  const unlockTimerRef = useRef(null);
  const [cameraError, setCameraError] = useState("");

  useEffect(() => {
    onScanRef.current = onScan;
  }, [onScan]);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    let disposed = false;
    const rearmScanner = () => {
      if (unlockTimerRef.current) clearTimeout(unlockTimerRef.current);
      unlockTimerRef.current = setTimeout(() => {
        scanLockedRef.current = false;
      }, REARM_DELAY_MS);
    };
    const reader = new BrowserQRCodeReader();
    reader.decodeFromConstraints(
      { audio: false, video: { facingMode: { ideal: "environment" } } },
      videoRef.current,
      (result) => {
        if (!result) return;
        const code = result.getText().trim();
        if (!code) return;
        if (!scanLockedRef.current) {
          scanLockedRef.current = true;
          Promise.resolve(onScanRef.current(code)).then((added) => {
            if (disposed) return;
            if (added) {
              onCloseRef.current();
              return;
            }
            rearmScanner();
          }).catch((error) => {
            if (disposed) return;
            setCameraError(error?.message || "Unable to process this QR code.");
            rearmScanner();
          });
        }
      },
    ).then((controls) => {
      if (disposed) {
        controls.stop();
        return;
      }
      controlsRef.current = controls;
    }).catch((error) => {
      if (!disposed) {
        setCameraError(error?.message || "Unable to start the camera. Check camera permission and use HTTPS.");
      }
    });

    return () => {
      disposed = true;
      if (unlockTimerRef.current) clearTimeout(unlockTimerRef.current);
      controlsRef.current?.stop();
      controlsRef.current = null;
    };
  }, []);

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-4">
      <div className="w-full max-w-lg overflow-hidden rounded-2xl bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
          <h2 className="flex items-center gap-2 text-sm font-bold text-slate-900">
            <Camera className="h-4 w-4" />
            {title}
          </h2>
          <button type="button" onClick={onClose} className="rounded-lg p-1 text-slate-500 hover:bg-slate-100" aria-label="Close QR scanner">
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="space-y-3 p-4">
          <video ref={videoRef} className="aspect-video w-full rounded-xl bg-black object-cover" muted autoPlay playsInline />
          {cameraError ? (
            <p role="alert" className="rounded-lg bg-rose-50 p-3 text-xs text-rose-800">{cameraError}</p>
          ) : (
            <p className="text-center text-xs text-slate-600">
              Center one label in the camera. After it is added, the scanner closes so you can adjust the bill before scanning another item.
            </p>
          )}
          <p className="text-[10px] text-slate-400">Camera access requires permission and a secure HTTPS connection.</p>
        </div>
      </div>
    </div>
  );
};

export default QRCodeScannerModal;
