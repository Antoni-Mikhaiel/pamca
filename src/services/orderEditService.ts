import { supabase } from "../lib/supabase.js";
import { UserError } from "../lib/errors.js";
import { resolveProductLine, SelectedOption } from "./cartService.js";
import {
  FullOrder,
  FullOrderItem,
  OrderPaymentEntry,
  adjustProductStock,
  claimOrderMoneyLock,
  releaseOrderMoneyLock,
  getFullOrder,
  getOrderRecordById,
  isOrderEditable,
  isOrderRefundable,
  recordPaymentAndTotal,
  recordRefund,
  replaceOrderItems,
  updateOrderTotal,
} from "./orderService.js";
import {
  createPaymentLink,
  refundPayment,
  getSquareCurrency,
  isSquareConfigured,
  SquareLineItem,
} from "./squareService.js";
import { sendRefundAdminEmail, sendOrderEditedEmails } from "./emailService.js";
import { enqueueSetupEmails, processSetupEmailsForOrder } from "./setupEmailService.js";
import { newlyAddedProductIds } from "../lib/setupEmail.js";
import { calculateTaxCents } from "./taxService.js";

const SITE_URL = (process.env.SITE_URL ?? "").replace(/\/$/, "");

// The client describes an edit as: reduced quantities on existing lines (0 = remove)
// plus newly added products. Existing lines can only be decreased — to add more of
// something, send it under `additions` (priced at the current catalog price). This
// keeps every order line single-priced: already-paid units stay at the paid price,
// new units bill at today's price.
export interface OrderEditRequest {
  existing?: Array<{ orderItemId: string; quantity: number }>;
  additions?: Array<{ slug: string; options?: SelectedOption[]; quantity: number }>;
}

type NewItem = Omit<FullOrderItem, "id">;

export interface EditDiffLine {
  kind: "add" | "remove";
  label: string;
  quantity: number;
  amountCents: number;
}

export interface EditPlan {
  newItems: NewItem[];
  newSubtotalCents: number;
  newTaxCents: number;
  newTotalCents: number;
  chargeCents: number;
  refundCents: number;
  /** charge − refund. >0 the customer owes more; <0 they're owed a refund; 0 even. */
  deltaCents: number;
  diff: EditDiffLine[];
}

function keyOf(productId: number | null, variationLabel: string | null): string {
  return `${productId ?? "x"}|${variationLabel ?? ""}`;
}

/**
 * Builds the resulting item set, the money breakdown, and a human-readable diff for
 * an edit. Throws on invalid input (unknown line, increasing an existing line,
 * insufficient stock for an addition). Prices are recomputed server-side.
 */
