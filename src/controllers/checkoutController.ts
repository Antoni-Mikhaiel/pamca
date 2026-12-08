import { ApiRequest, ApiResponse, readCartToken, getHeader, getClientIp } from "../lib/http.js";
import { readJsonBody, getAuthUser } from "../lib/adminAuth.js";
import { publicErrorMessage } from "../lib/errors.js";
import { validateCustomerDetails, PICKUP_SERVICE_CODE, PICKUP_SERVICE_NAME } from "../lib/customer.js";
import { getCartItems, clearCart, findStockShortfalls } from "../services/cartService.js";
import { allowRequest, TOO_MANY_REQUESTS_MESSAGE } from "../services/rateLimitService.js";
import {
  createPendingOrder,
  attachSquareDetails,
  markOrderPaidBySquareOrderId,
  applyStockForOrder,
  getOrderRecordById,
} from "../services/orderService.js";
import { applyEditBySquareOrderId } from "../services/orderEditService.js";
import { sendPurchaseEmails } from "../services/emailService.js";
import { enqueueSetupEmails, processSetupEmailsForOrder } from "../services/setupEmailService.js";
import { updateProfile } from "../services/profileService.js";
import {
  createPaymentLink,
  isSquareConfigured,
  getSquareCurrency,
  verifyWebhookSignature,
  isWebhookSignatureKeyConfigured,
  SquareLineItem,
} from "../services/squareService.js";
import { quoteCartShipping, resolveCartShipping } from "../services/shippingService.js";
import { ShippingLine } from "../models/types.js";

const SITE_URL = (process.env.SITE_URL ?? "").replace(/\/$/, "");

const WEBHOOK_PATH = "/api/checkout/webhook";

/**
 * Every URL the Square subscription might be registered under, for signature
 * verification: the explicit SQUARE_WEBHOOK_URL, the one derived from SITE_URL,
 * and the URL this request actually arrived on. Accepting the request's own URL
 * means a SITE_URL/SQUARE_WEBHOOK_URL that drifts (apex vs www, trailing slash)
 * doesn't silently drop every payment notification. This doesn't weaken the
 * check: the HMAC still requires the secret signature key.
 */
function webhookUrlCandidates(req: ApiRequest): string[] {
  const host = (getHeader(req, "x-forwarded-host") || getHeader(req, "host")).split(",")[0].trim();
  const candidates = [
    process.env.SQUARE_WEBHOOK_URL ?? "",
    SITE_URL ? `${SITE_URL}${WEBHOOK_PATH}` : "",
    host ? `https://${host}${WEBHOOK_PATH}` : "",
  ];
  return [...new Set(candidates.filter(Boolean))];
}

/** Canadian postal code, with or without the middle space (e.g. "M4S 3E6"). */
const POSTAL_RE = /^[A-Za-z]\d[A-Za-z]\s?\d[A-Za-z]\d$/;

/**
 * Quotes Canada Post shipping options for the current cart + a destination postal
 * code. Called from the checkout pop-up before payment so the shopper can pick a
 * delivery method. Returns `{ data: { rates: [{ serviceCode, serviceName,
 * priceCents, transitDays }] } }` (cheapest first).
 */
export async function handleGetShippingRates(req: ApiRequest, res: ApiResponse): Promise<void> {
  const cartToken = readCartToken(req);
  if (!cartToken) {
    res.status(400).json({ success: false, message: "Your cart is empty." });
    return;
  }

  // Every quote calls the Canada Post API, so cap it per IP.
  if (!(await allowRequest("shippingRates", getClientIp(req)))) {
    res.status(429).json({ success: false, message: TOO_MANY_REQUESTS_MESSAGE });
    return;
  }

  const body = readJsonBody<{ postalCode?: string }>(req);
  const postalCode = String(body.postalCode ?? "").trim();
  if (!POSTAL_RE.test(postalCode)) {
    res.status(400).json({ success: false, message: "Enter a valid Canadian postal code." });
    return;
  }

  const items = await getCartItems(cartToken);
  if (items.length === 0) {
    res.status(400).json({ success: false, message: "Your cart is empty." });
    return;
  }

  // Canada Post service options for the CP items + the fixed third-party flat lines.
  const quote = await quoteCartShipping(items, postalCode);
  res.status(200).json({
    success: true,
    data: {
      rates: quote.canadaPostRates.map((r) => ({
        serviceCode: r.serviceCode,
        serviceName: r.serviceName,
        priceCents: r.priceCents,
        transitDays: r.transitDays,
      })),
      canadaPostItems: quote.canadaPostItems,
      thirdParty: quote.thirdPartyLines.map((l) => ({ label: l.label, cents: l.cents })),
      thirdPartyCents: quote.thirdPartyCents,
      hasCanadaPost: quote.hasCanadaPost,
    },
  });
}

/**
 * Snapshots the cart into a pending order (with the shopper's delivery details and
 * a 6-digit purchase id), creates a Square Payment Link, and returns its URL for
 * the client to redirect to. There is no on-site payment form — Square hosts it.
 * The shopper need not be logged in; when they are, the order is linked to them and
 * (if they opted in) their saved profile is updated.
 */
