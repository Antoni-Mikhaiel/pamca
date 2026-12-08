import { timingSafeEqual } from "node:crypto";
import { ApiRequest, ApiResponse } from "../lib/http.js";
import { requireCron } from "../lib/cronAuth.js";
import { requireAdmin, readJsonBody } from "../lib/adminAuth.js";
import {
  applyBrevoEvents,
  processDueSetupEmails,
  resendSetupEmail,
  sweepMissingSetupEmails,
  listSetupEmailsForOrders,
} from "../services/setupEmailService.js";
import { getOrderRecordById } from "../services/orderService.js";

/** Runs the outbox maintenance: queue anything missed, then retry everything due. */
export async function runSetupEmailMaintenance(): Promise<{ swept: number | { error: true }; retried: unknown }> {
  let swept: number | { error: true };
  try {
    swept = await sweepMissingSetupEmails();
  } catch (err) {
    console.error("[setup-email] sweep failed:", err);
    swept = { error: true };
  }
  let retried: unknown;
  try {
    retried = await processDueSetupEmails();
  } catch (err) {
    console.error("[setup-email] retry run failed:", err);
    retried = { error: true };
  }
  return { swept, retried };
}

/**
 * GET /api/cron/setup-emails — retries failed/stuck setup emails and queues any the
 * webhook missed. Run daily by the Vercel cron (via /api/cron/cleanup) and safe to
 * call more often from any scheduler that sends `Authorization: Bearer CRON_SECRET`.
 */
export async function handleSetupEmailCron(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!requireCron(req, res)) return;
  const result = await runSetupEmailMaintenance();
  console.log("[setup-email cron]", JSON.stringify(result));
  res.status(200).json({ success: true, data: result });
}

function tokenMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * POST /api/webhooks/brevo?token=BREVO_WEBHOOK_SECRET — Brevo's transactional
 * webhook (delivered / bounced / blocked / deferred …). Marks setup emails
 * delivered or bounced; events for other emails are ignored. Fails closed when the
 * secret isn't configured.
 */
export async function handleBrevoWebhook(req: ApiRequest, res: ApiResponse): Promise<void> {
  const secret = process.env.BREVO_WEBHOOK_SECRET ?? "";
  if (!secret) {
    res.status(503).json({ success: false, message: "BREVO_WEBHOOK_SECRET is not configured" });
    return;
  }
  const raw = req.query?.token;
  const token = String((Array.isArray(raw) ? raw[0] : raw) ?? "");
  if (!tokenMatches(token, secret)) {
    res.status(401).json({ success: false, message: "Unauthorized" });
    return;
  }
  const body = typeof req.body === "string" ? safeJson(req.body) : req.body;
  const applied = await applyBrevoEvents(body);
  res.status(200).json({ success: true, data: { applied } });
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * POST /api/admin/orders/setup-email/resend — body `{ orderId, productId, email? }`.
 * Sends the product's setup email for that order right now (optionally to a
 * corrected address) and returns the refreshed order.
 */
export async function handleAdminResendSetupEmail(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!(await requireAdmin(req, res))) return;
  const body = readJsonBody<{ orderId?: unknown; productId?: unknown; email?: unknown }>(req);
  const orderId = String(body.orderId ?? "");
  const productId = Number(body.productId);
  const email = body.email == null ? undefined : String(body.email).trim();
  if (!orderId || !Number.isInteger(productId) || productId <= 0) {
    res.status(400).json({ success: false, message: "Missing order or product." });
    return;
  }
  if (email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ success: false, message: "That email address doesn't look right." });
    return;
  }
  const order = await getOrderRecordById(orderId);
  if (!order) {
    res.status(404).json({ success: false, message: "Order not found." });
    return;
  }
  try {
    await resendSetupEmail(orderId, productId, email);
  } catch (err) {
    res.status(502).json({ success: false, message: err instanceof Error ? err.message : "Could not send." });
    return;
  }
  const rows = await listSetupEmailsForOrders([orderId]);
  const updated = await getOrderRecordById(orderId);
  res.status(200).json({ success: true, data: { order: updated ? { ...updated, setup_emails: rows.get(orderId) ?? [] } : null } });
}
