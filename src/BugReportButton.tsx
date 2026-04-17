"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { Camera, X, Send, AlertCircle, CheckCircle, Loader2 } from "lucide-react";

// ── Console capture ────────────────────────────────────────────────────────────
// Module-level so entries captured before mount are kept.
const MAX_CAPTURED = 50;
const capturedLogs: string[] = [];

// ── Constants ──────────────────────────────────────────────────────────────────
const RATE_LIMIT_MS   = 60_000;           // 1 report per minute per browser
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;  // 2 MB after encoding
const LS_KEY          = "bug_report_last_ts";

// ── Image compressor ──────────────────────────────────────────────────────────
async function compressToUnder2MB(dataUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      let quality = 0.85;
      let scale   = 1.0;
      const canvas = document.createElement("canvas");
      const attempt = () => {
        canvas.width  = Math.floor(img.naturalWidth  * scale);
        canvas.height = Math.floor(img.naturalHeight * scale);
        const ctx = canvas.getContext("2d");
        if (!ctx) return reject(new Error("Canvas 2D context unavailable"));
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const result      = canvas.toDataURL("image/jpeg", quality);
        const approxBytes = Math.ceil((result.length - result.indexOf(",") - 1) * 0.75);
        if (approxBytes <= MAX_IMAGE_BYTES || (quality <= 0.25 && scale <= 0.25)) {
          resolve(result);
        } else if (quality > 0.25) {
          quality = Math.max(0.25, quality - 0.15);
          attempt();
        } else {
          scale = Math.max(0.25, scale - 0.15);
          attempt();
        }
      };
      attempt();
    };
    img.onerror = (e) => reject(e);
    img.src = dataUrl;
  });
}

// ── Types ──────────────────────────────────────────────────────────────────────
type Stage = "idle" | "capturing" | "ready" | "submitting" | "success" | "error";

export interface BugReportButtonProps {
  /**
   * POST endpoint that receives the report payload.
   * Defaults to `/api/report`.
   */
  endpoint?: string;
  /**
   * Optional Bearer token sent in the Authorization header.
   * Pass your session user ID or JWT here.
   */
  authToken?: string;
  /**
   * When false the button is hidden entirely.
   * Useful for toggling via a settings flag.
   */
  enabled?: boolean;
  /**
   * Reporter identity included in the email.
   */
  reporter?: { name: string | null; email: string };
  /**
   * Override the localStorage key used for client-side rate limiting.
   * Useful if you mount multiple instances in different apps.
   * Default: `"bug_report_last_ts"`
   */
  storageKey?: string;
}

