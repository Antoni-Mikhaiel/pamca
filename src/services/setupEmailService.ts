/**
 * Setup-email outbox. Setup emails go out when the admin marks an order completed
 * ("Complete order"), not at payment. Every completed order × product with a setup
 * email gets a row in `setup_email_sends` *before* anything is sent, so the email
 * can't be lost:
 *
 *   1. Admin "Complete order" → enqueue (fast DB insert) → try to send now.
 *   2. Each send retries a temporary Brevo failure once on the spot.
 *   3. The cron (/api/cron/setup-emails, also run by the daily cleanup) retries
 *      failed/stuck rows and sweeps recently completed orders for any row that was
 *      never created (e.g. the function died before enqueueing).
 *   4. Brevo's delivery webhook marks rows delivered / bounced.
 *   5. A bounce, or a send still failing after a few tries, emails the shop owner
 *      once; the admin Orders tab shows every row and can resend (to a corrected
 *      address if needed).
 *
 * Sends are claimed with an optimistic lock (status + attempts must still match),
 * so the complete button, the cron and the resend button can never send the same row twice
 * concurrently.
 */
import { supabase } from "../lib/supabase.js";
import {
  SETUP_ALERT_AFTER_ATTEMPTS,
  SETUP_MAX_ATTEMPTS,
  SETUP_STALE_SENDING_MS,
  SETUP_SWEEP_LOOKBACK_MS,
  asBrevoEvents,
  classifyBrevoEvent,
  distinctProductIds,
  normalizeMessageId,
} from "../lib/setupEmail.js";
import { getProductSetupEmails } from "./productService.js";
import { getOrderRecordById } from "./orderService.js";
import { BrevoSendError, buildSetupEmail, ownerEmail, sendBrevoEmail, sendSetupProblemAlert } from "./emailService.js";
import { OrderRecord } from "../models/types.js";

export interface SetupEmailSend {
  id: string;
  order_id: string;
  product_id: number;
  product_name: string;
  recipient: string;
  status: "pending" | "sending" | "failed" | "sent" | "delivered" | "bounced" | "canceled";
  attempts: number;
  last_error: string | null;
  message_id: string | null;
  claimed_at: string | null;
  sent_at: string | null;
  delivered_at: string | null;
  alerted_at: string | null;
  created_at: string;
  updated_at: string;
}

const COLUMNS =
  "id, order_id, product_id, product_name, recipient, status, attempts, last_error, message_id, " +
  "claimed_at, sent_at, delivered_at, alerted_at, created_at, updated_at";

const nowIso = () => new Date().toISOString();

function customerName(order: OrderRecord): string {
  return `${order.customer_first_name ?? ""} ${order.customer_last_name ?? ""}`.trim() || "Customer";
}

async function updateRow(id: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await supabase
    .from("setup_email_sends")
    .update({ ...patch, updated_at: nowIso() })
    .eq("id", id);
  if (error) throw error;
}

async function getRow(id: string): Promise<SetupEmailSend | null> {
  const { data, error } = await supabase.from("setup_email_sends").select(COLUMNS).eq("id", id).maybeSingle();
  if (error) throw error;
  return (data as unknown as SetupEmailSend) ?? null;
}

// ----------------------------------- enqueue -----------------------------------

/**
 * Queues the setup email of every product on the order that has one (or only
 * `onlyProductIds`, e.g. products an edit just added). Idempotent: an existing row
 * for the same order × product is left alone. Returns how many rows were created.
 */
