create table if not exists products (
  id bigint generated always as identity primary key,
  slug text not null unique,
  name text not null,
  description text not null default '',
  image_url text,
  price_regular numeric(10,2) not null,
  price_sale numeric(10,2),
  is_on_sale boolean not null default false,
  redirect_path text not null,
  created_at timestamptz not null default now() 
);

-- Rich product fields managed by the admin console (added in the Supabase migration
-- from the localStorage placeholder). Legacy columns above are kept in sync for the
-- existing public store/cart reads (image_url = images[0], price_regular = base price,
-- price_sale/is_on_sale derived from sale_percent).
alter table products add column if not exists status text not null default 'active';
alter table products add column if not exists images jsonb not null default '[]'::jsonb;
alter table products add column if not exists sale_percent numeric(5,2) not null default 0;
alter table products add column if not exists sale_start date;
alter table products add column if not exists sale_end date;
alter table products add column if not exists stock integer not null default 0;
-- Unit cost (what PAMCA pays per unit) — used only for the admin Dashboard's profit
-- figures. Optional; defaults to 0 (a product with no cost contributes 0 COGS).
alter table products add column if not exists cost_price numeric(10,2) not null default 0;
-- Shipping weight per unit (grams), used to compute the Canada Post parcel weight at
-- checkout. 0 = unset → the checkout falls back to CANADA_POST_DEFAULT_ITEM_WEIGHT_G.
alter table products add column if not exists weight_grams integer not null default 0;
-- How the product ships: 'canada_post' (weight-based Canada Post rate, the default) or
-- 'third_party' (a flat courier price the admin sets below, charged once per line).
alter table products add column if not exists shipment_method text not null default 'canada_post';
alter table products add column if not exists third_party_shipping_price numeric(10,2) not null default 0;
alter table products add column if not exists key_features jsonb not null default '[]'::jsonb;
alter table products add column if not exists option_groups jsonb not null default '[]'::jsonb;
-- Per-combination inventory for multi-dropdown products. Each entry is
-- { "key": "<opt> / <opt>", "stock": N } where key is the option values joined by
-- " / " in dropdown order (the same label the cart stores as variation_label). This
-- replaces the ambiguous per-option stock: 3 styles × 2 colours = 6 tracked counts.
-- When a product has no dropdowns, the top-level `stock` column is used instead.
alter table products add column if not exists variants jsonb not null default '[]'::jsonb;
-- The former free-text "specifications" list was removed; "key_features" is now
-- surfaced as "Specifications" in the UI. Drop the old column if it still exists.
alter table products drop column if exists specifications;
alter table products add column if not exists updated_at timestamptz not null default now();
-- Storefront arrangement, set from the admin's "Arrange & visibility" dialog.
--   sort_order: position in the shop listing (ascending; ties fall back to id).
--   listed:     false = hidden. The product is left out of /pharmacy-products, the
--               /api/products list (also the order-edit "add items" picker) and the
--               sitemap, but its page (/products/:slug), cart and checkout keep
--               working — it is reachable only by its URL. This is different from
--               status = 'draft', which makes the product unavailable everywhere.
alter table products add column if not exists sort_order integer not null default 0;
alter table products add column if not exists listed boolean not null default true;
-- Keep the existing (id) order for rows that have never been arranged. The app
-- always writes positions >= 1, so this is a no-op on later runs.
update products set sort_order = id where sort_order = 0;
-- Optional "setup email" (e.g. how to register / set up a subscription). When the
-- body is non-empty, every paid order containing the product sends the customer this
-- email automatically, separate from the receipt (also when the product is added to
-- an order by an edit). Admin-only: never selected by the public product reads.
-- An empty subject falls back to "Getting started with your <product name>".
alter table products add column if not exists setup_email_subject text not null default '';
alter table products add column if not exists setup_email_body text not null default '';
-- When the setup email was switched on (body went from empty to filled; cleared when
-- emptied). The daily safety-net sweep only covers orders placed after this, so
-- filling in a product's setup text never mass-mails its earlier buyers.
alter table products add column if not exists setup_email_enabled_at timestamptz;
update products set setup_email_enabled_at = now()
  where setup_email_body <> '' and setup_email_enabled_at is null;

