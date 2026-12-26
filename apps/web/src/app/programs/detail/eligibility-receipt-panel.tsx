"use client";

import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { triggerBlobDownload } from "../../../lib/download";
import { encodeQrMatrix, qrMatrixToSvgPath } from "../../../lib/qr-encode.mjs";
import type { WasmDecision } from "../../../lib/wasm-engine";
import {
  generateReceiptKeyPair, signEligibilityReceipt, verifyEligibilityReceipt,
  exportReceiptPublicKeyJwk, importReceiptPublicKeyJwk,
} from "../../../../../../packages/consent/receipts.mjs";
import {
  encryptForRecipient, importECDHPublicKeyJwk,
} from "../../../../../../packages/consent/sharing.mjs";
import {
  serializeEligibilityReceipt,
  parseEligibilityReceipt,
  encodeReceiptFragment,
  decodeReceiptFragment,
} from "../../../../../../packages/packet/eligibility_receipt.mjs";
import { useI18n } from "../../locale-provider";

interface BarcodeDetectorResultLike {
  rawValue?: string;
}

interface BarcodeDetectorLike {
  detect(source: ImageBitmap | HTMLVideoElement): Promise<BarcodeDetectorResultLike[]>;
}

type BarcodeDetectorConstructor = new (options?: { formats?: string[] }) => BarcodeDetectorLike;

function getBarcodeDetectorConstructor(): BarcodeDetectorConstructor | null {
  if (typeof window === "undefined") return null;
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorConstructor }).BarcodeDetector;
  return typeof ctor === "function" ? ctor : null;
}

function downloadReceipt(json: string) {
  triggerBlobDownload("kenri-eligibility-receipt.json", "application/json", json);
}