export async function buildEditPlan(order: FullOrder, edit: OrderEditRequest): Promise<EditPlan> {
  const existingOverrides = new Map<string, number>();
  for (const e of edit.existing ?? []) {
    const q = Math.max(0, Math.floor(Number(e.quantity)));
    existingOverrides.set(String(e.orderItemId), q);
  }

  const newItems: NewItem[] = [];
  const diff: EditDiffLine[] = [];
  let refundCents = 0;

  for (const item of order.items) {
    const overridden = existingOverrides.has(item.id);
    const newQty = overridden ? (existingOverrides.get(item.id) as number) : item.quantity;
    if (newQty > item.quantity) {
      throw new UserError("To add more of an item, add it as a new line instead of increasing the existing one.");
    }
    if (newQty < item.quantity) {
      const removedQty = item.quantity - newQty;
      refundCents += removedQty * item.unit_price_cents;
      diff.push({
        kind: "remove",
        label: item.product_name + (item.variation_label ? ` (${item.variation_label})` : ""),
        quantity: removedQty,
        amountCents: removedQty * item.unit_price_cents,
      });
    }
    if (newQty > 0) {
      newItems.push({
        product_id: item.product_id,
        variation_id: item.variation_id,
        product_name: item.product_name,
        variation_label: item.variation_label,
        unit_price_cents: item.unit_price_cents,
        quantity: newQty,
        line_total_cents: item.unit_price_cents * newQty,
      });
    }
  }

  let chargeCents = 0;
  // Sum additions per resolved product+variant so several add entries for the same
  // item can't each slip under the stock limit and collectively oversell.
  const addedByLine = new Map<string, number>();
  for (const add of edit.additions ?? []) {
    const qty = Math.max(0, Math.floor(Number(add.quantity)));
    if (qty <= 0) continue;
    const resolved = await resolveProductLine(add.slug, Array.isArray(add.options) ? add.options : []);
    if (!resolved.ok) {
      throw new UserError(resolved.reason === "sold_out" ? "An item you added is sold out." : "An item you added no longer exists.");
    }
    const line = resolved.line;
    const lineKey = keyOf(line.productId, line.variationLabel);
    const cumulativeQty = (addedByLine.get(lineKey) ?? 0) + qty;
    if (cumulativeQty > line.stock) {
      throw new UserError(`Only ${line.stock} of ${line.productName} ${line.variationLabel ? `(${line.variationLabel}) ` : ""}in stock.`);
    }
    addedByLine.set(lineKey, cumulativeQty);
    const unitCents = Math.round(line.unitPrice * 100);
    chargeCents += unitCents * qty;
    diff.push({
      kind: "add",
      label: line.productName + (line.variationLabel ? ` (${line.variationLabel})` : ""),
      quantity: qty,
      amountCents: unitCents * qty,
    });
    newItems.push({
      product_id: line.productId,
      variation_id: null,
      product_name: line.productName,
      variation_label: line.variationLabel,
      unit_price_cents: unitCents,
      quantity: qty,
      line_total_cents: unitCents * qty,
    });
  }

  if (newItems.length === 0) {
    throw new UserError("An order can't be emptied — cancel it with a full refund instead.");
  }

  const newSubtotalCents = newItems.reduce((s, i) => s + i.line_total_cents, 0);
  // Shipping is fixed at checkout and unchanged by an edit (you don't re-ship), but it
  // stays in the taxable base and the total so the delta isn't thrown off by it.
  const newTaxCents = calculateTaxCents(newSubtotalCents + order.shipping_cents, order.hst_percent);
  const newTotalCents = newSubtotalCents + order.shipping_cents + newTaxCents;
  // The money the customer pays/receives is the change in the tax-inclusive total,
  // not just the subtotal difference — otherwise the tax on added/removed units would
  // never be charged or refunded. (chargeCents/refundCents remain the pre-tax line
  // amounts, used only for the itemized diff shown to the shopper.)
  const deltaCents = newTotalCents - order.total_cents;
  return { newItems, newSubtotalCents, newTaxCents, newTotalCents, chargeCents, refundCents, deltaCents, diff };
}

/** Stock changes needed to move from `oldItems` to `newItems` (positive = sell more). */
function stockDeltas(
  oldItems: Array<{ product_id: number | null; variation_label: string | null; quantity: number }>,
  newItems: Array<{ product_id: number | null; variation_label: string | null; quantity: number }>,
): Array<{ productId: number; variationLabel: string | null; soldDelta: number }> {
  const map = new Map<string, { productId: number; variationLabel: string | null; delta: number }>();
  const add = (pid: number | null, vl: string | null, q: number, sign: number) => {
    if (pid == null) return;
    const k = keyOf(pid, vl);
    const cur = map.get(k) ?? { productId: pid, variationLabel: vl, delta: 0 };
    cur.delta += sign * q;
    map.set(k, cur);
  };
  oldItems.forEach((i) => add(i.product_id, i.variation_label, i.quantity, -1));
  newItems.forEach((i) => add(i.product_id, i.variation_label, i.quantity, +1));
  return Array.from(map.values())
    .filter((v) => v.delta !== 0)
    .map((v) => ({ productId: v.productId, variationLabel: v.variationLabel, soldDelta: v.delta }));
}

async function applyItemsAndStock(order: FullOrder, newItems: NewItem[]): Promise<void> {
  for (const d of stockDeltas(order.items, newItems)) {
    await adjustProductStock(d.productId, d.variationLabel, d.soldDelta);
  }
  await replaceOrderItems(order.id, newItems);
}

/**
 * Runs a money-moving action while holding the order's lock, against a freshly
 * re-read copy of the order (the caller's copy may predate a concurrent refund).
 * A second concurrent request is refused instead of moving money twice.
 */
async function withMoneyLock<T>(orderId: string, action: (fresh: FullOrder) => Promise<T>): Promise<T> {
  if (!(await claimOrderMoneyLock(orderId))) {
    throw new UserError("This order is already being updated. Please wait a moment and refresh the page.");
  }
  try {
    const fresh = await getFullOrder(orderId);
    if (!fresh) throw new UserError("Order not found.");
    return await action(fresh);
  } finally {
    await releaseOrderMoneyLock(orderId);
  }
}

/**
 * Refunds `targetCents` across an order's payments, mutating the ledger entries.
 * If a later payment's refund fails after earlier ones succeeded, the partial
 * progress is saved before rethrowing, so a retry won't refund those again.
 */
