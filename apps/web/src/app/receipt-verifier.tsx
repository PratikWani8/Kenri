"use client";

// #398: the verify side of eligibility receipts, shared by the receipt panel on a
// program page and the standalone /verify/ route. Everything runs in this tab:
// scanning, verification and caseworker decryption make no network requests.
import { useEffect, useId, useRef, useState, type ChangeEvent } from "react";
import {
  verifyEligibilityReceipt, importReceiptPublicKeyJwk,
} from "../../../../packages/consent/receipts.mjs";
import {
  parseEligibilityReceipt,
  decodeReceiptFragment,
} from "../../../../packages/packet/eligibility_receipt.mjs";
import { decodeCasePacketFragment, type CasePacketQrPayload } from "../lib/case-packet";
import {
  detectQrScanSupport, getBarcodeDetectorConstructor, type QrScanSupport,
} from "../lib/receipt-capabilities";
import { decryptCaseworkerReceipt, generateCaseworkerKeyPair } from "../lib/caseworker-keys";
import {
  MAX_BATCH_RECEIPTS,
  verifyReceiptBatch,
  type BatchReceiptStatus,
  type BatchReceiptVerificationSummary,
} from "../lib/batch-receipt-verify";
import { useI18n } from "./locale-provider";

const BATCH_STATUS_KEYS: Record<BatchReceiptStatus, string> = {
  trusted_ok: "receipt.batch_status_trusted_ok",
  embedded_ok: "receipt.batch_status_embedded_ok",
  invalid: "receipt.batch_status_invalid",
  parse_failed: "receipt.batch_status_parse_failed",
};

const OUTCOME_LABEL_KEYS: Record<string, string> = {
  eligible: "timeline.outcome_eligible",
  ineligible: "timeline.outcome_ineligible",
  needs_info: "timeline.outcome_needs_info",
  not_in_force: "timeline.outcome_not_in_force",
};