export function EligibilityReceiptPanel({ decision }: { decision?: WasmDecision }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [receiptJson, setReceiptJson] = useState("");
  const [signerKey, setSignerKey] = useState("");
  const [trustedKey, setTrustedKey] = useState("");
  const [messageKey, setMessageKey] = useState("");
  const [verificationKey, setVerificationKey] = useState("");
  const [scanMessageKey, setScanMessageKey] = useState("");
  const [cameraActive, setCameraActive] = useState(false);
  const [caseworkerKey, setCaseworkerKey] = useState("");
  const [encryptedPayload, setEncryptedPayload] = useState("");
  const [shareMessageKey, setShareMessageKey] = useState("");
  const encryptRevision = useRef(0);
  const verifyRevision = useRef(0);
  const trustedKeyRef = useRef(trustedKey);
  trustedKeyRef.current = trustedKey;
  const scanSessionRef = useRef(0);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanTimerRef = useRef<number | null>(null);

  function stopCamera() {
    scanSessionRef.current += 1;
    if (scanTimerRef.current !== null) {
      window.clearInterval(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraActive(false);
  }

  useEffect(() => {
    return () => {
      stopCamera();
    };
  }, []);

  useEffect(() => {
    if (!cameraActive) return;
    const video = videoRef.current;
    const stream = streamRef.current;
    if (!video || !stream) return;
    video.srcObject = stream;
    void video.play().catch(() => {
      // Ignore play interruptions if camera is stopped before playback starts
    });
  }, [cameraActive]);

  async function verifySerialized(rawJson: string, overrideTrustedKey = trustedKeyRef.current) {
    const revision = ++verifyRevision.current;
    setBusy(true);
    setVerificationKey("");
    try {
      const { receipt, publicKey } = parseEligibilityReceipt(rawJson);
      const key = overrideTrustedKey.trim() ? JSON.parse(overrideTrustedKey) as JsonWebKey : publicKey;
      const imported = await importReceiptPublicKeyJwk(key);
      const valid = await verifyEligibilityReceipt(imported, receipt);
      if (revision !== verifyRevision.current) return;
      if (!valid) {
        setVerificationKey("receipt.verify_invalid");
      } else if (overrideTrustedKey.trim()) {
        setVerificationKey("receipt.verify_trusted_ok");
      } else {
        setVerificationKey("receipt.verify_embedded_ok");
      }
    } catch {
      if (revision !== verifyRevision.current) return;
      setVerificationKey("receipt.verify_parse_failed");
    } finally {
      if (revision === verifyRevision.current) {
        setBusy(false);
      }
    }
  }

  async function applyScannedOrFragmentValue(rawValue: string) {
    const trimmed = rawValue.trim();
    let normalizedJson = trimmed;
    if (trimmed.includes("#receipt=") || trimmed.startsWith("receipt=")) {
      const decoded = decodeReceiptFragment(trimmed);
      normalizedJson = decoded.json;
    } else {
      parseEligibilityReceipt(trimmed);
    }
    setReceiptJson(normalizedJson);
    setSignerKey("");
    invalidateEncryptedPayload();
    await verifySerialized(normalizedJson, trustedKeyRef.current);
  }

  useEffect(() => {
    if (typeof window === "undefined") return;

    const handleHash = () => {
      const hash = window.location.hash;
      if (!hash || !hash.includes("receipt=")) return;
      try {
        const decoded = decodeReceiptFragment(hash);
        setReceiptJson(decoded.json);
        setSignerKey("");
        invalidateEncryptedPayload();
        setScanMessageKey("receipt.fragment_loaded");
        setPanelOpen(true);
        void verifySerialized(decoded.json, trustedKeyRef.current);
      } catch {
        verifyRevision.current += 1;
        setPanelOpen(true);
        setVerificationKey("receipt.verify_parse_failed");
      }
    };

    handleHash();
    window.addEventListener("hashchange", handleHash);
    return () => {
      window.removeEventListener("hashchange", handleHash);
    };
  }, []);

  const qrPayload = useMemo(() => {
    if (!receiptJson.trim()) return null;
    try {
      const fragment = encodeReceiptFragment(receiptJson);
      if (typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null") {
        return `${window.location.origin}${window.location.pathname}${window.location.search ?? ""}${fragment}`;
      }
      return fragment;
    } catch {
      return null;
    }
  }, [receiptJson]);

  const qrResult = useMemo(() => {
    if (!qrPayload) return { svg: null, errorKey: "" };
    try {
      const { size, modules } = encodeQrMatrix(qrPayload);
      return { svg: { size, path: qrMatrixToSvgPath(modules) }, errorKey: "" };
    } catch {
      return { svg: null, errorKey: "receipt.qr_too_large" };
    }
  }, [qrPayload]);

  function invalidateEncryptedPayload() {
    encryptRevision.current += 1;
    setEncryptedPayload("");
    setShareMessageKey("");
  }

  async function exportReceipt() {
    if (!decision) return;
    verifyRevision.current += 1;
    setBusy(true);
    setMessageKey("");
    invalidateEncryptedPayload();
    try {
      // Ephemeral, non-extractable private key stays inside this browser tab.
      // It does NOT make the check an official, issuer-verified determination.
      const pair = await generateReceiptKeyPair();
      const signed = await signEligibilityReceipt(pair.privateKey, decision);
      const publicJwk = await exportReceiptPublicKeyJwk(pair.publicKey);
      const json = serializeEligibilityReceipt(signed, publicJwk);
      setReceiptJson(json);
      setSignerKey(JSON.stringify(publicJwk));
      downloadReceipt(json);
      setMessageKey("receipt.exported_msg");
    } catch {
      setMessageKey("receipt.export_failed");
    } finally {
      setBusy(false);
    }
  }

  async function verify() {
    await verifySerialized(receiptJson);
  }

  async function copyReceipt() {
    try {
      await navigator.clipboard.writeText(receiptJson);
      setMessageKey("receipt.copied_msg");
    } catch {
      setMessageKey("receipt.copy_failed");
    }
  }

  async function copyFragmentLink() {
    if (!qrPayload) return;
    try {
      await navigator.clipboard.writeText(qrPayload);
      setMessageKey("receipt.fragment_copied");
    } catch {
      setMessageKey("receipt.copy_failed");
    }
  }

  async function onQrFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    const Detector = getBarcodeDetectorConstructor();
    if (!Detector || typeof createImageBitmap !== "function") {
      setScanMessageKey("receipt.qr_scan_unsupported");
      return;
    }

    setScanMessageKey("");
    try {
      const bitmap = await createImageBitmap(file);
      try {
        const detector = new Detector({ formats: ["qr_code"] });
        const codes = await detector.detect(bitmap);
        const value = codes.find((item) => typeof item.rawValue === "string" && item.rawValue.trim())?.rawValue;
        if (!value) {
          setScanMessageKey("receipt.qr_not_found");
          return;
        }
        await applyScannedOrFragmentValue(value);
        setScanMessageKey("receipt.qr_decoded_ok");
      } finally {
        bitmap.close();
      }
    } catch {
      setScanMessageKey("receipt.qr_scan_failed");
    }
  }

  async function startCameraScan() {
    const Detector = getBarcodeDetectorConstructor();
    if (!Detector || typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setScanMessageKey("receipt.qr_scan_unsupported");
      return;
    }

    stopCamera();
    const session = scanSessionRef.current;
    setScanMessageKey("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
        audio: false,
      });
      if (session !== scanSessionRef.current) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
        return;
      }
      streamRef.current = stream;
      setCameraActive(true);

      const detector = new Detector({ formats: ["qr_code"] });
      scanTimerRef.current = window.setInterval(() => {
        if (session !== scanSessionRef.current) return;
        const video = videoRef.current;
        if (!video || video.readyState < 2) return;
        void detector.detect(video).then((codes) => {
          if (session !== scanSessionRef.current) return;
          const value = codes.find((item) => typeof item.rawValue === "string" && item.rawValue.trim())?.rawValue;
          if (!value) return;
          stopCamera();
          void applyScannedOrFragmentValue(value).then(
            () => setScanMessageKey("receipt.qr_decoded_ok"),
            () => setScanMessageKey("receipt.qr_scan_failed")
          );
        }).catch(() => {
          // Ignore transient frame decode failures while scanning
        });
      }, 350);
    } catch {
      if (session === scanSessionRef.current) {
        stopCamera();
        setScanMessageKey("receipt.qr_scan_failed");
      }
    }
  }

  function onReceiptChange(event: ChangeEvent<HTMLTextAreaElement>) {
    verifyRevision.current += 1;
    setReceiptJson(event.target.value);
    setSignerKey("");
    setVerificationKey("");
    invalidateEncryptedPayload();
  }

  async function encryptForCaseworker() {
    const revision = ++encryptRevision.current;
    setBusy(true);
    setShareMessageKey("");
    setEncryptedPayload("");
    try {
      const trimmed = caseworkerKey.trim();
      if (!trimmed) {
        setShareMessageKey("receipt.caseworker_key_missing");
        return;
      }
      const jwk = JSON.parse(trimmed) as JsonWebKey;
      const recipientKey = await importECDHPublicKeyJwk(jwk);
      const source = receiptJson.trim()
        ? JSON.parse(receiptJson)
        : await (async () => {
          if (!decision) {
            throw new Error("No decision available to sign");
          }
          const pair = await generateReceiptKeyPair();
          const signed = await signEligibilityReceipt(pair.privateKey, decision);
          const publicJwk = await exportReceiptPublicKeyJwk(pair.publicKey);
          const json = serializeEligibilityReceipt(signed, publicJwk);
          if (revision === encryptRevision.current) {
            setReceiptJson(json);
            setSignerKey(JSON.stringify(publicJwk));
          }
          return JSON.parse(json);
        })();
      const envelope = await encryptForRecipient(recipientKey, source);
      if (revision !== encryptRevision.current) {
        return;
      }
      setEncryptedPayload(JSON.stringify(envelope, null, 2));
      setShareMessageKey("receipt.encrypted_ok");
    } catch {
      if (revision !== encryptRevision.current) {
        return;
      }
      setShareMessageKey("receipt.encrypt_failed");
    } finally {
      setBusy(false);
    }
  }

  async function copyEncrypted() {
    try {
      await navigator.clipboard.writeText(encryptedPayload);
      setShareMessageKey("receipt.encrypted_copied");
    } catch {
      setShareMessageKey("receipt.copy_failed");
    }
  }

  function downloadEncrypted() {
    triggerBlobDownload("kenri-encrypted-receipt.json", "application/json", encryptedPayload);
  }

  return (
    <details className="panel" open={panelOpen} onToggle={(event) => setPanelOpen(event.currentTarget.open)}>
      <summary>{t("receipt.summary")}</summary>
      <p className="muted">{t("receipt.description")}</p>
      <div className="actions">
        <button type="button" className="secondary" disabled={busy || !decision} onClick={() => void exportReceipt()}>{t("receipt.export")}</button>
        <button type="button" className="secondary" disabled={!receiptJson || busy} onClick={() => void copyReceipt()}>{t("receipt.copy_qr")}</button>
        <button type="button" className="secondary" disabled={!qrPayload || busy} onClick={() => void copyFragmentLink()}>{t("receipt.copy_fragment")}</button>
      </div>
      {qrResult.svg && (
        <div className="qr-preview">
          <p className="muted">{t("receipt.qr_heading")}</p>
          <svg
            role="img"
            aria-label={t("receipt.qr_alt")}
            width={192}
            height={192}
            viewBox={`-4 -4 ${qrResult.svg.size + 8} ${qrResult.svg.size + 8}`}
            shapeRendering="crispEdges"
          >
            <rect x={-4} y={-4} width={qrResult.svg.size + 8} height={qrResult.svg.size + 8} fill="#ffffff" />
            <path d={qrResult.svg.path} fill="#000000" />
          </svg>
        </div>
      )}
      {qrResult.errorKey && (
        <p className="muted" role="status">{t(qrResult.errorKey)}</p>
      )}
      {signerKey && (
        <details>
          <summary>{t("receipt.view_key")}</summary>
          <p className="muted">{t("receipt.verify_key_note")}</p>
          <textarea aria-label={t("receipt.view_key")} readOnly value={signerKey} rows={3} />
        </details>
      )}
      <p role="status">{messageKey ? t(messageKey) : ""}</p>
      <h3>{t("receipt.verify_heading")}</h3>
      <p className="muted">{t("receipt.verify_description")}</p>
      <div className="actions">
        <label className="secondary">
          {t("receipt.scan_image")}
          <input type="file" accept="image/*" onChange={(event) => void onQrFileChange(event)} />
        </label>
        {!cameraActive ? (
          <button type="button" className="secondary" disabled={busy} onClick={() => void startCameraScan()}>
            {t("receipt.scan_camera")}
          </button>
        ) : (
          <button type="button" className="secondary" onClick={stopCamera}>
            {t("receipt.stop_camera")}
          </button>
        )}
      </div>
      {cameraActive && (
        <div>
          <video ref={videoRef} muted playsInline width={280} height={210} />
        </div>
      )}
      <p role="status">{scanMessageKey ? t(scanMessageKey) : ""}</p>
      <label className="question">
        {t("receipt.json_label")}
        <textarea value={receiptJson} onChange={onReceiptChange} rows={5} autoComplete="off" />
      </label>
      <label className="question">
        {t("receipt.trusted_key_label")}
        <textarea
          value={trustedKey}
          onChange={(event) => {
            verifyRevision.current += 1;
            setTrustedKey(event.target.value);
            setVerificationKey("");
          }}
          rows={3}
          autoComplete="off"
        />
      </label>
      <div className="actions">
        <button type="button" className="secondary" disabled={busy || !receiptJson.trim()} onClick={() => void verify()}>{t("receipt.verify_button")}</button>
      </div>
      <p role="status">{verificationKey ? t(verificationKey) : ""}</p>
      <h3>{t("receipt.encrypt_heading")}</h3>
      <p className="muted">{t("receipt.encrypt_description")}</p>
      <label className="question">
        {t("receipt.caseworker_key_label")}
        <textarea
          value={caseworkerKey}
          onChange={(event) => {
            setCaseworkerKey(event.target.value);
            invalidateEncryptedPayload();
          }}
          rows={3}
          autoComplete="off"
        />
      </label>
      <div className="actions">
        <button type="button" className="secondary" disabled={busy || !caseworkerKey.trim() || (!receiptJson.trim() && !decision)} onClick={() => void encryptForCaseworker()}>
          {t("receipt.encrypt_button")}
        </button>
        <button type="button" className="secondary" disabled={!encryptedPayload || busy} onClick={() => void copyEncrypted()}>
          {t("receipt.copy_encrypted")}
        </button>
        <button type="button" className="secondary" disabled={!encryptedPayload || busy} onClick={downloadEncrypted}>
          {t("receipt.download_encrypted")}
        </button>
      </div>
      {encryptedPayload && (
        <label className="question">
          {t("receipt.encrypted_label")}
          <textarea aria-label={t("receipt.encrypted_label")} readOnly value={encryptedPayload} rows={6} />
        </label>
      )}
      <p role="status">{shareMessageKey ? t(shareMessageKey) : ""}</p>
    </details>
  );
}
