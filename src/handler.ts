/**
 * Framework-agnostic core logic for receiving a bug report.
 *
 * Use `createBugReportHandler` to build your own route handler,
 * or import the pre-built Next.js handler from `bug-report-widget/nextjs`.
 */

export interface ReportPayload {
  screenshot?: string;           // base64 data URL, jpeg
  comment: string;               // max 1000 chars
  consoleErrors: string[];       // captured log lines
  url: string;
  userAgent: string;
  timestamp: string;             // ISO 8601
  reporter?: { name?: string | null; email?: string } | null;
}

export interface BugReportHandlerOptions {
  /**
   * Called with the validated payload.
   * Put your email / Slack / webhook logic here.
   */
  onReport: (payload: ReportPayload, clientIp: string) => Promise<void>;

  /**
   * Optional async function. Return false to reject the report with 403.
   * Use this to check a "bug reports enabled" flag in your database.
   */
  isEnabled?: () => Promise<boolean>;

  /**
   * Server-side rate limit per IP in milliseconds. Default: 60 000 (1 min).
   */
  rateLimitMs?: number;

  /**
   * Maximum request body size in bytes. Default: 3 145 728 (3 MB).
   */
  maxBodyBytes?: number;
}

// In-memory rate-limit map (resets on server restart).
// For multi-instance deployments replace this with Redis.
const ipLastRequest = new Map<string, number>();

/**
 * Core handler — independent of any framework.
 *
 * @param payload  Already-parsed request body
 * @param clientIp The originating IP address
 * @param opts     Handler options
 * @returns { status: number; body: Record<string, unknown> }
 */
export async function handleBugReport(
  payload: unknown,
  clientIp: string,
  opts: BugReportHandlerOptions
): Promise<{ status: number; body: Record<string, unknown> }> {
  const rateLimitMs  = opts.rateLimitMs  ?? 60_000;
  const maxBodyBytes = opts.maxBodyBytes ?? 3 * 1024 * 1024;

  // ── Enabled check ──────────────────────────────────────────────────────────
  if (opts.isEnabled) {
    const enabled = await opts.isEnabled();
    if (!enabled) return { status: 403, body: { error: "Bug reporting is disabled" } };
  }

  // ── IP rate limit ──────────────────────────────────────────────────────────
  const now  = Date.now();
  const last = ipLastRequest.get(clientIp) ?? 0;
  if (now - last < rateLimitMs) {
    const retryAfter = Math.ceil((rateLimitMs - (now - last)) / 1000);
    return { status: 429, body: { error: `Rate limit exceeded. Retry after ${retryAfter}s.`, retryAfter } };
  }

  // ── Validate payload ───────────────────────────────────────────────────────
  if (!payload || typeof payload !== "object") {
    return { status: 400, body: { error: "Invalid JSON" } };
  }

  const p = payload as Record<string, unknown>;

  if (typeof p.comment !== "string" || p.comment.length > 1000)
    return { status: 400, body: { error: "Invalid comment field" } };

  if (typeof p.url !== "string" || typeof p.timestamp !== "string")
    return { status: 400, body: { error: "Missing required fields: url, timestamp" } };

  if (p.screenshot !== undefined && typeof p.screenshot !== "string")
    return { status: 400, body: { error: "Invalid screenshot field" } };

  const screenshotStr = typeof p.screenshot === "string" ? p.screenshot : undefined;
  if (screenshotStr && !screenshotStr.startsWith("data:image/"))
    return { status: 400, body: { error: "Invalid screenshot format" } };

  // Rough size guard (base64 length → bytes)
  if (screenshotStr) {
    const approxBytes = Math.ceil((screenshotStr.length - screenshotStr.indexOf(",") - 1) * 0.75);
    if (approxBytes > maxBodyBytes)
      return { status: 413, body: { error: "Payload too large" } };
  }

  // ── Record rate limit before delegating to onReport ───────────────────────
  ipLastRequest.set(clientIp, now);

  const report: ReportPayload = {
    screenshot:    screenshotStr,
    comment:       (p.comment as string).trim(),
    consoleErrors: Array.isArray(p.consoleErrors) ? (p.consoleErrors as string[]).slice(0, 50) : [],
    url:           p.url as string,
    userAgent:     typeof p.userAgent === "string" ? p.userAgent : "unknown",
    timestamp:     p.timestamp as string,
    reporter:      (p.reporter as ReportPayload["reporter"]) ?? null,
  };

  try {
    await opts.onReport(report, clientIp);
  } catch (err) {
    // Don't expose internal errors; just log them.
    console.error("[BugReport] onReport threw:", err);
  }

  return { status: 200, body: { ok: true } };
}
