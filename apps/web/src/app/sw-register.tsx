"use client";

import { useEffect, useRef, useState } from "react";
import { useI18n } from "./locale-provider";

export function ServiceWorkerRegistrar() {
  const { t } = useI18n();
  const [waitingWorker, setWaitingWorker] = useState<ServiceWorker | null>(null);
  const updateAcceptedRef = useRef(false);
  const refreshingRef = useRef(false);

  useEffect(() => {
    if (
      process.env.NODE_ENV !== "production" ||
      typeof window === "undefined" ||
      !("serviceWorker" in navigator)
    ) {
      return;
    }

    let cancelled = false;
    let registration: ServiceWorkerRegistration | undefined;
    let trackedWorker: ServiceWorker | null = null;

    const notifyWaiting = (worker: ServiceWorker | null) => {
      if (cancelled || !worker || !navigator.serviceWorker.controller) return;
      setWaitingWorker((current) => (current === worker ? current : worker));
    };

    const handleStateChange = () => {
      if (trackedWorker?.state === "installed" && navigator.serviceWorker.controller) {
        notifyWaiting(trackedWorker);
      }
    };

    const handleUpdateFound = () => {
      const installing = registration?.installing;
      if (!installing) return;
      if (trackedWorker) {
        trackedWorker.removeEventListener("statechange", handleStateChange);
      }
      trackedWorker = installing;
      trackedWorker.addEventListener("statechange", handleStateChange);
    };

    const handleControllerChange = () => {
      if (!updateAcceptedRef.current || refreshingRef.current) return;
      refreshingRef.current = true;
      window.location.reload();
    };

    navigator.serviceWorker.addEventListener("controllerchange", handleControllerChange);

    void navigator.serviceWorker
      .register("/sw.js", { scope: "/" })
      .then((reg) => {
        if (cancelled) return;
        registration = reg;
        if (reg.waiting && navigator.serviceWorker.controller) {
          notifyWaiting(reg.waiting);
        }
        reg.addEventListener("updatefound", handleUpdateFound);
      })
      .catch(() => {
        // Ignore registration errors in restricted browser contexts.
      });

    return () => {
      cancelled = true;
      navigator.serviceWorker.removeEventListener("controllerchange", handleControllerChange);
      registration?.removeEventListener("updatefound", handleUpdateFound);
      trackedWorker?.removeEventListener("statechange", handleStateChange);
    };
  }, []);

  if (!waitingWorker) return null;

  const handleUpdateNow = () => {
    updateAcceptedRef.current = true;
    waitingWorker.postMessage({ type: "SKIP_WAITING" });
  };

  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        position: "fixed",
        right: "1rem",
        bottom: "1rem",
        left: "1rem",
        zIndex: 1000,
        maxWidth: "28rem",
        marginLeft: "auto",
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "0.75rem",
        padding: "0.875rem 1rem",
        borderRadius: "0.75rem",
        backgroundColor: "#24152f",
        color: "#faf6f0",
        boxShadow: "0 12px 32px rgba(0, 0, 0, 0.28)",
      }}
    >
      <span style={{ fontSize: "0.9375rem", lineHeight: 1.4 }}>
        {t("sw.update_available")}
      </span>
      <button
        type="button"
        onClick={handleUpdateNow}
        style={{
          padding: "0.5rem 0.875rem",
          borderRadius: "0.5rem",
          border: "1px solid rgba(250, 246, 240, 0.35)",
          backgroundColor: "#faf6f0",
          color: "#24152f",
          fontWeight: 600,
          fontSize: "0.875rem",
          cursor: "pointer",
        }}
      >
        {t("sw.update_now")}
      </button>
    </div>
  );
}