-- Singleton content documents edited in the admin (Minor Ailments pillars, Incident report).
-- Each row is one JSON document keyed by name (e.g. 'pillars', 'incident_report').
create table if not exists site_content (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists product_variations (
  id bigint generated always as identity primary key,
  product_id bigint not null references products(id) on delete cascade,
  label text not null,
  value text not null,
  price_regular numeric(10,2) not null,
  price_sale numeric(10,2),
  is_default boolean not null default false,
  created_at timestamptz not null default now()
);

create type user_role as enum ('user', 'admin');

create table if not exists user_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null unique,
  full_name text,
  avatar_url text,
  role user_role not null default 'user',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists user_profiles_role_idx on user_profiles(role);

-- Delivery/contact details editable from the profile page and used to pre-fill
-- the checkout pop-up. `email` above stays the login email; `contact_email` is
-- the (optionally different) address used for orders/receipts. Phone is stored as
-- the 10-digit national number (the +1 country code is implied — Canada only).
-- Address is now broken down into separate fields for Canadian Post API integration.
alter table user_profiles add column if not exists first_name text;
alter table user_profiles add column if not exists last_name text;
alter table user_profiles add column if not exists pharmacy_name text;  -- optional business/pharmacy name
alter table user_profiles add column if not exists contact_email text;
-- Legacy address field (deprecated — will be migrated to separate fields)
alter table user_profiles add column if not exists address text;
-- New address fields (Canadian)
alter table user_profiles add column if not exists street_number text;
alter table user_profiles add column if not exists street_name text;
alter table user_profiles add column if not exists city text;  -- e.g. 'Toronto'
alter table user_profiles add column if not exists province text;  -- e.g. 'ON', 'BC', 'AB'
alter table user_profiles add column if not exists postal_code text; -- e.g. 'M4S 3E6'
alter table user_profiles add column if not exists phone text;

create table if not exists cart_items (
  id uuid primary key default gen_random_uuid(),
  cart_token uuid not null,
  product_id bigint not null references products(id),
  variation_id bigint references product_variations(id),
  quantity integer not null check (quantity >= 0),
  product_name text not null,
  variation_label text,
  unit_price numeric(10,2) not null,
  image_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists cart_items_cart_token_idx on cart_items(cart_token);

create or replace function touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists cart_items_touch_updated_at on cart_items;
create trigger cart_items_touch_updated_at
before update on cart_items
for each row execute function touch_updated_at();

drop trigger if exists user_profiles_touch_updated_at on user_profiles;
create trigger user_profiles_touch_updated_at
before update on user_profiles
for each row execute function touch_updated_at();

drop trigger if exists products_touch_updated_at on products;
create trigger products_touch_updated_at
before update on products
for each row execute function touch_updated_at();

drop trigger if exists site_content_touch_updated_at on site_content;
create trigger site_content_touch_updated_at
before update on site_content
for each row execute function touch_updated_at();

-- Storage bucket for admin-uploaded product images (device upload). Public bucket, so
-- each file is readable at its public URL (/storage/v1/object/public/...); writes go
-- only through the server (service-role) upload endpoint. The size/type limits mirror
-- src/services/uploadService.ts (5 MB, raster images only — no SVG, which can carry script).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('product-images', 'product-images', true, 5242880,
        array['image/png','image/jpeg','image/webp','image/gif'])
on conflict (id) do update set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- No SELECT policy on storage.objects for this bucket on purpose: public URLs work
-- without one, and a policy would additionally let anyone LIST every file in it.
drop policy if exists "Public read product-images" on storage.objects;

-- To grant a user admin rights for the console:
--   update user_profiles set role = 'admin' where email = 'you@example.com';

-- ---------------------------------------------------------------------------
-- Orders (Square hosted checkout). When a shopper proceeds to checkout the
-- server snapshots the cart into a pending `orders` row + `order_items`, then
-- creates a Square Payment Link and stores its identifiers here. A Square
-- webhook (payment.updated, status COMPLETED) flips the order to 'paid' and the
-- cart is cleared. Money is stored in integer minor units (cents) to avoid
-- floating-point drift; `currency` is an ISO 4217 code (e.g. 'CAD').
-- ---------------------------------------------------------------------------
create table if not exists orders (
  id uuid primary key default gen_random_uuid(),
  cart_token uuid,
  status text not null default 'pending', -- pending | paid | failed | canceled
  currency text not null default 'CAD',
  subtotal_cents integer not null default 0,
  total_cents integer not null default 0,
  square_payment_link_id text,
  square_order_id text,
  square_payment_id text,
  checkout_url text,
  customer_email text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Human-friendly 6-digit reference a shopper can use to look up an order without
-- an account (guest lookup also requires the matching phone number). Optional
-- link to the logged-in buyer, plus the delivery details captured at checkout.
alter table orders add column if not exists purchase_id text;
alter table orders add column if not exists user_id uuid references auth.users(id) on delete set null;
alter table orders add column if not exists customer_first_name text;
alter table orders add column if not exists customer_last_name text;
alter table orders add column if not exists customer_pharmacy_name text;  -- optional business/pharmacy name
alter table orders add column if not exists customer_phone text;     -- '+1' + 10 digits
-- Legacy address field (deprecated — will be migrated to separate fields)
alter table orders add column if not exists customer_address text;
-- New address fields (Canadian)
alter table orders add column if not exists customer_street_number text;
alter table orders add column if not exists customer_street_name text;
alter table orders add column if not exists customer_city text;  -- e.g. 'Toronto'
alter table orders add column if not exists customer_province text;  -- e.g. 'ON', 'BC', 'AB'
alter table orders add column if not exists customer_postal_code text; -- e.g. 'M4S 3E6'
alter table orders add column if not exists stock_applied boolean not null default false;

-- Order editing (24h window) & refunds (48h window).
-- `uneditable` is an admin early-lock (settable only within the first 24h); it
-- blocks edits but never refunds. `payments` records every successful charge for
-- the order — the original plus any applied top-ups — as
-- [{ square_payment_id, amount_cents, refunded_cents }], so refunds can be issued
-- against the right payment(s) and never exceed what was charged.
alter table orders add column if not exists uneditable boolean not null default false;
-- Admin-set fulfillment marker surfaced to the customer ("Completed"). Purely a
-- status/communication flag — it does not change edit/refund eligibility.
alter table orders add column if not exists completed_at timestamptz;
alter table orders add column if not exists refunded_at timestamptz;
alter table orders add column if not exists amount_refunded_cents integer not null default 0;
alter table orders add column if not exists payments jsonb not null default '[]'::jsonb;
-- Tax amount (in cents) applied to the order. Calculated from subtotal_cents * (hst_percent / 100).
alter table orders add column if not exists tax_cents integer not null default 0;
-- HST percent applied to this order (e.g. 13 for 13%). Snapshot of the rate at order creation time.
alter table orders add column if not exists hst_percent numeric(5,2) not null default 13;
-- Canada Post shipping (chosen at checkout). shipping_cents is the pre-tax rate "base"
-- charged to the customer; HST is applied to (subtotal_cents + shipping_cents). The
-- service code/name identify the Canada Post product (e.g. DOM.EP "Expedited Parcel").
alter table orders add column if not exists shipping_cents integer not null default 0;
alter table orders add column if not exists shipping_service_code text;
alter table orders add column if not exists shipping_service_name text;
-- Per-line shipping breakdown snapshot: [{ "method": "canada_post"|"third_party",
-- "label": "Expedited Parcel"|"<product name>", "cents": N }]. One combined Canada Post
-- line plus one line per third-party-courier product; the sum equals shipping_cents.
alter table orders add column if not exists shipping_breakdown jsonb not null default '[]'::jsonb;
-- Canada Post tracking number (PIN) entered by admin at fulfillment; powers live
-- tracking on the order/profile pages. shipped_at stamps when it was first set.
alter table orders add column if not exists tracking_pin text;
alter table orders add column if not exists shipped_at timestamptz;

-- A staged edit that requires an extra payment. The new item set + stock changes
-- are applied only when its top-up payment completes (Square webhook). Edits that
-- net to zero or a refund are applied immediately and never create a row here.
create table if not exists order_edits (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders(id) on delete cascade,
  status text not null default 'pending', -- pending | applied | canceled
  delta_cents integer not null,           -- amount to charge (always > 0 here)
  new_items jsonb not null,               -- full desired item snapshot (order_items shape)
  square_order_id text,
  square_payment_id text,
  checkout_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists order_edits_order_id_idx on order_edits(order_id);
create index if not exists order_edits_square_order_id_idx on order_edits(square_order_id);

drop trigger if exists order_edits_touch_updated_at on order_edits;
create trigger order_edits_touch_updated_at
before update on order_edits
for each row execute function touch_updated_at();

create index if not exists orders_cart_token_idx on orders(cart_token);
create index if not exists orders_square_order_id_idx on orders(square_order_id);
create unique index if not exists orders_purchase_id_idx on orders(purchase_id);
create index if not exists orders_user_id_idx on orders(user_id);

create table if not exists order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders(id) on delete cascade,
  product_id bigint,
  variation_id bigint,
  product_name text not null,
  variation_label text,
  unit_price_cents integer not null,
  quantity integer not null,
  line_total_cents integer not null
);

create index if not exists order_items_order_id_idx on order_items(order_id);

drop trigger if exists orders_touch_updated_at on orders;
create trigger orders_touch_updated_at
before update on orders
for each row execute function touch_updated_at();

-- ---------------------------------------------------------------------------
-- Row Level Security. Every table is reachable through Supabase's public REST
-- API with the anon key (which ships to the browser in public/auth.js), so RLS
-- MUST be on for all of them. No policies are defined on purpose: with RLS on
-- and no policy, the anon and authenticated roles can neither read nor write,
-- while the server's service-role key (src/lib/supabase.ts) bypasses RLS. The
-- browser only talks to Supabase Auth, never to these tables, so nothing else
-- needs access. Without this, anyone could read every order/customer record or
-- set their own user_profiles.role to 'admin'. Idempotent; safe to re-run.
-- ---------------------------------------------------------------------------
alter table products enable row level security;
alter table site_content enable row level security;
alter table product_variations enable row level security;
alter table user_profiles enable row level security;
alter table cart_items enable row level security;
alter table orders enable row level security;
alter table order_items enable row level security;
alter table order_edits enable row level security;

-- ---------------------------------------------------------------------------
-- Rate limiting (src/services/rateLimitService.ts). Fixed-window counters shared
-- by every serverless instance. Keys are HMAC hashes (no raw IPs or phone
-- numbers are stored). Used to stop brute-forcing the guest order lookup
-- (6-digit Purchase ID + phone), which also authorizes guest edits/refunds.
-- ---------------------------------------------------------------------------
create table if not exists rate_limits (
  key text primary key,
  window_start timestamptz not null default now(),
  hits integer not null default 0
);

alter table rate_limits enable row level security;

-- ---------------------------------------------------------------------------
-- Setup-email outbox (src/services/setupEmailService.ts). One row per completed
-- order × product that has a setup email (queued when the admin presses
-- "Complete order", not at payment). The row is written *before* any send is tried,
-- so a send that fails (or a function that dies mid-way) is never lost: the cron
-- and the admin "Resend" button pick it up again.
--   status: pending   queued, not tried yet
--           sending   claimed by a worker (stale after 10 min → retried)
--           failed    last try failed; retried by the cron (see attempts)
--           sent      Brevo accepted it (message_id below)
--           delivered Brevo reported delivery to the recipient's mail server
--           bounced   Brevo reported a hard bounce / invalid / blocked address
--           canceled  not needed any more (order refunded / un-completed / product
--                     removed); re-queued if the order is completed again
-- ---------------------------------------------------------------------------
create table if not exists setup_email_sends (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders(id) on delete cascade,
  product_id bigint not null,
  product_name text not null default '',
  recipient text not null,
  status text not null default 'pending',
  attempts integer not null default 0,
  last_error text,
  message_id text,
  claimed_at timestamptz,
  sent_at timestamptz,
  delivered_at timestamptz,
  alerted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (order_id, product_id)
);
create index if not exists setup_email_sends_status_idx on setup_email_sends(status);
create index if not exists setup_email_sends_message_id_idx on setup_email_sends(message_id);

alter table setup_email_sends enable row level security;

-- Retry schedule. Vercel's Hobby cron only runs daily, so Supabase pg_cron calls
-- /api/cron/setup-emails every 10 minutes (retries + safety-net sweep). The cron
-- secret lives in Supabase Vault, not in the job text. Set up once (replace the
-- placeholders; never commit the real secret):
--
--   create extension if not exists pg_cron;
--   create extension if not exists pg_net;
--   select vault.create_secret('<CRON_SECRET>', 'pamca_cron_secret');
--   select cron.schedule('pamca-setup-emails', '*/10 * * * *', $job$
--     select net.http_get(
--       url := '<SITE_URL>/api/cron/setup-emails',
--       headers := jsonb_build_object('Authorization', 'Bearer ' ||
--         (select decrypted_secret from vault.decrypted_secrets where name = 'pamca_cron_secret')),
--       timeout_milliseconds := 60000
--     );
--   $job$);
--
-- Check it: select * from cron.job_run_details order by start_time desc limit 5;
--           select status_code, created from net._http_response order by created desc limit 5;

-- Atomically records one hit for `p_key` and returns the hit count in the current
-- window (starting a fresh window once the previous one has expired).
create or replace function rate_limit_hit(p_key text, p_window_seconds integer)
returns integer
language sql
set search_path = public
as $$
  insert into rate_limits as r (key, window_start, hits)
  values (p_key, now(), 1)
  on conflict (key) do update set
    hits = case
      when r.window_start <= now() - make_interval(secs => p_window_seconds) then 1
      else r.hits + 1
    end,
    window_start = case
      when r.window_start <= now() - make_interval(secs => p_window_seconds) then now()
      else r.window_start
    end
  returning hits;
$$;

-- Supabase exposes public functions over RPC to anon by default; this one is
-- server-only (otherwise anyone could inflate a victim's counter to lock them out).
revoke execute on function rate_limit_hit(text, integer) from public, anon, authenticated;
grant execute on function rate_limit_hit(text, integer) to service_role;

-- ---------------------------------------------------------------------------
-- Atomic stock adjustment (orderService.adjustProductStock). Locks the product row
-- (SELECT ... FOR UPDATE) so concurrent sales/restocks can't overwrite each other's
-- read-modify-write. Positive p_sold_delta sells (decrements), negative restocks.
-- Adjusts the matching per-combination entry in `variants` (keyed by the order
-- item's variation label) and recomputes `stock` as their sum; products without
-- variants adjust the base `stock`. Never goes below zero. Malformed variant
-- entries are dropped, mirroring asVariants() in src/lib/variants.ts.
-- ---------------------------------------------------------------------------
create or replace function adjust_product_stock(p_product_id bigint, p_variation_label text, p_sold_delta integer)
returns void
language plpgsql
set search_path = public
as $$
declare
  v_variants jsonb;
  v_key text := btrim(coalesce(p_variation_label, ''));
begin
  if coalesce(p_sold_delta, 0) = 0 then return; end if;

  select variants into v_variants from products where id = p_product_id for update;
  if not found then return; end if;

  if v_variants is null or jsonb_typeof(v_variants) <> 'array' or jsonb_array_length(v_variants) = 0 then
    update products set stock = greatest(0, coalesce(stock, 0) - p_sold_delta) where id = p_product_id;
    return;
  end if;

  with elems as (
    select ord, e->>'key' as k,
      case
        when jsonb_typeof(e->'stock') = 'number' then greatest(0, round((e->>'stock')::numeric))::int
        when jsonb_typeof(e->'stock') = 'string' and btrim(e->>'stock') ~ '^-?[0-9]+(\.[0-9]+)?$'
          then greatest(0, round(btrim(e->>'stock')::numeric))::int
        else 0
      end as cur
    from jsonb_array_elements(v_variants) with ordinality as t(e, ord)
    where jsonb_typeof(e->'key') = 'string' and e->>'key' <> ''
  ), updated as (
    select ord, k, case when k = v_key then greatest(0, cur - p_sold_delta) else cur end as s
    from elems
  )
  update products
  set variants = coalesce((select jsonb_agg(jsonb_build_object('key', k, 'stock', s) order by ord) from updated), '[]'::jsonb),
      stock = coalesce((select sum(s) from updated), 0)
  where id = p_product_id;
end;
$$;

revoke execute on function adjust_product_stock(bigint, text, integer) from public, anon, authenticated;
grant execute on function adjust_product_stock(bigint, text, integer) to service_role;

-- Short-lived per-order lock for money-moving actions (full refund, order edit) so a
-- double-click or two tabs can't refund twice. Claimed with a conditional update
-- (null or expired) and cleared when the action finishes; expiry covers crashes.
alter table orders add column if not exists money_lock_until timestamptz;
