/**
 * Per-product "setup email": optional instructions the admin writes on a product
 * (e.g. how to register / set up a subscription). Every paid order containing that
 * product gets the email when the admin marks the order completed, separate from
 * the receipt. Products with an
 * empty body send nothing.
 *
 * The admin writes plain text, which is rendered here into safe email HTML:
 *   - a blank line starts a new paragraph; a single line break is kept
 *   - lines starting with "- " / "* " / "• " become a bullet list
 *   - lines starting with "1. " / "1) " become a numbered list
 *   - a line holding only an image link (.png/.jpg/.jpeg/.gif/.webp) becomes the image
 *   - any other http(s) link becomes clickable
 * Everything is HTML-escaped first, so nothing the admin types can inject markup.
 */

export const SETUP_SUBJECT_MAX = 200;
export const SETUP_BODY_MAX = 20_000;

export function escapeHtml(value: unknown): string {
  return String(value == null ? "" : value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

/** Cleans admin input: normalizes line endings, trims, and caps the length. */
export function cleanSetupText(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .trim()
    .slice(0, max);
}

/** The subject actually sent: the admin's subject, or a sensible default. */
export function setupEmailSubject(subject: string | null | undefined, productName: string): string {
  const s = String(subject ?? "").trim();
  return s || `Getting started with your ${productName}`.trim();
}

const URL_RE = /https?:\/\/[^\s<>"']+/g;
const IMAGE_LINE_RE = /^https?:\/\/\S+\.(?:png|jpe?g|gif|webp)(?:\?\S*)?$/i;
const BULLET_RE = /^\s*[-*•]\s+/;
const NUMBERED_RE = /^\s*\d{1,3}[.)]\s+/;

const LINK_STYLE = "color:#0a615b;font-weight:600;";

/** Escapes one line of text and turns its http(s) links into anchors. */
function inline(text: string): string {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(URL_RE)) {
    let url = match[0];
    // Sentence punctuation right after a link isn't part of it ("see https://x.com.").
    const trailing = /[.,;:!?)\]]+$/.exec(url)?.[0] ?? "";
    if (trailing) url = url.slice(0, -trailing.length);
    const start = match.index ?? 0;
    out += escapeHtml(text.slice(last, start));
    out += `<a href="${escapeHtml(url)}" style="${LINK_STYLE}">${escapeHtml(url)}</a>`;
    last = start + url.length;
  }
  return out + escapeHtml(text.slice(last));
}

function imageHtml(url: string): string {
  return `<p style="margin:0 0 14px;"><img src="${escapeHtml(url)}" alt="" style="display:block;max-width:100%;height:auto;border-radius:8px;border:1px solid #e6e6e6;"></p>`;
}

function listHtml(tag: "ul" | "ol", lines: string[], marker: RegExp): string {
  const items = lines.map((l) => `<li style="margin:0 0 6px;">${inline(l.replace(marker, ""))}</li>`).join("");
  return `<${tag} style="margin:0 0 14px;padding-left:22px;">${items}</${tag}>`;
}

/** Renders the admin's plain-text instructions into email-safe HTML. */
export function renderSetupBodyHtml(body: string): string {
  const blocks = cleanSetupText(body, SETUP_BODY_MAX)
    .split(/\n\s*\n/)
    .map((b) => b.split("\n").map((l) => l.trim()).filter(Boolean))
    .filter((lines) => lines.length);

  const html: string[] = [];
  for (const lines of blocks) {
    // Walk the block, grouping consecutive list lines; image-only lines stand alone.
    let para: string[] = [];
    const flushPara = () => {
      if (para.length) html.push(`<p style="margin:0 0 14px;line-height:1.6;">${para.map(inline).join("<br>")}</p>`);
      para = [];
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (IMAGE_LINE_RE.test(line)) {
        flushPara();
        html.push(imageHtml(line));
        continue;
      }
      const marker = BULLET_RE.test(line) ? BULLET_RE : NUMBERED_RE.test(line) ? NUMBERED_RE : null;
      if (marker) {
        flushPara();
        const group: string[] = [];
        while (i < lines.length && marker.test(lines[i])) group.push(lines[i++]);
        i--;
        html.push(listHtml(marker === BULLET_RE ? "ul" : "ol", group, marker));
        continue;
      }
      para.push(line);
    }
    flushPara();
  }
  return html.join("\n");
}

/** Same text as a plain-text alternative (list markers and links kept as typed). */
export function renderSetupBodyText(body: string): string {
  return cleanSetupText(body, SETUP_BODY_MAX);
}

/**
 * Product ids in `newItems` that weren't in `oldItems` — used after an order edit so
 * a customer who *adds* a product with setup instructions still gets them, while
 * products they already had don't trigger a second copy.
 */
export function newlyAddedProductIds(
  oldItems: Array<{ product_id?: number | null }>,
  newItems: Array<{ product_id?: number | null }>,
): number[] {
  const had = new Set(oldItems.map((i) => Number(i.product_id)).filter((id) => id > 0));
  const added = new Set<number>();
  for (const item of newItems) {
    const id = Number(item.product_id);
    if (id > 0 && !had.has(id)) added.add(id);
  }
  return [...added];
}

/** Distinct product ids on an order (each product's setup email is sent once, whatever the quantity). */
export function distinctProductIds(items: Array<{ product_id?: number | null }>): number[] {
  return [...new Set(items.map((i) => Number(i.product_id)).filter((id) => Number.isInteger(id) && id > 0))];
}

// ------------------------------- outbox rules -------------------------------

/** Automatic tries before the cron stops retrying a failed setup email (admin can still resend). */
export const SETUP_MAX_ATTEMPTS = 10;
/** After this many failed tries (or a bounce) the shop owner is emailed an alert, once. */
export const SETUP_ALERT_AFTER_ATTEMPTS = 3;
/** A row stuck in 'sending' this long (the worker died mid-send) is retried. */
export const SETUP_STALE_SENDING_MS = 10 * 60 * 1000;
/** The safety-net sweep looks back this far for paid orders missing their setup email. */
export const SETUP_SWEEP_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;

/** Brevo message ids come as "<id@host>" from the send API and the webhook alike; compare without the brackets. */
export function normalizeMessageId(value: unknown): string {
  return String(value ?? "").trim().replace(/^<|>$/g, "");
}

export type DeliveryOutcome = "delivered" | "bounced" | "delayed";

/**
 * Maps a Brevo transactional webhook event name to what it means for a setup email.
 * Opens/clicks/etc. return null (ignored).
 */
export function classifyBrevoEvent(event: unknown): DeliveryOutcome | null {
  const e = String(event ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (e === "delivered") return "delivered";
  if (["hardbounce", "invalid", "invalidemail", "blocked", "error"].includes(e)) return "bounced";
  if (["softbounce", "deferred"].includes(e)) return "delayed";
  return null;
}

/** Brevo may post one event object or an array of them. */
export function asBrevoEvents(body: unknown): Array<Record<string, unknown>> {
  const list = Array.isArray(body) ? body : body && typeof body === "object" ? [body] : [];
  return list.filter((e): e is Record<string, unknown> => !!e && typeof e === "object");
}