export function ReceiptVerifier({ onFragmentLoaded }: { onFragmentLoaded?: () => void }) {
  const { t } = useI18n();
  const idPrefix = useId();
  const scanHintId = `${idPrefix}-scan-hint`;
  const [busy, setBusy] = useState(false);
  const [receiptJson, setReceiptJson] = useState("");
  const [trustedKey, setTrustedKey] = useState("");
  const [verificationKey, setVerificationKey] = useState("");
  const [packetPayload, setPacketPayload] = useState<CasePacketQrPayload | null>(null);
  const [scanMessageKey, setScanMessageKey] = useState("");
  const [cameraActive, setCameraActive] = useState(false);
  // null until detected on the client, so the static export never enables scan controls it cannot run.
  const [scanSupport, setScanSupport] = useState<QrScanSupport | null>(null);
  // Caseworker decryption: the private key lives in this state only and is never saved.
  const [privateKeyText, setPrivateKeyText] = useState("");
  const [envelopeText, setEnvelopeText] = useState("");
  const [decryptMessageKey, setDecryptMessageKey] = useState("");
  const [generatedKeys, setGeneratedKeys] = useState<{ publicJwk: string; privateJwk: string } | null>(null);
  const [batchInput, setBatchInput] = useState("");
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchSummary, setBatchSummary] = useState<BatchReceiptVerificationSummary | null>(null);
  const [batchMessageKey, setBatchMessageKey] = useState("");
  const verifyRevision = useRef(0);
  const batchRevision = useRef(0);
  const batchRunIdRef = useRef(0);
  const trustedKeyRef = useRef(trustedKey);
  trustedKeyRef.current = trustedKey;
  const onFragmentLoadedRef = useRef(onFragmentLoaded);
  onFragmentLoadedRef.current = onFragmentLoaded;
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
    setScanSupport(detectQrScanSupport());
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
    const hashIdx = trimmed.indexOf("#receipt=");
    const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx) : trimmed.startsWith("receipt=") ? `#${trimmed}` : "";
    if (fragment) {
      const packet = decodeCasePacketFragment(fragment);
      if (packet) {
        setPacketPayload(packet);
        setReceiptJson(JSON.stringify(packet, null, 2));
        setVerificationKey("");
        return;
      }
    }
    setPacketPayload(null);
    let normalizedJson = trimmed;
    if (trimmed.includes("#receipt=") || trimmed.startsWith("receipt=")) {
      const decoded = decodeReceiptFragment(trimmed);
      normalizedJson = decoded.json;
    } else {
      parseEligibilityReceipt(trimmed);
    }
    setReceiptJson(normalizedJson);
    await verifySerialized(normalizedJson, trustedKeyRef.current);
  }

  useEffect(() => {
    if (typeof window === "undefined") return;

    const handleHash = () => {
      const hash = window.location.hash;
      if (!hash || !hash.includes("receipt=")) return;
      onFragmentLoadedRef.current?.();
      try {
        const decoded = decodeReceiptFragment(hash);
        setReceiptJson(decoded.json);
        setScanMessageKey("receipt.fragment_loaded");
        void verifySerialized(decoded.json, trustedKeyRef.current);
      } catch {
        verifyRevision.current += 1;
        setVerificationKey("receipt.verify_parse_failed");
      }
    };

    handleHash();
    window.addEventListener("hashchange", handleHash);
    return () => {
      window.removeEventListener("hashchange", handleHash);
    };
  }, []);

  async function onQrFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    const Detector = getBarcodeDetectorConstructor();
    if (!Detector || !detectQrScanSupport().image) {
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
    if (!Detector || !detectQrScanSupport().camera) {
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
    setVerificationKey("");
  }

  async function decryptAndVerify() {
    setBusy(true);
    setDecryptMessageKey("");
    try {
      const json = await decryptCaseworkerReceipt(privateKeyText.trim(), envelopeText.trim());
      setReceiptJson(json);
      setDecryptMessageKey("receipt.decrypt_ok");
      await verifySerialized(json, trustedKeyRef.current);
    } catch {
      setDecryptMessageKey("receipt.decrypt_failed");
      setBusy(false);
    }
  }

  async function generateKeys() {
    try {
      const { publicJwk, privateJwk } = await generateCaseworkerKeyPair();
      setGeneratedKeys({ publicJwk: JSON.stringify(publicJwk), privateJwk: JSON.stringify(privateJwk) });
    } catch {
      setGeneratedKeys(null);
      setDecryptMessageKey("receipt.decrypt_failed");
    }
  }

  async function verifyBatch() {
    const revision = ++batchRevision.current;
    const runId = ++batchRunIdRef.current;
    setBatchMessageKey("");
    setBatchSummary(null);
    if (!batchInput.trim()) {
      setBatchMessageKey("receipt.batch_empty");
      return;
    }
    setBatchBusy(true);
    try {
      const summary = await verifyReceiptBatch(batchInput, trustedKeyRef.current, MAX_BATCH_RECEIPTS);
      if (revision !== batchRevision.current) return;
      if (summary.total === 0) {
        setBatchMessageKey("receipt.batch_empty");
        return;
      }
      setBatchSummary(summary);
    } finally {
      if (runId === batchRunIdRef.current) {
        setBatchBusy(false);
      }
    }
  }

  return (
    <div className="receipt-verifier">
      <p className="muted">{t("receipt.verify_description")}</p>
      <div className="actions">
        <label className="secondary">
          {t("receipt.scan_image")}
          <input
            type="file"
            accept="image/*"
            disabled={!scanSupport?.image}
            aria-describedby={scanSupport && !scanSupport.image ? scanHintId : undefined}
            onChange={(event) => void onQrFileChange(event)}
          />
        </label>
        {!cameraActive ? (
          <button
            type="button"
            className="secondary"
            disabled={busy || !scanSupport?.camera}
            aria-describedby={scanSupport && !scanSupport.camera ? scanHintId : undefined}
            onClick={() => void startCameraScan()}
          >
            {t("receipt.scan_camera")}
          </button>
        ) : (
          <button type="button" className="secondary" onClick={stopCamera}>
            {t("receipt.stop_camera")}
          </button>
        )}
      </div>
      {scanSupport && (!scanSupport.image || !scanSupport.camera) && (
        <p className="muted" id={scanHintId}>
          {t(scanSupport.image || scanSupport.camera ? "receipt.qr_scan_partial_hint" : "receipt.qr_scan_unavailable_hint")}
        </p>
      )}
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
            batchRevision.current += 1;
            setTrustedKey(event.target.value);
            setVerificationKey("");
            setBatchSummary(null);
            setBatchMessageKey("");
          }}
          rows={3}
          autoComplete="off"
        />
      </label>
      <div className="actions">
        <button type="button" className="secondary" disabled={busy || !receiptJson.trim()} onClick={() => void verifySerialized(receiptJson)}>{t("receipt.verify_button")}</button>
      </div>
      <p role="status">{verificationKey ? t(verificationKey) : ""}</p>
      <details>
        <summary>{t("receipt.batch_heading")}</summary>
        <p className="muted">{t("receipt.batch_description")}</p>
        <label className="question">
          {t("receipt.batch_input_label")}
          <textarea
            value={batchInput}
            onChange={(event) => {
              batchRevision.current += 1;
              setBatchInput(event.target.value);
              setBatchSummary(null);
              setBatchMessageKey("");
            }}
            rows={6}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <div className="actions">
          <button
            type="button"
            className="secondary"
            disabled={busy || batchBusy || !batchInput.trim()}
            onClick={() => void verifyBatch()}
          >
            {t("receipt.batch_verify_button")}
          </button>
        </div>
        <p role="status">
          {batchMessageKey
            ? t(batchMessageKey)
            : batchSummary
              ? t("receipt.batch_summary")
                  .replace("{total}", String(batchSummary.total))
                  .replace("{passed}", String(batchSummary.passed))
                  .replace("{failed}", String(batchSummary.failed))
              : ""}
        </p>
        {batchSummary && batchSummary.truncated > 0 && (
          <p className="muted">
            {t("receipt.batch_truncated")
              .replace("{max}", String(MAX_BATCH_RECEIPTS))
              .replace("{skipped}", String(batchSummary.truncated))}
          </p>
        )}
        {batchSummary && batchSummary.results.length > 0 && (
          <ul className="batch-receipt-results">
            {batchSummary.results.map((item) => (
              <li key={`${item.index}-${item.status}`}>
                <strong>#{item.index}</strong>
                {item.schemeId
                  ? ` (${item.schemeId}${
                      item.outcome
                        ? ` · ${Object.hasOwn(OUTCOME_LABEL_KEYS, item.outcome) ? t(OUTCOME_LABEL_KEYS[item.outcome]) : item.outcome}`
                        : ""
                    })`
                  : ""}:{" "}
                {t(BATCH_STATUS_KEYS[item.status])}
              </li>
            ))}
          </ul>
        )}
      </details>
      <details>
        <summary>{t("receipt.decrypt_heading")}</summary>
        <p className="muted">{t("receipt.decrypt_description")}</p>
        <label className="question">
          {t("receipt.private_key_label")}
          <textarea
            value={privateKeyText}
            onChange={(event) => { setPrivateKeyText(event.target.value); setDecryptMessageKey(""); }}
            rows={3}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <label className="question">
          {t("receipt.envelope_label")}
          <textarea
            value={envelopeText}
            onChange={(event) => { setEnvelopeText(event.target.value); setDecryptMessageKey(""); }}
            rows={5}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <div className="actions">
          <button
            type="button"
            className="secondary"
            disabled={busy || !privateKeyText.trim() || !envelopeText.trim()}
            onClick={() => void decryptAndVerify()}
          >
            {t("receipt.decrypt_button")}
          </button>
          <button type="button" className="secondary" disabled={busy} onClick={() => void generateKeys()}>
            {t("receipt.generate_keys")}
          </button>
        </div>
        <p role="status">{decryptMessageKey ? t(decryptMessageKey) : ""}</p>
        {generatedKeys && (
          <>
            <p className="muted">{t("receipt.generate_keys_note")}</p>
            <label className="question">
              {t("receipt.generated_public_label")}
              <textarea readOnly value={generatedKeys.publicJwk} rows={3} />
            </label>
            <label className="question">
              {t("receipt.generated_private_label")}
              <textarea readOnly value={generatedKeys.privateJwk} rows={3} />
            </label>
          </>
        )}
      </details>
    </div>
  );
}