export async function handleCreateCheckout(req: ApiRequest, res: ApiResponse): Promise<void> {
  const cartToken = readCartToken(req);
  if (!cartToken) {
    res.status(400).json({ success: false, message: "Your cart is empty." });
    return;
  }

  // Each checkout creates a pending order and a Square payment link, so cap it per IP.
  if (!(await allowRequest("checkout", getClientIp(req)))) {
    res.status(429).json({ success: false, message: TOO_MANY_REQUESTS_MESSAGE });
    return;
  }

  const body = readJsonBody<Record<string, unknown>>(req);
  // In-store pickup skips the shipping address (nothing is shipped) and any charge.
  const isPickup = String(body.deliveryMethod ?? "").toLowerCase() === "pickup";
  const validation = validateCustomerDetails(body, { requireAddress: !isPickup });
  if (!validation.ok) {
    res.status(400).json({ success: false, message: validation.error });
    return;
  }
  const customer = validation.value;

  // Independent reads — the cart and the (optional) signed-in shopper.
  const [items, authUser] = await Promise.all([getCartItems(cartToken), getAuthUser(req)]);
  if (items.length === 0) {
    res.status(400).json({ success: false, message: "Your cart is empty." });
    return;
  }

  // Stock may have dropped since these were added to the cart; never charge for
  // units that no longer exist.
  const shortfalls = await findStockShortfalls(items);
  if (shortfalls.length > 0) {
    const list = shortfalls
      .map((s) => {
        const name = s.variationLabel ? `${s.productName} (${s.variationLabel})` : s.productName;
        return s.available > 0 ? `${name}: only ${s.available} left` : `${name}: sold out`;
      })
      .join("; ");
    res.status(409).json({
      success: false,
      message: `Some items in your cart are no longer available in that quantity — ${list}. Please update your cart and try again.`,
    });
    return;
  }

  if (!isSquareConfigured()) {
    res.status(503).json({
      success: false,
      message: "Online payment is not available yet. Please contact us to place your order.",
    });
    return;
  }

  // Optional: a signed-in shopper links the order to their account and may save
  // these details as their new defaults.
  if (authUser && body.saveProfile === true) {
    try {
      await updateProfile(authUser.id, authUser.email, customer);
    } catch {
      // Saving the profile is best-effort; never block the purchase on it.
    }
  }

  // Resolve the delivery method. Pickup is free and address-less. Shipping is the
  // combined Canada Post rate for the CP items (re-quoted server-side for the chosen
  // service, so the price can't be tampered with) plus each third-party item's flat
  // price; the per-line breakdown is stored so every receipt can show it.
  let shippingCents = 0;
  let shippingServiceCode: string | null = null;
  let shippingServiceName: string | null = null;
  let shippingBreakdown: ShippingLine[] = [];
  if (isPickup) {
    shippingServiceCode = PICKUP_SERVICE_CODE;
    shippingServiceName = PICKUP_SERVICE_NAME;
  } else {
    const requestedServiceCode = String((body.shippingServiceCode as string) ?? "");
    const resolved = await resolveCartShipping(items, customer.postalCode, requestedServiceCode);
    shippingCents = resolved.totalCents;
    shippingBreakdown = resolved.breakdown;
    shippingServiceCode = resolved.cpServiceCode;
    // The single shipping_service_name column: the Canada Post service, or a generic
    // courier label when the order ships third-party only.
    shippingServiceName = resolved.cpServiceName ?? (resolved.breakdown.length ? "Third-Party Courier" : null);
  }

  const currency = getSquareCurrency();
  const order = await createPendingOrder({
    cartToken,
    items,
    currency,
    customer,
    userId: authUser?.id ?? null,
    shippingCents,
    shippingServiceCode,
    shippingServiceName,
    shippingBreakdown,
  });

  const lineItems: SquareLineItem[] = items.map((item) => ({
    name: item.product_name,
    quantity: item.quantity,
    amountCents: Math.round(Number(item.unit_price) * 100),
    note: item.variation_label,
  }));

  // Shipping breakdown as its own Square lines (Canada Post combined + each third-party
  // item) so Square collects subtotal + shipping + tax. Pickup has an empty breakdown.
  for (const line of shippingBreakdown) {
    if (line.cents <= 0) continue;
    lineItems.push({
      name: line.method === "third_party" ? `Shipping — ${line.label}` : `Shipping (${line.label})`,
      quantity: 1,
      amountCents: line.cents,
    });
  }

  // Charge the HST as its own line so the amount Square collects equals the order's
  // stored total_cents (subtotal + tax). Without this the customer would only pay
  // the pre-tax subtotal while the order — and the payments ledger used for refunds
  // — recorded the tax-inclusive total.
  if (order.taxCents > 0) {
    lineItems.push({ name: `HST (${order.hstPercent}%)`, quantity: 1, amountCents: order.taxCents });
  }

  const redirectUrl = SITE_URL ? `${SITE_URL}/?order=success&pid=${order.purchaseId}` : undefined;

  // Construct the full address line for Square from separate fields
  const addressLine = customer.streetNumber && customer.streetName
    ? `${customer.streetNumber} ${customer.streetName}, ${customer.city} ${customer.province} ${customer.postalCode}`
    : undefined;

  try {
    const link = await createPaymentLink({
      lineItems,
      redirectUrl,
      referenceId: order.id,
      note: "PAMCA online order",
      buyer: {
        email: customer.email,
        phone: customer.phone,
        firstName: customer.firstName,
        lastName: customer.lastName,
        addressLine1: addressLine,
      },
    });

    await attachSquareDetails(order.id, {
      paymentLinkId: link.paymentLinkId,
      squareOrderId: link.orderId,
      checkoutUrl: link.url,
    });

    res.status(200).json({ success: true, data: { url: link.url, purchaseId: order.purchaseId } });
  } catch (error) {
    res.status(502).json({
      success: false,
      message: publicErrorMessage(error, "checkout", "We couldn't start the payment. Please try again or contact us."),
    });
  }
}

