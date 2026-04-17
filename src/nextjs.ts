/**
 * Ready-made Next.js App Router route handler.
 *
 * Usage — create `app/api/report/route.ts` in your project:
 *
 * ```ts
 * export { POST } from "bug-report-widget/nextjs";
 * ```
 *
 * Or with customisation:
 *
 * ```ts
 * import { createNextjsBugReportHandler } from "bug-report-widget/nextjs";
 *
 * export const POST = createNextjsBugReportHandler({
 *   resendApiKey: process.env.RESEND_API_KEY!,
 *   emailTo:      process.env.BUG_REPORT_EMAIL!,
 *   emailFrom:    "Bug Reporter <noreply@example.com>",
 * });
 * ```
 */

import { NextRequest, NextResponse } from "next/server";
import { handleBugReport, type ReportPayload } from "./handler.js";

export interface NextjsBugReportHandlerOptions {
  /** Resend API key. Falls back to `process.env.RESEND_API_KEY`. */
  resendApiKey?: string;
  /** Recipient address. Falls back to `process.env.BUG_REPORT_EMAIL`. */
  emailTo?: string;
  /** Sender address shown in the email. */
  emailFrom?: string;
  /**
   * Optional async function. Return false to reject with 403.
   * e.g. check a database flag.
   */
  isEnabled?: () => Promise<boolean>;
  /**
   * Additional async callback called after the email is sent.
   * Useful for saving the report to a database.
   */
  onReport?: (report: ReportPayload, clientIp: string) => Promise<void>;
}

function getClientIp(req: NextRequest): string {
  return (
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    req.headers.get("x-real-ip") ??
    "unknown"
  );
}

function buildEmailHtml(report: ReportPayload, clientIp: string): string {
  const { screenshot, comment, consoleErrors, url, userAgent, timestamp, reporter } = report;

  const reporterCell =
    reporter && typeof reporter === "object"
      ? `<tr>
           <td style="padding:6px;font-weight:bold;color:#555">Reporter</td>
           <td style="padding:6px">${reporter.name ? `${reporter.name} &lt;${reporter.email}&gt;` : reporter.email ?? "Unknown"}</td>
         </tr>`
      : "";

  const errorsHtml =
    consoleErrors.length > 0
      ? `<pre style="font-size:11px;background:#f5f5f5;padding:12px;border-radius:6px;overflow:auto;max-height:400px">${
          consoleErrors.slice(0, 25).map((e) => e.replace(/</g, "&lt;")).join("\n")
        }</pre>`
      : "<p><em>No console activity captured.</em></p>";

  const screenshotHtml = screenshot
    ? `<h3 style="margin-top:20px;color:#1e3a5f">Screenshot</h3>
       <img src="${screenshot}" alt="Screenshot" style="max-width:100%;border:1px solid #ddd;border-radius:6px;margin-top:12px"/>`
    : "";

  return `
    <h2 style="color:#1e3a5f">Bug Report</h2>
    <table style="border-collapse:collapse;width:100%;font-size:13px">
      ${reporterCell}
      <tr><td style="padding:6px;font-weight:bold;color:#555">URL</td><td style="padding:6px">${url}</td></tr>
      <tr><td style="padding:6px;font-weight:bold;color:#555">Time</td><td style="padding:6px">${timestamp}</td></tr>
      <tr><td style="padding:6px;font-weight:bold;color:#555">Browser</td><td style="padding:6px">${userAgent}</td></tr>
      <tr><td style="padding:6px;font-weight:bold;color:#555">IP</td><td style="padding:6px">${clientIp}</td></tr>
    </table>
    ${comment ? `<h3 style="margin-top:20px;color:#1e3a5f">User Comment</h3><p style="background:#f9f9f9;padding:12px;border-radius:6px">${comment.replace(/</g, "&lt;")}</p>` : ""}
    <h3 style="margin-top:20px;color:#1e3a5f">Console Logs</h3>
    ${errorsHtml}
    ${screenshotHtml}
  `;
}

export function createNextjsBugReportHandler(opts: NextjsBugReportHandlerOptions = {}) {
  return async function POST(req: NextRequest): Promise<NextResponse> {
    // ── Auth header required (any non-empty Bearer token) ──────────────────
    const auth = req.headers.get("authorization");
    if (!auth?.startsWith("Bearer ")) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // ── Size guard before parsing ──────────────────────────────────────────
    const MAX_BODY = 3 * 1024 * 1024;
    const contentLength = parseInt(req.headers.get("content-length") ?? "0", 10);
    if (contentLength > MAX_BODY) {
      return NextResponse.json({ error: "Payload too large" }, { status: 413 });
    }

    let body: unknown;
    try { body = await req.json(); }
    catch { return NextResponse.json({ error: "Invalid JSON" }, { status: 400 }); }

    const clientIp = getClientIp(req);

    const result = await handleBugReport(body, clientIp, {
      isEnabled: opts.isEnabled,
      onReport: async (report, ip) => {
        const apiKey = opts.resendApiKey ?? process.env.RESEND_API_KEY;
        const emailTo = opts.emailTo ?? process.env.BUG_REPORT_EMAIL;

        if (apiKey && emailTo) {
          // Dynamic import so Resend is only needed if you use this handler.
          const { Resend } = await import("resend");
          const resend = new Resend(apiKey);
          const from = opts.emailFrom ?? process.env.EMAIL_FROM ?? "Bug Reporter <noreply@example.com>";

          await resend.emails.send({
            from,
            to: emailTo,
            subject: `[Bug Report] ${report.url} — ${new Date(report.timestamp).toLocaleString()}`,
            html: buildEmailHtml(report, ip),
          });
        } else {
          // Fallback: just log the report
          console.log("[BugReport] No email configured. Report:", {
            url: report.url, comment: report.comment, errorsCount: report.consoleErrors.length,
          });
        }

        await opts.onReport?.(report, ip);
      },
    });

    return NextResponse.json(result.body, { status: result.status });
  };
}

// Default export — zero-config, reads env vars automatically.
export const POST = createNextjsBugReportHandler();