// ── Component ──────────────────────────────────────────────────────────────────
export function BugReportButton({
  endpoint    = "/api/report",
  authToken,
  enabled     = true,
  reporter,
  storageKey  = LS_KEY,
}: BugReportButtonProps) {
  const [open,          setOpen]          = useState(false);
  const [stage,         setStage]         = useState<Stage>("idle");
  const [screenshot,    setScreenshot]    = useState<string | null>(null);
  const [comment,       setComment]       = useState("");
  const [noSensitive,   setNoSensitive]   = useState(false);
  const [legitimate,    setLegitimate]    = useState(false);
  const [errorMsg,      setErrorMsg]      = useState<string | null>(null);
  const [rateLimitSecs, setRateLimitSecs] = useState(0);
  const lastSubmitRef = useRef<number>(0);

  // ── Install console overrides (client-only, after hydration) ───────────────
  useEffect(() => {
    const _origError = console.error.bind(console);
    const _origWarn  = console.warn.bind(console);
    const _origLog   = console.log.bind(console);

    const tap = (level: string, orig: (...a: unknown[]) => void) =>
      (...args: unknown[]) => {
        capturedLogs.unshift(
          `[${level}] ${new Date().toISOString()} ${args
            .map((a) => (typeof a === "object" ? JSON.stringify(a) : String(a)))
            .join(" ")}`
        );
        if (capturedLogs.length > MAX_CAPTURED) capturedLogs.length = MAX_CAPTURED;
        orig(...args);
      };

    console.error = tap("ERROR", _origError);
    console.warn  = tap("WARN ", _origWarn);
    console.log   = tap("LOG  ", _origLog);

    const onError = (e: ErrorEvent) => {
      capturedLogs.unshift(`[UNCAUGHT] ${new Date().toISOString()} ${e.message} @ ${e.filename}:${e.lineno}`);
      if (capturedLogs.length > MAX_CAPTURED) capturedLogs.length = MAX_CAPTURED;
    };
    const onUnhandled = (e: PromiseRejectionEvent) => {
      capturedLogs.unshift(`[PROMISE] ${new Date().toISOString()} ${String(e.reason)}`);
      if (capturedLogs.length > MAX_CAPTURED) capturedLogs.length = MAX_CAPTURED;
    };

    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onUnhandled);

    return () => {
      console.error = _origError;
      console.warn  = _origWarn;
      console.log   = _origLog;
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onUnhandled);
    };
  }, []);

  useEffect(() => {
    const stored = localStorage.getItem(storageKey);
    if (stored) lastSubmitRef.current = parseInt(stored, 10);
  }, [storageKey]);

  // ── Rate-limit check ────────────────────────────────────────────────────────
  const isRateLimited = useCallback((): boolean => {
    const remaining = RATE_LIMIT_MS - (Date.now() - lastSubmitRef.current);
    if (remaining > 0) {
      const secs = Math.ceil(remaining / 1000);
      setRateLimitSecs(secs);
      setErrorMsg(`You can submit one report per minute. Please wait ${secs}s.`);
      return true;
    }
    setRateLimitSecs(0);
    return false;
  }, []);

  // ── Capture screenshot ──────────────────────────────────────────────────────
  const capture = useCallback(async () => {
    if (isRateLimited()) { setOpen(true); return; }
    setStage("capturing");
    setOpen(true);
    setErrorMsg(null);

    try {
      const { toJpeg } = await import("html-to-image");
      const dataUrl = await toJpeg(document.body, {
        quality:   0.85,
        cacheBust: true,
        skipFonts: true,
        filter: (node) => {
          if (node instanceof HTMLElement) {
            if (node.getAttribute("role") === "dialog") return false;
            if (node.getAttribute("aria-labelledby") === "bug-report-title") return false;
          }
          if (node instanceof HTMLImageElement) {
            try {
              const src = node.src || "";
              if (src && new URL(src).origin !== window.location.origin) return false;
            } catch { return false; }
          }
          return true;
        },
      });
      setScreenshot(await compressToUnder2MB(dataUrl));
      setStage("ready");
    } catch (err) {
      console.warn("[BugReport] Screenshot capture failed:", err);
      setErrorMsg("Screenshot unavailable (cross-origin content). You can still submit with console logs.");
      setStage("ready");
    }
  }, [isRateLimited]);

  // ── Submit ──────────────────────────────────────────────────────────────────
  const submit = useCallback(async () => {
    if (!noSensitive || !legitimate) {
      setErrorMsg("Please tick both consent boxes before submitting.");
      return;
    }
    if (isRateLimited()) return;

    setStage("submitting");
    setErrorMsg(null);

    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (authToken) headers["Authorization"] = `Bearer ${authToken}`;

      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          screenshot,
          comment:       comment.trim().slice(0, 1000),
          consoleErrors: [...capturedLogs],
          url:           window.location.href,
          userAgent:     navigator.userAgent,
          timestamp:     new Date().toISOString(),
          reporter:      reporter ?? null,
        }),
      });

      if (res.status === 429) throw new Error("Server rate limit reached. Try again in a minute.");
      if (!res.ok) throw new Error(`Server error ${res.status}: ${await res.text()}`);

      lastSubmitRef.current = Date.now();
      localStorage.setItem(storageKey, String(lastSubmitRef.current));
      setStage("success");
      setTimeout(() => { setOpen(false); reset(); }, 2500);
    } catch (err) {
      setErrorMsg(`Submission failed: ${err instanceof Error ? err.message : String(err)}`);
      setStage("error");
    }
  }, [screenshot, comment, noSensitive, legitimate, authToken, endpoint, isRateLimited, reporter, storageKey]);

  const reset = () => {
    setStage("idle");
    setScreenshot(null);
    setComment("");
    setNoSensitive(false);
    setLegitimate(false);
    setErrorMsg(null);
    setRateLimitSecs(0);
  };

  const close = () => { setOpen(false); reset(); };

  if (!enabled) return null;

  const canSubmit = stage === "ready" && noSensitive && legitimate && rateLimitSecs === 0;

  return (
    <>
      {/* Floating trigger */}
      <button
        onClick={capture}
        title="Report a bug"
        aria-label="Report a bug"
        className="fixed bottom-11 right-6 z-50 flex h-12 w-12 items-center justify-center rounded-full bg-gray-800 text-white shadow-lg ring-1 ring-gray-700 opacity-40 transition-all hover:scale-105 hover:bg-gray-700 hover:opacity-100 active:scale-95 focus:outline-none focus:ring-2 focus:ring-blue-500"
      >
        <Camera className="h-5 w-5" />
      </button>

      {/* Modal */}
      {open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="bug-report-title"
          className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <div className="relative w-full max-w-lg rounded-2xl bg-white shadow-2xl dark:bg-gray-900">

            {/* Header */}
            <div className="flex items-center justify-between border-b border-gray-200 px-5 py-4 dark:border-gray-700">
              <div className="flex items-center gap-2">
                <Camera className="h-5 w-5 text-gray-500 dark:text-gray-400" />
                <h2 id="bug-report-title" className="text-base font-semibold text-gray-900 dark:text-gray-100">
                  Report an Issue
                </h2>
              </div>
              <button onClick={close} aria-label="Close"
                className="rounded-lg p-1.5 text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-800">
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Body */}
            <div className="space-y-4 px-5 py-5">
              {stage === "capturing" && (
                <div className="flex flex-col items-center gap-3 py-8 text-gray-500">
                  <Loader2 className="h-9 w-9 animate-spin text-blue-500" />
                  <p className="text-sm">Capturing full-page screenshot…</p>
                </div>
              )}

              {stage === "success" && (
                <div className="flex flex-col items-center gap-3 py-8 text-green-600 dark:text-green-400">
                  <CheckCircle className="h-12 w-12" />
                  <p className="text-sm font-semibold">Report submitted — thank you!</p>
                </div>
              )}

              {(stage === "ready" || stage === "submitting" || stage === "error") && (
                <>
                  {screenshot && (
                    <div className="overflow-hidden rounded-xl border border-gray-200 dark:border-gray-700">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={screenshot} alt="Page screenshot"
                        className="max-h-44 w-full object-cover object-top" />
                    </div>
                  )}

                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-gray-700 dark:text-gray-300">
                      Describe the issue{" "}
                      <span className="font-normal text-gray-400">(optional)</span>
                    </label>
                    <textarea
                      value={comment} onChange={(e) => setComment(e.target.value)}
                      rows={3} maxLength={1000}
                      placeholder="What were you doing when this happened?"
                      className="w-full resize-none rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 placeholder-gray-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
                    />
                    <p className="mt-1 text-right text-xs text-gray-400">{comment.length}/1000</p>
                  </div>

                  <p className={`rounded-md px-3 py-2 text-xs ${
                    capturedLogs.length > 0
                      ? "bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400"
                      : "bg-gray-50 text-gray-500 dark:bg-gray-800 dark:text-gray-400"
                  }`}>
                    {capturedLogs.length > 0
                      ? `${capturedLogs.length} console log entries captured and will be included.`
                      : "No console activity captured yet."}
                  </p>

                  <div className="space-y-2.5 rounded-xl bg-gray-50 p-4 dark:bg-gray-800">
                    {[
                      { checked: noSensitive, onChange: setNoSensitive,
                        text: <>I confirm this screenshot does <strong className="font-semibold">not</strong> contain passwords, payment details, or other sensitive personal data.</> },
                      { checked: legitimate, onChange: setLegitimate,
                        text: <>I confirm this is a <strong className="font-semibold">legitimate bug report</strong> and not a test or duplicate submission.</> },
                    ].map(({ checked, onChange, text }, i) => (
                      <label key={i} className="flex cursor-pointer items-start gap-3">
                        <input type="checkbox" checked={checked}
                          onChange={(e) => onChange(e.target.checked)}
                          className="mt-0.5 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500" />
                        <span className="text-xs leading-relaxed text-gray-700 dark:text-gray-300">{text}</span>
                      </label>
                    ))}
                  </div>
                </>
              )}

              {errorMsg && (
                <div className="flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2.5 text-sm text-red-700 dark:bg-red-900/30 dark:text-red-400">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{errorMsg}</span>
                </div>
              )}
            </div>

            {/* Footer */}
            {(stage === "ready" || stage === "submitting" || stage === "error") && (
              <div className="flex justify-end gap-2 border-t border-gray-200 px-5 py-3 dark:border-gray-700">
                <button onClick={close} disabled={stage === "submitting"}
                  className="rounded-lg px-4 py-2 text-sm text-gray-600 hover:bg-gray-100 disabled:opacity-50 dark:text-gray-400 dark:hover:bg-gray-800">
                  Cancel
                </button>
                <button onClick={submit} disabled={!canSubmit || stage === "submitting"}
                  className="flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50">
                  {stage === "submitting"
                    ? <><Loader2 className="h-4 w-4 animate-spin" /> Sending…</>
                    : <><Send className="h-4 w-4" /> Send Report</>}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