async function refundAcrossPayments(
  orderId: string,
  payments: OrderPaymentEntry[],
  targetCents: number,
): Promise<{ payments: OrderPaymentEntry[]; refundedCents: number }> {
  const ledger = payments.map((p) => ({ ...p }));
  let remaining = Math.round(targetCents);
  for (const p of ledger) {
    if (remaining <= 0) break;
    const available = p.amount_cents - p.refunded_cents;
    const take = Math.min(remaining, available);
    if (take <= 0) continue;
    try {
      await refundPayment({ paymentId: p.square_payment_id, amountCents: take, reason: "PAMCA order adjustment" });
    } catch (error) {
      if (remaining < Math.round(targetCents)) {
        try {
          await recordRefund(orderId, ledger, false);
        } catch (recordError) {
          console.error(`[refund] could not save partial refund progress for order ${orderId}:`, recordError);
        }
      }
      throw error;
    }
    p.refunded_cents += take;
    remaining -= take;
  }
  return { payments: ledger, refundedCents: Math.round(targetCents) - remaining };
}

export interface CommitResult {
  /** Set when the edit needs an extra payment — the client should redirect here. */
  redirectUrl?: string;
  applied?: boolean;
  refundedCents?: number;
  chargeCents?: number;
}

/**
 * Commits an edit. When the customer owes more, the change is staged and a Square
 * payment link for the difference is returned (the edit applies on the webhook).
 * When they're owed money it's refunded and applied immediately; an even swap is
 * applied immediately with no money movement.
 */
export function commitEdit(order: FullOrder, edit: OrderEditRequest): Promise<CommitResult> {
  return withMoneyLock(order.id, (fresh) => commitEditLocked(fresh, edit));
}

async function commitEditLocked(order: FullOrder, edit: OrderEditRequest): Promise<CommitResult> {
  if (!isOrderEditable(order)) throw new UserError("This order can no longer be edited.");
  const plan = await buildEditPlan(order, edit);

  if (plan.deltaCents > 0) {
    if (!isSquareConfigured()) throw new UserError("Online payment is not available right now.");

    // Replace any prior pending edit so only one top-up can be outstanding.
    await supabase.from("order_edits").delete().eq("order_id", order.id).eq("status", "pending");

    const { data: editRow, error } = await supabase
      .from("order_edits")
      .insert({ order_id: order.id, status: "pending", delta_cents: plan.deltaCents, new_items: plan.newItems })
      .select("id")
      .single();
    if (error) throw error;
    const editId = (editRow as { id: string }).id;

    const lineItems: SquareLineItem[] = [
      { name: `Order #${order.purchase_id ?? ""} changes`, quantity: 1, amountCents: plan.deltaCents },
    ];
    const redirect = SITE_URL ? `${SITE_URL}/?order=edit-success&pid=${order.purchase_id ?? ""}` : undefined;
    // Construct the full address line for Square from separate fields
    const addressLine = order.customer.streetNumber && order.customer.streetName
      ? `${order.customer.streetNumber} ${order.customer.streetName}, ${order.customer.city} ${order.customer.province} ${order.customer.postalCode}`
      : undefined;
    const link = await createPaymentLink({
      lineItems,
      redirectUrl: redirect,
      referenceId: editId,
      note: "PAMCA order change",
      buyer: {
        email: order.customer.email,
        phone: order.customer.phone,
        firstName: order.customer.firstName,
        lastName: order.customer.lastName,
        addressLine1: addressLine,
      },
    });

    const { error: updErr } = await supabase
      .from("order_edits")
      .update({ square_order_id: link.orderId, checkout_url: link.url })
      .eq("id", editId);
    if (updErr) throw updErr;

    return { redirectUrl: link.url, chargeCents: plan.deltaCents };
  }

  // delta <= 0: apply now. Refund the difference (if any) first so we never leave
  // the order changed but the money un-returned.
  let refundedCents = 0;
  if (plan.deltaCents < 0) {
    const target = -plan.deltaCents;
    const { payments, refundedCents: done } = await refundAcrossPayments(order.id, order.payments, target);
    refundedCents = done;
    await recordRefund(order.id, payments, false);
  }

  await applyItemsAndStock(order, plan.newItems);
  await updateOrderTotal(order.id, plan.newTotalCents, plan.newSubtotalCents, plan.newTaxCents);

  // Email the owner + customer the updated order (best-effort).
  try {
    const record = await getOrderRecordById(order.id);
    if (record) await sendOrderEditedEmails(record);
  } catch (err) {
    console.error(`[order-edit] update email failed for order ${order.id}:`, err);
  }
  // Setup email for any product the edit added — only if the order is already
  // completed; otherwise it goes out with the rest when the order is completed.
  try {
    const added = order.completed_at ? newlyAddedProductIds(order.items, plan.newItems) : [];
    if (added.length && (await enqueueSetupEmails(order.id, added)) > 0) await processSetupEmailsForOrder(order.id);
  } catch (err) {
    console.error(`[order-edit] setup email failed for order ${order.id}:`, err);
  }

  return { applied: true, refundedCents };
}

