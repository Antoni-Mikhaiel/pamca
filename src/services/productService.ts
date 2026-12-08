import { supabase } from "../lib/supabase.js";
import { AdminProductInput, Product, ProductOptionGroup, ProductVariation } from "../models/types.js";
import { asVariants, buildCombinationKeys, totalVariantStock } from "../lib/variants.js";
import { ArrangementRequest, ArrangementRow, planArrangement } from "../lib/productArrangement.js";
import { cleanSetupText, SETUP_BODY_MAX, SETUP_SUBJECT_MAX } from "../lib/setupEmail.js";

const PRODUCT_COLUMNS =
  "id, slug, name, description, image_url, price_regular, price_sale, is_on_sale, cost_price, weight_grams, " +
  "shipment_method, third_party_shipping_price, redirect_path, " +
  "status, images, sale_percent, sale_start, sale_end, stock, key_features, option_groups, variants, sort_order, listed";

// The setup email is admin-only content, so it is read only by the admin product
// endpoints (and the order emails) — never by the public product reads above.
const ADMIN_PRODUCT_COLUMNS = PRODUCT_COLUMNS + ", setup_email_subject, setup_email_body";

/** Normalizes a stored/entered shipment method to one of the two supported values. */
export function normalizeShipmentMethod(value: unknown): "canada_post" | "third_party" {
  return String(value ?? "").toLowerCase() === "third_party" ? "third_party" : "canada_post";
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
}