export async function enqueueSetupEmails(orderId: string, onlyProductIds?: number[]): Promise<number> {
  const { data: order, error: orderErr } = await supabase
    .from("orders")
    .select("id, customer_email")
    .eq("id", orderId)
    .maybeSingle();
  if (orderErr) throw orderErr;
  if (!order) return 0;

  let ids = onlyProductIds;
  if (!ids) {
    const { data: items, error: itemsErr } = await supabase.from("order_items").select("product_id").eq("order_id", orderId);
    if (itemsErr) throw itemsErr;
    ids = distinctProductIds((items ?? []) as Array<{ product_id: number | null }>);
  }
  if (ids.length === 0) return 0;

  const setups = await getProductSetupEmails(ids);
  if (setups.length === 0) return 0;

  const email = String((order as { customer_email: string | null }).customer_email ?? "").trim();
  const rows = setups.map((s) => ({
    order_id: orderId,
    product_id: s.id,
    product_name: s.name,
    recipient: email,
    // No address to send to: record it as failed so it shows up in the admin.
    status: email ? "pending" : "failed",
    last_error: email ? null : "The order has no email address.",
  }));
  const { data, error } = await supabase
    .from("setup_email_sends")
    .upsert(rows, { onConflict: "order_id,product_id", ignoreDuplicates: true })
    .select("id");
  if (error) throw error;
  return (data ?? []).length;
}

// ------------------------------------ send ------------------------------------

/**
 * Claims the row for sending. Succeeds only if nobody changed it since `row` was
 * read (same status and attempts), so two workers can't send it twice.
 */
async function claim(row: SetupEmailSend): Promise<SetupEmailSend | null> {
  const { data, error } = await supabase
    .from("setup_email_sends")
    .update({ status: "sending", claimed_at: nowIso(), attempts: row.attempts + 1, updated_at: nowIso() })
    .eq("id", row.id)
    .eq("status", row.status)
    .eq("attempts", row.attempts)
    .select(COLUMNS);
  if (error) throw error;
  const claimed = (data ?? []) as unknown as SetupEmailSend[];
  return claimed[0] ?? null;
}

function isStaleSending(row: SetupEmailSend): boolean {
  return row.status === "sending" && (!row.claimed_at || Date.now() - new Date(row.claimed_at).getTime() > SETUP_STALE_SENDING_MS);
}

/** Emails the shop owner about a setup email that didn't get through — once per row. */
async function alertOwnerOnce(row: SetupEmailSend, problem: string, order?: OrderRecord | null): Promise<void> {
  // Claim the alert first so concurrent workers don't both send it.
  const { data, error } = await supabase
    .from("setup_email_sends")
    .update({ alerted_at: nowIso() })
    .eq("id", row.id)
    .is("alerted_at", null)
    .select("id");
  if (error) throw error;
  if (!data || data.length === 0) return;

  try {
    const record = order ?? (await getOrderRecordById(row.order_id));
    await sendSetupProblemAlert({
      purchaseId: record?.purchase_id ?? null,
      customerName: record ? customerName(record) : "Customer",
      customerEmail: row.recipient || record?.customer_email || "—",
      customerPhone: record?.customer_phone ?? null,
      productName: row.product_name || "product",
      problem,
    });
  } catch (err) {
    // Un-claim so the cron tries the alert again next run.
    await supabase.from("setup_email_sends").update({ alerted_at: null }).eq("id", row.id);
    console.error(`[setup-email] owner alert failed for row ${row.id}:`, err);
  }
}

/**
 * Sends one queued row. `force` (admin resend) sends even if it was already sent,
 * delivered, bounced or canceled; `recipient` overrides the address (and is saved).
 * Returns the row as it ends up.
 */