/** Webhook entry point: applies the staged edit whose top-up payment just completed. */
export async function applyEditBySquareOrderId(squareOrderId: string, squarePaymentId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from("order_edits")
    .select("id, order_id, status, delta_cents, new_items")
    .eq("square_order_id", squareOrderId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return false;
  const editRow = data as { id: string; order_id: string; status: string; delta_cents: number; new_items: NewItem[] };
  if (editRow.status !== "pending") return false;

  // Claim it so duplicate webhook deliveries can't apply twice.
  const { data: claimed, error: claimErr } = await supabase
    .from("order_edits")
    .update({ status: "applied", square_payment_id: squarePaymentId })
    .eq("id", editRow.id)
    .eq("status", "pending")
    .select("id");
  if (claimErr) throw claimErr;
  if (!claimed || claimed.length === 0) return false;

  const order = await getFullOrder(editRow.order_id);
  if (!order) return false;

  const newItems = (editRow.new_items ?? []).map((it) => ({
    product_id: it.product_id ?? null,
    variation_id: it.variation_id ?? null,
    product_name: it.product_name,
    variation_label: it.variation_label ?? null,
    unit_price_cents: Number(it.unit_price_cents) || 0,
    quantity: Number(it.quantity) || 0,
    line_total_cents: Number(it.line_total_cents) || 0,
  }));
  const newSubtotalCents = newItems.reduce((s, i) => s + i.line_total_cents, 0);
  // Preserve shipping in the taxable base and total (see planEdit).
  const newTaxCents = calculateTaxCents(newSubtotalCents + order.shipping_cents, order.hst_percent);
  const newTotalCents = newSubtotalCents + order.shipping_cents + newTaxCents;

  await applyItemsAndStock(order, newItems);
  await recordPaymentAndTotal(
    order.id,
    { square_payment_id: squarePaymentId, amount_cents: editRow.delta_cents, refunded_cents: 0 },
    newTotalCents,
    newSubtotalCents,
    newTaxCents,
  );

  // Email the owner + customer the updated order (best-effort).
  try {
    const record = await getOrderRecordById(order.id);
    if (record) await sendOrderEditedEmails(record);
  } catch (err) {
    console.error(`[order-edit] update email failed for order ${order.id}:`, err);
  }
  // Setup email for any product the edit added — only if the order is already
  // completed; otherwise it goes out with the rest when the order is completed.
  try {
    const added = order.completed_at ? newlyAddedProductIds(order.items, newItems) : [];
    if (added.length && (await enqueueSetupEmails(order.id, added)) > 0) await processSetupEmailsForOrder(order.id);
  } catch (err) {
    console.error(`[order-edit] setup email failed for order ${order.id}:`, err);
  }

  return true;
}

/**
 * Full refund of an order (within the 48h window): refunds whatever is still
 * unrefunded across its payments, restocks every item, and marks it refunded.
 */
export function refundOrderFull(order: FullOrder): Promise<{ refundedCents: number }> {
  return withMoneyLock(order.id, refundOrderFullLocked);
}

async function refundOrderFullLocked(order: FullOrder): Promise<{ refundedCents: number }> {
  if (!isOrderRefundable(order)) throw new UserError("This order can no longer be refunded.");
  if (!isSquareConfigured()) throw new UserError("Refunds are not available right now.");

  const totalPaid = order.payments.reduce((s, p) => s + p.amount_cents, 0);
  const alreadyRefunded = order.payments.reduce((s, p) => s + p.refunded_cents, 0);
  const target = totalPaid - alreadyRefunded;
  if (target <= 0) throw new UserError("This order has already been fully refunded.");

  const { payments, refundedCents } = await refundAcrossPayments(order.id, order.payments, target);
  // Record the refund before restocking: if a restock fails, the order must still
  // show as refunded so nobody can trigger the refund a second time.
  await recordRefund(order.id, payments, true);

  // Restock everything that was in the order.
  for (const item of order.items) {
    if (item.product_id != null) await adjustProductStock(item.product_id, item.variation_label, -item.quantity);
  }

  // Notify the shop owner of the refund (best-effort).
  try {
    const record = await getOrderRecordById(order.id);
    if (record) await sendRefundAdminEmail(record, refundedCents);
  } catch {
    // Email is best-effort; the refund itself already succeeded.
  }

  return { refundedCents };
}

/** Convenience re-export so controllers can return the fresh display record. */
export { getOrderRecordById };