function slugify(s: string): string {
  return String(s || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Auto-generates a unique URL slug from the product name: the first two words,
 * bumped to the first three words if another product already uses the two-word
 * slug, with a numeric suffix as a final fallback. `excludeId` is the product being
 * updated, so it never collides with itself.
 */
async function generateUniqueSlug(name: string, excludeId: number | null): Promise<string> {
  const words = slugify(name).split("-").filter(Boolean);
  const base2 = words.slice(0, 2).join("-") || slugify(name) || "product";
  const base3 = words.slice(0, 3).join("-") || base2;

  const { data, error } = await supabase.from("products").select("id, slug");
  if (error) throw error;
  const taken = new Set(
    ((data ?? []) as Array<{ id: number; slug: string }>)
      .filter((r) => r.id !== excludeId)
      .map((r) => r.slug),
  );

  if (!taken.has(base2)) return base2;
  if (!taken.has(base3)) return base3;
  let n = 2;
  while (taken.has(`${base3}-${n}`)) n++;
  return `${base3}-${n}`;
}

/** Clamp a sale percentage to 0–100 with two decimals. */
export function clampSalePercent(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(100, Math.round(n * 100) / 100);
}

export function asOptionGroups(value: unknown): ProductOptionGroup[] {
  if (!Array.isArray(value)) return [];
  return value.map((g) => {
    const group = (g ?? {}) as { label?: unknown; options?: unknown; affectsPricing?: unknown };
    const rawOptions = Array.isArray(group.options) ? group.options : [];
    const options = rawOptions.map((o) => {
      const opt = (o ?? {}) as { value?: unknown; price?: unknown; salePercent?: unknown; stock?: unknown };
      return {
        value: typeof opt.value === "string" ? opt.value : "",
        price: typeof opt.price === "number" ? opt.price : null,
        // null = inherit the product-level sale/stock (keeps pre-existing rows,
        // which had neither field, behaving exactly as before).
        salePercent: typeof opt.salePercent === "number" ? clampSalePercent(opt.salePercent) : null,
        stock: typeof opt.stock === "number" ? Math.max(0, Math.round(opt.stock)) : null,
      };
    });
    // Back-compat: older rows had no `affectsPricing`. Treat a group as price-
    // affecting if it was explicitly flagged, or (for legacy data) if any option
    // carried a price override.
    const affectsPricing =
      typeof group.affectsPricing === "boolean"
        ? group.affectsPricing
        : options.some((o) => o.price != null);
    return {
      label: typeof group.label === "string" ? group.label : "",
      affectsPricing,
      options,
    };
  });
}

/**
 * Resolves the product's effective default price/sale/stock. In "Mode 2" — when
 * at least one dropdown affects pricing — the default representation is the first
 * option of each price-affecting group (later groups win), so the listing and
 * cart see the same figures a shopper gets before changing any dropdown. In
 * "Mode 1" the supplied base values are used unchanged.
 */
export function resolveDefaultPricing(
  base: { price: number; salePercent: number; stock: number },
  groups: ProductOptionGroup[],
): { price: number; salePercent: number; stock: number } {
  const groupsWithOptions = groups.filter((g) => g.options.length > 0);

  let { price, salePercent } = base;
  const pricingGroup = groupsWithOptions.find((g) => g.affectsPricing);
  if (pricingGroup) {
    const opt = pricingGroup.options[0];
    if (opt.price != null) price = opt.price;
    if (opt.salePercent != null) salePercent = clampSalePercent(opt.salePercent);
  }

  // Default stock = smallest first-option stock across all dropdowns (each chosen
  // attribute must be in stock); falls back to the base stock when none is set.
  const stockCandidates: number[] = [];
  for (const group of groupsWithOptions) {
    const opt = group.options[0];
    if (opt.stock != null) stockCandidates.push(Math.max(0, Math.round(opt.stock)));
  }
  const stock = stockCandidates.length ? Math.min(...stockCandidates) : Math.max(0, Math.round(base.stock));

  return { price, salePercent, stock };
}

function mapRow(row: Record<string, unknown>): Product {
  return {
    id: Number(row.id),
    slug: String(row.slug ?? ""),
    name: String(row.name ?? ""),
    description: String(row.description ?? ""),
    image_url: (row.image_url as string | null) ?? null,
    price_regular: Number(row.price_regular ?? 0),
    price_sale: row.price_sale == null ? null : Number(row.price_sale),
    is_on_sale: Boolean(row.is_on_sale),
    cost_price: Number(row.cost_price ?? 0),
    weight_grams: Math.max(0, Math.round(Number(row.weight_grams ?? 0))),
    shipment_method: normalizeShipmentMethod(row.shipment_method),
    third_party_shipping_price: Math.max(0, Number(row.third_party_shipping_price ?? 0)),
    redirect_path: String(row.redirect_path ?? ""),
    status: String(row.status ?? "active"),
    images: asStringArray(row.images),
    sale_percent: Number(row.sale_percent ?? 0),
    sale_start: (row.sale_start as string | null) ?? null,
    sale_end: (row.sale_end as string | null) ?? null,
    stock: Number(row.stock ?? 0),
    key_features: asStringArray(row.key_features),
    option_groups: asOptionGroups(row.option_groups),
    variants: asVariants(row.variants),
    sort_order: Number(row.sort_order ?? 0),
    listed: row.listed !== false,
  };
}

const VARIATION_COLUMNS = "id, product_id, label, value, price_regular, price_sale, is_default";

/**
 * Public product list — active, listed (not hidden) products in the admin-arranged
 * order, with legacy variations attached. Hidden products are still served by
 * getProductBySlug, so their pages, cart and checkout keep working by URL.
 */
export async function listProducts(): Promise<(Product & { variations: ProductVariation[] })[]> {
  // Independent reads — run them concurrently rather than back to back.
  const [{ data: products, error: productsError }, { data: variations, error: variationError }] = await Promise.all([
    supabase
      .from("products")
      .select(PRODUCT_COLUMNS)
      .eq("status", "active")
      .eq("listed", true)
      .order("sort_order", { ascending: true })
      .order("id", { ascending: true }),
    supabase.from("product_variations").select(VARIATION_COLUMNS).order("id", { ascending: true }),
  ]);

  if (productsError) throw productsError;
  if (variationError) throw variationError;

  const byProduct = new Map<number, ProductVariation[]>();
  for (const variation of (variations ?? []) as ProductVariation[]) {
    const arr = byProduct.get(variation.product_id) ?? [];
    arr.push(variation);
    byProduct.set(variation.product_id, arr);
  }

  return ((products ?? []) as unknown as Record<string, unknown>[]).map((row) => {
    const product = mapRow(row);
    return { ...product, variations: byProduct.get(product.id) ?? [] };
  });
}

/** A single active product by slug — listed or hidden — with its legacy variations, or null. */
export async function getProductBySlug(
  slug: string,
): Promise<(Product & { variations: ProductVariation[] }) | null> {
  const { data, error } = await supabase
    .from("products")
    .select(PRODUCT_COLUMNS)
    .eq("slug", slug)
    .eq("status", "active")
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const product = mapRow(data as unknown as Record<string, unknown>);

  const { data: variations, error: variationError } = await supabase
    .from("product_variations")
    .select(VARIATION_COLUMNS)
    .eq("product_id", product.id)
    .order("id", { ascending: true });
  if (variationError) throw variationError;

  return { ...product, variations: (variations ?? []) as ProductVariation[] };
}

/** Strips internal-only fields (wholesale cost) before a product is sent to shoppers. */
export function toPublicProduct<T extends Product>(product: T): Omit<T, "cost_price"> {
  const { cost_price: _cost, ...rest } = product;
  return rest;
}

// ----------------------------- Admin CRUD -----------------------------

function toAdminShape(row: Record<string, unknown>): AdminProductInput & { id: number } {
  const p = mapRow(row);
  return {
    id: p.id,
    name: p.name,
    slug: p.slug,
    status: p.status,
    images: p.images,
    price: p.price_regular,
    salePercent: p.sale_percent,
    saleStart: p.sale_start ?? "",
    saleEnd: p.sale_end ?? "",
    stock: p.stock,
    cost: p.cost_price,
    weight: p.weight_grams,
    shipmentMethod: p.shipment_method,
    thirdPartyShippingPrice: p.third_party_shipping_price,
    description: p.description,
    keyFeatures: p.key_features,
    optionGroups: p.option_groups,
    variants: p.variants,
    listed: p.listed,
    sortOrder: p.sort_order,
    setupEmailSubject: String(row.setup_email_subject ?? ""),
    setupEmailBody: String(row.setup_email_body ?? ""),
  };
}

/** Admin product list — every product (incl. drafts and hidden), in shop order. */
export async function listProductsForAdmin(): Promise<(AdminProductInput & { id: number })[]> {
  const { data, error } = await supabase
    .from("products")
    .select(ADMIN_PRODUCT_COLUMNS)
    .order("sort_order", { ascending: true })
    .order("id", { ascending: true });
  if (error) throw error;
  return ((data ?? []) as unknown as Record<string, unknown>[]).map((row) => toAdminShape(row));
}

function buildRow(input: AdminProductInput) {
  const images = asStringArray(input.images);
  const slug = input.slug || "";
  const groups = asOptionGroups(input.optionGroups);
  const baseStock = Math.max(0, Math.round(Number(input.stock) || 0));

  // The stored top-level price/sale describe the product's default representation
  // (Mode 1: the base fields; Mode 2: the first option of the price-affecting
  // dropdown), keeping the store listing and cart reads correct in both modes.
  const resolved = resolveDefaultPricing(
    { price: Number(input.price) || 0, salePercent: clampSalePercent(input.salePercent), stock: baseStock },
    groups,
  );
  const price = resolved.price;
  const pct = clampSalePercent(resolved.salePercent);

  // Inventory: when the product has dropdowns, stock is tracked per combination.
  // Keep only entries for combinations that still exist, and store the sum in the
  // top-level `stock` column so the public listing/"in stock" badge stays correct.
  const validKeys = new Set(buildCombinationKeys(groups));
  const variants = validKeys.size
    ? asVariants(input.variants).filter((v) => validKeys.has(v.key))
    : [];
  const stock = validKeys.size ? totalVariantStock(variants) : baseStock;

  return {
    name: input.name,
    slug,
    description: input.description ?? "",
    status: input.status === "draft" ? "draft" : "active",
    images,
    image_url: images[0] ?? null,
    price_regular: price,
    sale_percent: pct,
    sale_start: input.saleStart || null,
    sale_end: input.saleEnd || null,
    price_sale: pct > 0 ? Number((price * (1 - pct / 100)).toFixed(2)) : null,
    is_on_sale: pct > 0,
    cost_price: Math.max(0, Number(input.cost) || 0),
    weight_grams: Math.max(0, Math.round(Number(input.weight) || 0)),
    shipment_method: normalizeShipmentMethod(input.shipmentMethod),
    // Only third-party items carry a flat price; Canada Post items store 0.
    third_party_shipping_price:
      normalizeShipmentMethod(input.shipmentMethod) === "third_party"
        ? Math.max(0, Number(input.thirdPartyShippingPrice) || 0)
        : 0,
    stock,
    variants,
    key_features: asStringArray(input.keyFeatures),
    option_groups: groups,
    redirect_path: `/${slug}`,
    // Only written when the caller sent them, so a save that doesn't know about the
    // setup email can never wipe it.
    ...(input.setupEmailSubject !== undefined
      ? { setup_email_subject: cleanSetupText(input.setupEmailSubject, SETUP_SUBJECT_MAX) }
      : {}),
    ...(input.setupEmailBody !== undefined
      ? { setup_email_body: cleanSetupText(input.setupEmailBody, SETUP_BODY_MAX) }
      : {}),
  };
}

export async function upsertProduct(input: AdminProductInput): Promise<AdminProductInput & { id: number }> {
  const row: Record<string, unknown> = buildRow(input);
  if (input.id) {
    // Keep the existing slug/redirect_path on edit so live product URLs stay stable.
    delete row.slug;
    delete row.redirect_path;
    if (row.setup_email_body !== undefined) {
      // Stamp when the setup email is switched on (kept while it stays on, cleared
      // when emptied) — the outbox's safety-net sweep only covers later orders.
      const { data: current, error: currentErr } = await supabase
        .from("products")
        .select("setup_email_enabled_at")
        .eq("id", input.id)
        .maybeSingle();
      if (currentErr) throw currentErr;
      const enabledAt = (current as { setup_email_enabled_at: string | null } | null)?.setup_email_enabled_at ?? null;
      row.setup_email_enabled_at = row.setup_email_body ? enabledAt ?? new Date().toISOString() : null;
    }
    const { data, error } = await supabase
      .from("products")
      .update(row)
      .eq("id", input.id)
      .select(ADMIN_PRODUCT_COLUMNS)
      .single();
    if (error) throw error;
    return toAdminShape(data as unknown as Record<string, unknown>);
  }
  // New product: derive a unique slug from the name (first 2 words, then 3 on clash).
  const slug = await generateUniqueSlug(input.name, null);
  row.slug = slug;
  row.redirect_path = `/${slug}`;
  if (row.setup_email_body) row.setup_email_enabled_at = new Date().toISOString();
  // New products go to the end of the shop listing.
  row.sort_order = (await maxSortOrder()) + 1;
  const { data, error } = await supabase
    .from("products")
    .insert(row)
    .select(ADMIN_PRODUCT_COLUMNS)
    .single();
  if (error) throw error;
  return toAdminShape(data as unknown as Record<string, unknown>);
}

async function maxSortOrder(): Promise<number> {
  const { data, error } = await supabase
    .from("products")
    .select("sort_order")
    .order("sort_order", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return Number((data as { sort_order?: number } | null)?.sort_order ?? 0);
}

/**
 * Applies the admin's shop arrangement: `items` in display order, each with its
 * visibility. Writes only the rows that change (see planArrangement). Returns
 * the number of products updated.
 */
export async function arrangeProducts(items: ArrangementRequest[]): Promise<number> {
  const { data, error } = await supabase.from("products").select("id, sort_order, listed");
  if (error) throw error;
  const current = ((data ?? []) as Array<{ id: number; sort_order: number | null; listed: boolean | null }>).map(
    (r): ArrangementRow => ({ id: Number(r.id), sort_order: Number(r.sort_order ?? 0), listed: r.listed !== false }),
  );

  const updates = planArrangement(current, items);
  const results = await Promise.all(
    updates.map((u) =>
      supabase.from("products").update({ sort_order: u.sort_order, listed: u.listed }).eq("id", u.id),
    ),
  );
  const failed = results.find((r) => r.error);
  if (failed?.error) throw failed.error;
  return updates.length;
}

export async function deleteProduct(id: number): Promise<void> {
  const { error } = await supabase.from("products").delete().eq("id", id);
  if (error) throw error;
}

/** Per-unit shipping weight (grams) for the given product ids, keyed by id. */
export async function getProductWeightsGrams(ids: number[]): Promise<Map<number, number>> {
  const info = await getProductShippingInfo(ids);
  const out = new Map<number, number>();
  for (const [id, v] of info) out.set(id, v.weightGrams);
  return out;
}

export interface ProductShippingInfo {
  method: "canada_post" | "third_party";
  /** Flat third-party price in dollars (0 for Canada Post items). */
  flatPrice: number;
  /** Per-unit shipping weight in grams (Canada Post rating). */
  weightGrams: number;
}

/** Shipping method + flat price + weight for the given product ids, keyed by id. */
export async function getProductShippingInfo(ids: number[]): Promise<Map<number, ProductShippingInfo>> {
  const unique = [...new Set(ids.filter((id) => Number.isFinite(id)))];
  const out = new Map<number, ProductShippingInfo>();
  if (unique.length === 0) return out;
  const { data, error } = await supabase
    .from("products")
    .select("id, weight_grams, shipment_method, third_party_shipping_price")
    .in("id", unique);
  if (error) throw error;
  for (const row of (data ?? []) as Array<{
    id: number;
    weight_grams: number | null;
    shipment_method: string | null;
    third_party_shipping_price: number | null;
  }>) {
    const method = normalizeShipmentMethod(row.shipment_method);
    out.set(Number(row.id), {
      method,
      flatPrice: method === "third_party" ? Math.max(0, Number(row.third_party_shipping_price ?? 0)) : 0,
      weightGrams: Math.max(0, Math.round(Number(row.weight_grams ?? 0))),
    });
  }
  return out;
}

export interface ProductSetupEmail {
  id: number;
  name: string;
  subject: string;
  body: string;
}

/** Setup emails for the given product ids — only products whose setup body is filled in. */
export async function getProductSetupEmails(ids: number[]): Promise<ProductSetupEmail[]> {
  const unique = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
  if (unique.length === 0) return [];
  const { data, error } = await supabase
    .from("products")
    .select("id, name, setup_email_subject, setup_email_body")
    .in("id", unique)
    .neq("setup_email_body", "");
  if (error) throw error;
  return ((data ?? []) as Array<{ id: number; name: string | null; setup_email_subject: string | null; setup_email_body: string | null }>)
    .map((row) => ({
      id: Number(row.id),
      name: String(row.name ?? ""),
      subject: String(row.setup_email_subject ?? ""),
      body: String(row.setup_email_body ?? "").trim(),
    }))
    .filter((p) => p.body)
    .sort((a, b) => unique.indexOf(a.id) - unique.indexOf(b.id));
}

export interface ProductSitemapEntry {
  slug: string;
  name: string;
  updatedAt: string | null;
  images: string[];
}

/** Active, listed products for /sitemap.xml: URL slug, last-modified time and image URLs. */
export async function listProductSitemapEntries(): Promise<ProductSitemapEntry[]> {
  const { data, error } = await supabase
    .from("products")
    .select("slug, name, updated_at, image_url, images")
    .eq("status", "active")
    .eq("listed", true)
    .order("sort_order", { ascending: true })
    .order("id", { ascending: true });
  if (error) throw error;
  return ((data ?? []) as Array<{ slug: string; name: string; updated_at: string | null; image_url: string | null; images: unknown }>).map((r) => {
    const images = Array.isArray(r.images) ? r.images.filter((x): x is string => typeof x === "string" && !!x) : [];
    return { slug: r.slug, name: r.name, updatedAt: r.updated_at, images: images.length ? images : r.image_url ? [r.image_url] : [] };
  });
}