async function deliver(row: SetupEmailSend, opts: { force?: boolean; recipient?: string } = {}): Promise<SetupEmailSend | null> {
  if (row.status === "sending" && !isStaleSending(row)) return row; // someone else is on it
  if (!opts.force && !["pending", "failed", "sending"].includes(row.status)) return row;

  const claimed = await claim(row);
  if (!claimed) return getRow(row.id); // lost the race — another worker has it

  const order = await getOrderRecordById(claimed.order_id);
  const productOnOrder = !!order?.items.some((i) => Number(i.product_id) === Number(claimed.product_id));
  if (!opts.force) {
    let reason = "";
    if (!order) reason = "The order no longer exists.";
    else if (order.status !== "paid") reason = `Not sent: the order is ${order.status}.`;
    else if (!order.completed_at) reason = "Not sent: the order is no longer marked completed.";
    else if (!productOnOrder) reason = "Not sent: the product was removed from the order.";
    if (reason) {
      await updateRow(claimed.id, { status: "canceled", last_error: reason });
      return getRow(claimed.id);
    }
  }

  const [setup] = await getProductSetupEmails([claimed.product_id]);
  if (!setup) {
    await updateRow(claimed.id, { status: "canceled", last_error: "Not sent: the product's setup email was removed." });
    return getRow(claimed.id);
  }

  const recipient = (opts.recipient ?? claimed.recipient).trim();
  if (!recipient) {
    await updateRow(claimed.id, { status: "failed", last_error: "The order has no email address." });
    const failed = await getRow(claimed.id);
    if (failed) await alertOwnerOnce(failed, "The order has no email address.", order);
    return getRow(claimed.id);
  }

  const email = buildSetupEmail({
    firstName: order?.customer_first_name ?? null,
    productName: setup.name,
    subject: setup.subject,
    body: setup.body,
    purchaseId: order?.purchase_id ?? null,
  });

  try {
    const { messageId } = await sendBrevoEmail(
      {
        to: [{ email: recipient, name: order ? customerName(order) : undefined }],
        subject: email.subject,
        html: email.html,
        text: email.text,
        replyTo: { email: ownerEmail() },
      },
      { retries: 1 },
    );
    await updateRow(claimed.id, {
      status: "sent",
      recipient,
      product_name: setup.name,
      message_id: messageId ? normalizeMessageId(messageId) : null,
      sent_at: nowIso(),
      delivered_at: null,
      last_error: null,
      // A fresh send starts a fresh alert cycle (e.g. resent to a corrected address).
      alerted_at: null,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await updateRow(claimed.id, { status: "failed", recipient, last_error: message.slice(0, 500) });
    console.error(`[setup-email] send failed for row ${claimed.id} (attempt ${claimed.attempts}):`, message);
    const permanent = err instanceof BrevoSendError && !err.retryable;
    if (permanent || claimed.attempts >= SETUP_ALERT_AFTER_ATTEMPTS) {
      const failed = await getRow(claimed.id);
      if (failed) await alertOwnerOnce(failed, `Sending failed: ${message.slice(0, 300)}`, order);
    }
  }
  return getRow(claimed.id);
}

/** Tries to send every unsent setup email of one order (used right after completion / an edit). */
export async function processSetupEmailsForOrder(orderId: string): Promise<void> {
  const { data, error } = await supabase
    .from("setup_email_sends")
    .select(COLUMNS)
    .eq("order_id", orderId)
    .in("status", ["pending", "failed"]);
  if (error) throw error;
  for (const row of (data ?? []) as unknown as SetupEmailSend[]) {
    try {
      await deliver(row);
    } catch (err) {
      console.error(`[setup-email] processing row ${row.id} failed:`, err);
    }
  }
}

/**
 * Admin "Complete order": queues the setup email of every product on the order that
 * has one and sends them now. Rows canceled earlier (e.g. the order was un-completed
 * before they went out) are put back in the queue; `deliver` re-checks them, so one
 * canceled for a real reason (refund, product removed) is simply canceled again.
 * Already-sent rows are left alone, so completing an order twice never resends.
 */
export async function sendSetupEmailsOnCompletion(orderId: string): Promise<void> {
  const { error } = await supabase
    .from("setup_email_sends")
    .update({ status: "pending", last_error: null, updated_at: nowIso() })
    .eq("order_id", orderId)
    .eq("status", "canceled");
  if (error) throw error;
  await enqueueSetupEmails(orderId);
  await processSetupEmailsForOrder(orderId);
}

// ------------------------------------ cron ------------------------------------

/**
 * Safety net: finds paid orders completed in the last 14 days that contain a product
 * with a setup email but have no outbox row (the request died before enqueueing, or
 * the enqueue hit a DB error) and queues them. Only orders completed after the
 * product's setup email was switched on are considered, so filling in a product's
 * text never mails buyers whose orders were already completed.
 */
export async function sweepMissingSetupEmails(): Promise<number> {
  const { data: products, error } = await supabase
    .from("products")
    .select("id, setup_email_enabled_at")
    .neq("setup_email_body", "")
    .not("setup_email_enabled_at", "is", null);
  if (error) throw error;

  const lookback = Date.now() - SETUP_SWEEP_LOOKBACK_MS;
  let created = 0;
  for (const p of (products ?? []) as Array<{ id: number; setup_email_enabled_at: string }>) {
    const since = new Date(Math.max(lookback, new Date(p.setup_email_enabled_at).getTime())).toISOString();
    const { data: items, error: itemsErr } = await supabase
      .from("order_items")
      .select("order_id, orders!inner(status, completed_at)")
      .eq("product_id", p.id)
      .eq("orders.status", "paid")
      .gte("orders.completed_at", since);
    if (itemsErr) throw itemsErr;
    const orderIds = [...new Set(((items ?? []) as Array<{ order_id: string }>).map((i) => i.order_id))];
    if (orderIds.length === 0) continue;

    const { data: existing, error: existingErr } = await supabase
      .from("setup_email_sends")
      .select("order_id")
      .eq("product_id", p.id)
      .in("order_id", orderIds);
    if (existingErr) throw existingErr;
    const have = new Set(((existing ?? []) as Array<{ order_id: string }>).map((r) => r.order_id));
    for (const orderId of orderIds) {
      if (have.has(orderId)) continue;
      try {
        created += await enqueueSetupEmails(orderId, [p.id]);
      } catch (err) {
        console.error(`[setup-email] sweep enqueue failed for order ${orderId}:`, err);
      }
    }
  }
  return created;
}

/**
 * Retries every setup email that is still due — pending, failed (under the attempt
 * cap) or stuck in 'sending' — and sends any owner alert that is still owed.
 */
export async function processDueSetupEmails(limit = 40): Promise<{ tried: number; sent: number; failed: number }> {
  const staleCutoff = new Date(Date.now() - SETUP_STALE_SENDING_MS).toISOString();
  const [due, stuck] = await Promise.all([
    supabase
      .from("setup_email_sends")
      .select(COLUMNS)
      .in("status", ["pending", "failed"])
      .lt("attempts", SETUP_MAX_ATTEMPTS)
      .order("created_at", { ascending: true })
      .limit(limit),
    supabase
      .from("setup_email_sends")
      .select(COLUMNS)
      .eq("status", "sending")
      .lt("claimed_at", staleCutoff)
      .limit(limit),
  ]);
  if (due.error) throw due.error;
  if (stuck.error) throw stuck.error;

  const rows = [...((due.data ?? []) as unknown as SetupEmailSend[]), ...((stuck.data ?? []) as unknown as SetupEmailSend[])];
  const result = { tried: 0, sent: 0, failed: 0 };
  for (const row of rows.slice(0, limit)) {
    try {
      result.tried++;
      const after = await deliver(row);
      if (after?.status === "sent") result.sent++;
      else if (after?.status === "failed") result.failed++;
    } catch (err) {
      result.failed++;
      console.error(`[setup-email] retry of row ${row.id} failed:`, err);
    }
  }

  // Alerts that are owed but didn't go out (e.g. the alert email itself failed).
  const { data: owed, error: owedErr } = await supabase
    .from("setup_email_sends")
    .select(COLUMNS)
    .is("alerted_at", null)
    .or(`status.eq.bounced,and(status.eq.failed,attempts.gte.${SETUP_ALERT_AFTER_ATTEMPTS})`)
    .limit(limit);
  if (owedErr) throw owedErr;
  for (const row of (owed ?? []) as unknown as SetupEmailSend[]) {
    await alertOwnerOnce(row, row.status === "bounced" ? `Bounced: ${row.last_error ?? ""}` : `Sending failed: ${row.last_error ?? ""}`);
  }
  return result;
}

// ----------------------------------- admin -----------------------------------

/** Setup-email rows for the given orders, grouped by order id. */
export async function listSetupEmailsForOrders(orderIds: string[]): Promise<Map<string, SetupEmailSend[]>> {
  const out = new Map<string, SetupEmailSend[]>();
  if (orderIds.length === 0) return out;
  // Chunked so a long order list doesn't build an over-long request URL.
  for (let i = 0; i < orderIds.length; i += 150) {
    const { data, error } = await supabase
      .from("setup_email_sends")
      .select(COLUMNS)
      .in("order_id", orderIds.slice(i, i + 150))
      .order("created_at", { ascending: true });
    if (error) throw error;
    for (const row of (data ?? []) as unknown as SetupEmailSend[]) {
      const list = out.get(row.order_id) ?? [];
      list.push(row);
      out.set(row.order_id, list);
    }
  }
  return out;
}

/**
 * Admin "Resend setup email": sends now, whatever the row's state, optionally to a
 * corrected address. Creates the row first if the order never had one (e.g. the
 * setup text was added to the product after the purchase).
 */
export async function resendSetupEmail(orderId: string, productId: number, recipient?: string): Promise<SetupEmailSend> {
  const find = async () => {
    const { data, error } = await supabase
      .from("setup_email_sends")
      .select(COLUMNS)
      .eq("order_id", orderId)
      .eq("product_id", productId)
      .maybeSingle();
    if (error) throw error;
    return (data as unknown as SetupEmailSend) ?? null;
  };

  let row = await find();
  if (!row) {
    await enqueueSetupEmails(orderId, [productId]);
    row = await find();
  }
  if (!row) throw new Error("This product has no setup email to send.");
  if (row.status === "sending" && !isStaleSending(row)) throw new Error("This setup email is being sent right now.");

  const after = await deliver(row, { force: true, recipient });
  if (!after) throw new Error("Could not send the setup email.");
  if (after.status !== "sent") throw new Error(after.last_error || "Could not send the setup email.");
  return after;
}

// ----------------------------- Brevo delivery webhook -----------------------------

/** Applies Brevo delivery events to the matching setup-email rows. Unknown message ids are ignored. */
export async function applyBrevoEvents(body: unknown): Promise<number> {
  let applied = 0;
  for (const event of asBrevoEvents(body)) {
    const outcome = classifyBrevoEvent(event.event);
    const messageId = normalizeMessageId(event["message-id"] ?? event.messageId ?? event["message_id"]);
    if (!outcome || !messageId) continue;

    const { data, error } = await supabase.from("setup_email_sends").select(COLUMNS).eq("message_id", messageId).maybeSingle();
    if (error) throw error;
    const row = (data as unknown as SetupEmailSend) ?? null;
    if (!row) continue;
    const reason = String(event.reason ?? event.event ?? "").slice(0, 300);

    if (outcome === "delivered" && row.status === "sent") {
      await updateRow(row.id, { status: "delivered", delivered_at: nowIso(), last_error: null });
      applied++;
    } else if (outcome === "bounced" && (row.status === "sent" || row.status === "delivered")) {
      await updateRow(row.id, { status: "bounced", last_error: reason || "Bounced" });
      const bounced = await getRow(row.id);
      if (bounced) await alertOwnerOnce(bounced, `Bounced: ${reason || "the address rejected the email"}`);
      applied++;
    } else if (outcome === "delayed" && row.status === "sent") {
      await updateRow(row.id, { last_error: `Delayed (the mail server is retrying): ${reason}` });
      applied++;
    }
  }
  return applied;
}