/**
 * Receives Square webhook events. On a completed payment we mark the matching
 * order 'paid', decrement product stock (once), and clear its cart. Always replies
 * 200 once the signature checks out so Square stops retrying. Signature is verified
 * over the raw request body.
 */
export async function handleWebhook(req: ApiRequest, res: ApiResponse): Promise<void> {
  const rawBody = typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {});
  const signature = getHeader(req, "x-square-hmacsha256-signature");

  if (!isWebhookSignatureKeyConfigured()) {
    // Fail closed, loudly: Square will retry, so no payment is lost once it's fixed.
    console.error("[webhook] SQUARE_WEBHOOK_SIGNATURE_KEY is not set — rejecting all Square events");
    res.status(503).json({ success: false, message: "Webhook not configured" });
    return;
  }

  if (!verifyWebhookSignature(rawBody, signature, webhookUrlCandidates(req))) {
    if (signature) {
      // A signed request that doesn't verify is almost always a URL mismatch between
      // the Square subscription and SQUARE_WEBHOOK_URL/SITE_URL — make it visible.
      console.error(
        "[webhook] Square signature did not match any of:",
        webhookUrlCandidates(req).join(", "),
        "— check the subscription URL in the Square dashboard.",
      );
    }
    res.status(401).json({ success: false, message: "Invalid signature" });
    return;
  }

  let event: {
    type?: string;
    data?: { object?: { payment?: { id?: string; order_id?: string; status?: string } } };
  } | null = null;
  try {
    event = JSON.parse(rawBody);
  } catch {
    event = null;
  }

  const type = event?.type ?? "";
  if (type === "payment.created" || type === "payment.updated") {
    const payment = event?.data?.object?.payment;
    if (payment?.order_id && payment.status === "COMPLETED") {
      const result = await markOrderPaidBySquareOrderId(String(payment.order_id), String(payment.id ?? ""));
      if (result) {
        // Queue the setup emails first (a quick DB write): once queued they can't be
        // lost — if sending below fails or this function dies, the cron retries them.
        let setupQueued = false;
        try {
          await enqueueSetupEmails(result.orderId);
          setupQueued = true;
        } catch (err) {
          // The cron's safety-net sweep will still find this order.
          console.error(`[webhook] queueing setup emails failed for order ${result.orderId}:`, err);
        }
        try {
          await applyStockForOrder(result.orderId);
        } catch {
          // Stock application is guarded against double-apply; a failure here
          // shouldn't make us 500 and trigger endless Square retries.
        }
        // Confirmation emails (owner + customer). markOrderPaid... only returns a
        // result on the first paid transition, so these send exactly once.
        try {
          const record = await getOrderRecordById(result.orderId);
          if (record) await sendPurchaseEmails(record);
        } catch (err) {
          // Email is best-effort; never fail the webhook over it.
          console.error(`[webhook] order emails failed for order ${result.orderId}:`, err);
        }
        if (result.cartToken) {
          try {
            await clearCart(result.cartToken);
          } catch {
            // Cart clearing is best-effort; the payment is already recorded.
          }
        }
        // Setup instructions for any product on the order that has them (e.g. a
        // subscription) — a separate email, sent once as well. Last, so a slow send
        // can never hold up the receipt or the cart clearing above.
        if (setupQueued) {
          try {
            await processSetupEmailsForOrder(result.orderId);
          } catch (err) {
            console.error(`[webhook] setup emails failed for order ${result.orderId}:`, err);
          }
        }
      } else {
        // Not an original purchase — it may be the top-up payment for a staged
        // order edit. Applying is idempotent (the edit row is claimed once).
        try {
          await applyEditBySquareOrderId(String(payment.order_id), String(payment.id ?? ""));
        } catch {
          // Best-effort; don't 500 and trigger endless Square retries.
        }
      }
    }
  }

  res.status(200).json({ success: true });
}
