(() => {
	const ajaxUrl = "/api/ajax";
	const API_HEADERS = { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" };
	// Remembers the nav button state across page loads (and tabs) so it doesn't
	// flicker "Profile" → "Admin" while the async auth check runs. Uses localStorage
	// so a freshly opened tab reflects the logged-in state immediately.
	const AUTH_CACHE_KEY = "pamca_auth";

	function getCachedAuthState() {
		try {
			return JSON.parse(
				localStorage.getItem(AUTH_CACHE_KEY) || sessionStorage.getItem(AUTH_CACHE_KEY) || "null",
			);
		} catch (_) { return null; }
	}

	function applyNavAuthState(state) {
		const btn = document.getElementById("nav-login-btn");
		if (!btn) return;
		if (state && state.isAdmin) {
			btn.textContent = "Admin";
			btn.dataset.mode = "admin";
			btn.classList.add("logged-in");
		} else if (state && state.loggedIn) {
			btn.textContent = "Profile";
			btn.dataset.mode = "profile";
			btn.classList.add("logged-in");
		} else {
			btn.textContent = "Profile";
			btn.dataset.mode = "guest";
			btn.classList.remove("logged-in");
		}
		// Keep the phone menu's copy of the button in sync.
		const mobile = document.getElementById("nav-profile-mobile");
		if (mobile) {
			mobile.textContent = btn.textContent;
			mobile.href = btn.dataset.mode === "admin" ? "/admin.html" : "/profile.html";
		}
	}

	// The header/footer partials are cached in localStorage so repeat page views can
	// render them instantly (each page paints the cached header inline, right after
	// #header-placeholder, before this script even loads). A fresh copy is always
	// fetched in the background and stored for the next page view.
	const PARTIAL_CACHE_PREFIX = "pamca_partial:";
	const partialRequests = {};

	function requestPartial(path) {
		if (!partialRequests[path]) {
			partialRequests[path] = fetch(path, { credentials: "same-origin" })
				.then((res) => (res.ok ? res.text() : null))
				.then((html) => {
					if (html != null) {
						try { localStorage.setItem(PARTIAL_CACHE_PREFIX + path, html); } catch (_) {}
					}
					return html;
				})
				.catch(() => null);
		}
		return partialRequests[path];
	}

	// Pages normally arrive with the header/footer already inlined (build step /
	// server render), so only fetch a partial whose placeholder is still empty.
	for (const [sel, path] of [["#header-placeholder", "/partials/header.html"], ["#footer-placeholder", "/partials/footer.html"]]) {
		const el = document.querySelector(sel);
		if (el && !el.childElementCount) requestPartial(path);
	}

	async function loadPartial(selector, path) {
		const el = document.querySelector(selector);
		if (!el) return;
		// Already painted from the cache by the page's inline snippet.
		if (el.childElementCount) return;
		let html = null;
		try { html = localStorage.getItem(PARTIAL_CACHE_PREFIX + path); } catch (_) {}
		if (html == null) html = await requestPartial(path);
		if (html != null) el.innerHTML = html;
	}

	// The navbar is fixed directly below the announcement bar, whose height varies
	// (it wraps to several lines on phones), so publish its real height to CSS.
	function trackAnnouncementHeight() {
		const bar = document.querySelector(".announcement-bar");
		if (!bar) return;
		const update = () => document.documentElement.style.setProperty("--pamca-announce-h", `${bar.offsetHeight}px`);
		update();
		if (window.ResizeObserver) new ResizeObserver(update).observe(bar);
	}

	function initNavbar() {
		trackAnnouncementHeight();
		const mobileMenu = document.getElementById("mobile-menu");
		const navMenu = document.getElementById("nav-menu");
		const navClose = document.getElementById("nav-close");
		const navCart = document.getElementById("nav-cart");
		const cartModal = document.getElementById("cart-modal");

		// Phones: slide the announcement bar away once the page is scrolled (CSS in
		// shared-styles.css, ≤768px only), so the fixed header takes a single row.
		const root = document.documentElement;
		const onScroll = () => root.classList.toggle("pamca-scrolled", window.scrollY > 40);
		onScroll();
		window.addEventListener("scroll", onScroll, { passive: true });

		// Space/Enter activate the div-based toggle and cart, like real buttons.
		const pressable = (el) => el && el.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") { e.preventDefault(); el.click(); }
		});
		pressable(mobileMenu);
		pressable(navCart);

		const setMenu = (open) => {
			if (!mobileMenu || !navMenu) return;
			mobileMenu.classList.toggle("active", open);
			navMenu.classList.toggle("active", open);
			mobileMenu.setAttribute("aria-expanded", String(open));
			root.classList.toggle("pamca-menu-open", open);
		};

		if (mobileMenu && navMenu) {
			mobileMenu.addEventListener("click", () => setMenu(!navMenu.classList.contains("active")));
			// Tap outside the drawer (on the dimmed page) or press Escape to close it.
			document.addEventListener("click", (e) => {
				if (navMenu.classList.contains("active") && !navMenu.contains(e.target) && !mobileMenu.contains(e.target)) setMenu(false);
			});
			document.addEventListener("keydown", (e) => {
				if (e.key === "Escape" && navMenu.classList.contains("active")) setMenu(false);
			});
		}

		if (navClose) navClose.addEventListener("click", () => setMenu(false));

		// Phone menu "Profile" entry mirrors the header's Profile button (hidden on
		// phones): sign-in modal for guests, profile/admin page when signed in.
		const profileLink = document.getElementById("nav-profile-mobile");
		const navLoginBtn = document.getElementById("nav-login-btn");
		if (profileLink && navLoginBtn) {
			profileLink.addEventListener("click", (e) => {
				e.preventDefault();
				setMenu(false);
				navLoginBtn.click();
			});
		}

		if (navCart && cartModal) {
			navCart.addEventListener("click", () => {
				cartModal.classList.toggle("active");
			});
		}

		document.querySelectorAll("[data-close-cart='1']").forEach((btn) => {
			btn.addEventListener("click", () => {
				if (cartModal) cartModal.classList.remove("active");
			});
		});
	}

	async function postAjax(payload) {
		const body = new URLSearchParams(payload);
		const res = await fetch(ajaxUrl, {
			method: "POST",
			credentials: "same-origin",
			headers: API_HEADERS,
			body: body.toString(),
		});
		return res.json();
	}

	// Last HST rate the server reported, kept so the optimistic quantity-change
	// recompute (recomputeCartLocally) can re-derive the tax before the next sync.
	let cartHstPercent = 13;

	// The last known cart item count, remembered across page views. Lets a visitor
	// whose cart is empty skip the /api/cart/get round trip on every page (the
	// drawer's built-in markup already shows an empty cart). Unknown (first visit)
	// or non-zero still fetches, which also corrects a stale count — e.g. after a
	// paid order the server clears the cart and the next fetch reports 0.
	const CART_COUNT_KEY = "pamca_cart_count";
	function rememberCartCount(count) {
		try { localStorage.setItem(CART_COUNT_KEY, String(Math.max(0, Number(count) || 0))); } catch (_) {}
	}
	function cartMayHaveItems() {
		try { return localStorage.getItem(CART_COUNT_KEY) !== "0"; } catch (_) { return true; }
	}

	function applyCartData(data) {
		if (!data) return;
		const items = document.getElementById("cart-items");
		if (items && typeof data.html === "string") items.innerHTML = data.html;

		const badge = document.getElementById("cart-badge");
		if (badge) badge.textContent = String(data.count ?? 0);
		rememberCartCount(data.count ?? 0);

		if (data.hst_percent != null) {
			cartHstPercent = Number(data.hst_percent) || 0;
			const rate = document.querySelector(".cart-hst-rate");
			if (rate) rate.textContent = String(data.hst_percent);
		}

		const subtotal = document.querySelector(".cart-subtotal-amount");
		if (subtotal && data.subtotal_html != null) subtotal.innerHTML = data.subtotal_html;
		const tax = document.querySelector(".cart-tax-amount");
		if (tax && data.tax_html != null) tax.innerHTML = data.tax_html;
		const total = document.querySelector(".cart-total-amount");
		if (total) total.innerHTML = data.total_html ?? "$0.00";
	}

	async function refreshCart() {
		const res = await fetch("/api/cart/get", { credentials: "same-origin" });
		if (!res.ok) return;
		const json = await res.json();
		if (!json?.success || !json.data) return;
		applyCartData(json.data);
	}

	function openCart() {
		const cartModal = document.getElementById("cart-modal");
		if (cartModal) cartModal.classList.add("active");
	}

	// Adds a product to the cart. `options` is an array of { label, value } for
	// the selected dropdown choices; the server recomputes the price. Returns true
	// on success and updates the mini-cart in place.
	async function addToCart({ slug, quantity, options }) {
		if (!slug) return false;
		const res = await postAjax({
			action: "pamca_add_to_cart",
			slug: slug,
			quantity: String(Math.max(1, parseInt(quantity, 10) || 1)),
			options: JSON.stringify(Array.isArray(options) ? options : []),
			security: "stateless",
		});
		if (res?.success && res.data) {
			applyCartData(res.data);
			return true;
		}
		return false;
	}

	function showCartNotice(text) {
		const content = document.querySelector("#cart-modal .cart-content");
		if (!content) { window.alert(text); return; }
		let notice = content.querySelector(".cart-notice");
		if (!notice) {
			notice = document.createElement("div");
			notice.className = "cart-notice";
			notice.style.cssText = "margin:12px 16px;padding:10px 12px;border-radius:8px;background:#f8d7da;color:#721c24;font-size:0.9rem;";
			const footer = content.querySelector(".cart-footer");
			content.insertBefore(notice, footer);
		}
		notice.textContent = text;
	}

	// Returns an { Authorization } header for the current session, or null when
	// the shopper isn't signed in.
	function getAuthHeader() {
		try {
			const s = window.getSession && window.getSession();
			return s && s.access_token ? { Authorization: "Bearer " + s.access_token } : null;
		} catch (_) {
			return null;
		}
	}

	function escapeHtml(value) {
		return String(value == null ? "" : value)
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;")
			.replaceAll('"', "&quot;")
			.replaceAll("'", "&#039;");
	}

	function fieldValue(id) {
		const el = document.getElementById(id);
		return el ? el.value.trim() : "";
	}
	function setFieldValue(id, value) {
		const el = document.getElementById(id);
		if (el) el.value = value == null ? "" : value;
	}

	function setCheckoutMessage(text, kind) {
		const box = document.getElementById("checkout-message");
		if (!box) return;
		box.textContent = text || "";
		box.className = "auth-message" + (text ? " " + (kind || "error") : "");
	}

	function closeCheckoutModal() {
		const modal = document.getElementById("checkout-modal");
		if (modal) modal.classList.remove("active");
		document.body.classList.remove("modal-open");
	}

	// ---- Delivery method (Canada Post rates) ---------------------------------
	// After a valid postal code is entered we quote shipping options from the
	// server and let the shopper pick one; the chosen service code is sent with the
	// checkout request (the server re-quotes it, so the price can't be tampered with).
	let shippingRates = [];
	let selectedShippingCode = null;
	let shippingReqToken = 0;
	// Postal code (normalized) we last requested a quote for, so re-triggers on the
	// same code (e.g. blurring the field after it already loaded) don't reload the rates.
	let lastShippingPostal = null;
	// Third-party-courier flat lines for the cart, and whether the cart has any Canada
	// Post items (i.e. a Canada Post service must be chosen).
	let thirdPartyLines = [];
	let hasCanadaPostItems = false;
	// Names of the items shipping by Canada Post — shown so the shopper knows which
	// items the selected Canada Post service covers.
	let canadaPostItemNames = [];
	// "ship" (Canada Post, needs an address) or "pickup" (in-store, no address/charge).
	let deliveryMethod = "ship";

	function getDeliveryMethod() {
		const checked = document.querySelector('input[name="delivery-method"]:checked');
		return checked ? checked.value : "ship";
	}

	// Reveals the address + shipping sections for "ship" and hides them for "pickup"
	// (showing the pickup note instead). Called on open and whenever the choice changes.
	function applyDeliveryMethod() {
		deliveryMethod = getDeliveryMethod();
		const isPickup = deliveryMethod === "pickup";
		const address = document.getElementById("checkout-address");
		const shipping = document.getElementById("checkout-shipping");
		const pickupNote = document.getElementById("checkout-pickup-note");
		if (address) address.style.display = isPickup ? "none" : "";
		if (pickupNote) pickupNote.style.display = isPickup ? "" : "none";
		if (isPickup) {
			shippingRates = [];
			selectedShippingCode = null;
			// Invalidate any in-flight quote (from typing the postal code) so a late
			// response can't re-render and re-show the shipping picker. Clear the last
			// quoted postal so switching back to shipping re-quotes.
			shippingReqToken++;
			lastShippingPostal = null;
			thirdPartyLines = [];
			hasCanadaPostItems = false;
			canadaPostItemNames = [];
			if (shipping) shipping.style.display = "none";
			const host = document.getElementById("checkout-shipping-options");
			if (host) host.innerHTML = "";
		} else {
			loadShippingRates();
		}
	}

	function resetShippingOptions() {
		shippingRates = [];
		selectedShippingCode = null;
		lastShippingPostal = null;
		thirdPartyLines = [];
		hasCanadaPostItems = false;
		canadaPostItemNames = [];
		const wrap = document.getElementById("checkout-shipping");
		const host = document.getElementById("checkout-shipping-options");
		if (host) host.innerHTML = "";
		if (wrap) wrap.style.display = "none";
	}

	function renderShippingOptions() {
		const wrap = document.getElementById("checkout-shipping");
		const host = document.getElementById("checkout-shipping-options");
		if (!wrap || !host) return;
		// Canada Post service choices (radios) for the Canada Post items…
		let html = shippingRates
			.map((r) => {
				const price = Number(r.priceCents) > 0 ? formatMoney(Number(r.priceCents) / 100) : "Free";
				const days = Number(r.transitDays) || 0;
				const eta = days ? ` · ${days} business day${days === 1 ? "" : "s"}` : "";
				const checked = r.serviceCode === selectedShippingCode ? "checked" : "";
				return `<label class="shipping-option">
					<input type="radio" name="checkout-shipping-method" value="${escapeHtml(r.serviceCode)}" ${checked} />
					<span class="shipping-option-name">${escapeHtml(r.serviceName)}${eta}</span>
					<span class="shipping-option-price">${escapeHtml(price)}</span>
				</label>`;
			})
			.join("");
		// Canada Post item card(s) — same card style as the third-party lines below, so
		// the shopper clearly sees which items the selected Canada Post service covers.
		if (shippingRates.length && canadaPostItemNames.length) {
			html += canadaPostItemNames
				.map((name) => `<div class="shipping-option shipping-option-fixed">
					<span class="shipping-option-name">Canada Post — ${escapeHtml(name)}</span>
				</div>`)
				.join("");
		}
		// …plus the fixed third-party-courier flat fees (not selectable — always applied).
		if (thirdPartyLines.length) {
			html += thirdPartyLines
				.map((l) => `<div class="shipping-option shipping-option-fixed">
					<span class="shipping-option-name">Third-Party Courier — ${escapeHtml(l.label)}</span>
					<span class="shipping-option-price">${escapeHtml(formatMoney((Number(l.cents) || 0) / 100))}</span>
				</div>`)
				.join("");
		}
		host.innerHTML = html;
		wrap.style.display = "";
		host.querySelectorAll("input[name='checkout-shipping-method']").forEach((input) => {
			input.addEventListener("change", () => { selectedShippingCode = input.value; });
		});
	}

	async function loadShippingRates() {
		// No shipping quote for in-store pickup — never reveal the shipping picker.
		if (getDeliveryMethod() === "pickup") return;
		const postal = fieldValue("checkout-postal-code");
		const wrap = document.getElementById("checkout-shipping");
		const host = document.getElementById("checkout-shipping-options");
		if (!/^[A-Za-z]\d[A-Za-z]\s?\d[A-Za-z]\d$/.test(postal)) { resetShippingOptions(); return; }
		// Skip if we already quoted (or are quoting) this exact postal code — this is
		// what stops a blur after typing from reloading the same three options.
		const normalizedPostal = postal.replace(/\s/g, "").toUpperCase();
		if (normalizedPostal === lastShippingPostal) return;
		lastShippingPostal = normalizedPostal;
		const token = ++shippingReqToken;
		if (wrap) wrap.style.display = "";
		if (host) host.innerHTML = `<div class="shipping-loading">Calculating shipping…</div>`;
		try {
			const res = await fetch("/api/checkout/rates", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ postalCode: postal }),
			});
			const json = await res.json().catch(() => ({}));
			if (token !== shippingReqToken) return; // a newer request superseded this one
			const data = (json && json.data) || {};
			const rates = data.rates || [];
			const thirdParty = data.thirdParty || [];
			// A cart with only third-party items has no Canada Post rates but still has
			// courier fees to show — that's valid, not an error.
			if (!res.ok || (!rates.length && !thirdParty.length)) {
				shippingRates = [];
				selectedShippingCode = null;
				thirdPartyLines = [];
				hasCanadaPostItems = false;
				canadaPostItemNames = [];
				lastShippingPostal = null; // let the shopper retry the same code
				if (host) host.innerHTML = `<div class="shipping-error">${escapeHtml((json && json.message) || "Couldn't get shipping rates — please check your postal code.")}</div>`;
				return;
			}
			shippingRates = rates;
			thirdPartyLines = thirdParty;
			canadaPostItemNames = data.canadaPostItems || [];
			hasCanadaPostItems = !!data.hasCanadaPost && rates.length > 0;
			selectedShippingCode = rates.length ? rates[0].serviceCode : null; // default to the cheapest CP option
			renderShippingOptions();
		} catch (_) {
			if (token !== shippingReqToken) return;
			lastShippingPostal = null; // let the shopper retry the same code
			if (host) host.innerHTML = `<div class="shipping-error">Couldn't get shipping rates — please try again.</div>`;
		}
	}

	// Pre-fills the checkout form from the signed-in shopper's saved profile and
	// reveals the "save details" toggle. For guests it just clears the toggle.
	async function prefillCheckoutFromProfile() {
		const saveRow = document.getElementById("checkout-save-row");
		const saveBox = document.getElementById("checkout-save");
		if (saveBox) saveBox.checked = false;
		const auth = getAuthHeader();
		if (!auth) {
			if (saveRow) saveRow.style.display = "none";
			return;
		}
		if (saveRow) saveRow.style.display = "flex";
		try {
			const res = await fetch("/api/profile", { headers: auth });
			if (!res.ok) return;
			const json = await res.json();
			const p = json && json.data && json.data.profile;
			if (!p) return;
			setFieldValue("checkout-first", p.firstName);
			setFieldValue("checkout-last", p.lastName);
			setFieldValue("checkout-pharmacy", p.pharmacyName);
			setFieldValue("checkout-email", p.email);
			setFieldValue("checkout-street-number", p.streetNumber);
			setFieldValue("checkout-street-name", p.streetName);
			setFieldValue("checkout-city", p.city);
			setFieldValue("checkout-province", p.province);
			setFieldValue("checkout-postal-code", p.postalCode);
			setFieldValue("checkout-phone", (p.phone || "").replace(/^\+1/, ""));
			// Reformat/resync the prefilled values so they display formatted, and the
			// custom province dropdown reflects the chosen province.
			attachPhoneFormatter(document.getElementById("checkout-phone"));
			attachPostalFormatter(document.getElementById("checkout-postal-code"));
			document.getElementById("checkout-province")?.dispatchEvent(new Event("change"));
		} catch (_) {}
	}

	// Opens the delivery-details pop-up. The actual Square redirect happens when the
	// shopper submits the form (see submitCheckout).
	async function openCheckoutModal() {
		const modal = document.getElementById("checkout-modal");
		if (!modal) return;
		const cartModal = document.getElementById("cart-modal");
		if (cartModal) cartModal.classList.remove("active");
		// Make sure debounced quantity changes have reached the server before we
		// snapshot the cart for checkout.
		await flushPendingQty();
		setCheckoutMessage("");
		resetShippingOptions();
		await prefillCheckoutFromProfile();
		modal.classList.add("active");
		// Lock background scroll so the wheel only scrolls the modal, not the page behind.
		document.body.classList.add("modal-open");
		const first = document.getElementById("checkout-first");
		if (first) first.focus();
		// Default to shipping each time the modal opens, then reveal the matching fields.
		// (applyDeliveryMethod quotes shipping for the "ship" default.)
		const shipRadio = document.querySelector('input[name="delivery-method"][value="ship"]');
		if (shipRadio) shipRadio.checked = true;
		applyDeliveryMethod();
	}

	// Validates the delivery details, asks the server to create a Square hosted
	// checkout for the current cart, and redirects there.
	async function submitCheckout(e) {
		e.preventDefault();
		const submit = document.getElementById("checkout-submit");
		const isPickup = getDeliveryMethod() === "pickup";
		const payload = {
			firstName: fieldValue("checkout-first"),
			lastName: fieldValue("checkout-last"),
			pharmacyName: fieldValue("checkout-pharmacy"),
			email: fieldValue("checkout-email"),
			phone: fieldValue("checkout-phone"),
			deliveryMethod: isPickup ? "pickup" : "ship",
		};
		if (!payload.firstName || !payload.lastName || !payload.email) {
			setCheckoutMessage("Please fill in your name and email.");
			return;
		}
		if (!payload.pharmacyName) {
			setCheckoutMessage("Please enter your pharmacy name.");
			return;
		}
		if (payload.phone.replace(/\D/g, "").length !== 10) {
			setCheckoutMessage("Enter a valid 10-digit Canadian phone number.");
			return;
		}
		if (!isPickup) {
			// Shipping needs a full address + a chosen Canada Post service.
			payload.streetNumber = fieldValue("checkout-street-number");
			payload.streetName = fieldValue("checkout-street-name");
			payload.city = fieldValue("checkout-city");
			payload.province = fieldValue("checkout-province");
			payload.postalCode = fieldValue("checkout-postal-code");
			if (!payload.streetNumber || !payload.streetName || !payload.city || !payload.province || !payload.postalCode) {
				setCheckoutMessage("Please fill in your full delivery address.");
				return;
			}
			// A Canada Post service must be chosen only when the cart has Canada Post
			// items; an all-third-party cart has fixed courier fees and no choice.
			if (hasCanadaPostItems && !selectedShippingCode) {
				setCheckoutMessage("Please choose a shipping method.");
				loadShippingRates();
				return;
			}
			if (selectedShippingCode) payload.shippingServiceCode = selectedShippingCode;
		}

		const auth = getAuthHeader();
		const saveBox = document.getElementById("checkout-save");
		// Only persist the address to the profile for shipping — pickup collects none.
		if (!isPickup && auth && saveBox && saveBox.checked) payload.saveProfile = true;

		const original = submit ? submit.textContent : "";
		if (submit) { submit.disabled = true; submit.textContent = "Redirecting…"; }
		setCheckoutMessage("");
		try {
			const res = await fetch("/api/checkout/create", {
				method: "POST",
				credentials: "same-origin",
				headers: Object.assign({ "Content-Type": "application/json" }, auth || {}),
				body: JSON.stringify(payload),
			});
			const json = await res.json().catch(() => ({}));
			if (res.ok && json?.success && json.data?.url) {
				window.location.href = json.data.url;
				return;
			}
			setCheckoutMessage((json && json.message) || "Checkout is unavailable right now. Please try again.");
		} catch (_) {
			setCheckoutMessage("Checkout is unavailable right now. Please try again.");
		} finally {
			if (submit) { submit.disabled = false; submit.textContent = original; }
		}
	}

	function wireCheckoutModal() {
		const form = document.getElementById("checkout-form");
		if (form) form.addEventListener("submit", submitCheckout);
		document.querySelectorAll("[data-close-checkout='1']").forEach((el) => {
			el.addEventListener("click", closeCheckoutModal);
		});
		// Switch between shipping and in-store pickup.
		document.querySelectorAll('input[name="delivery-method"]').forEach((radio) => {
			radio.addEventListener("change", applyDeliveryMethod);
		});
		// Re-quote shipping when the postal code changes (debounced on input + on blur).
		const postal = document.getElementById("checkout-postal-code");
		if (postal) {
			let debounce;
			postal.addEventListener("input", () => { clearTimeout(debounce); debounce = setTimeout(loadShippingRates, 500); });
			postal.addEventListener("blur", loadShippingRates);
		}
	}

	// ---- Live phone formatting -----------------------------------------------
	// Formats a phone field as (XXX) XXX-XXXX while typing. Purely cosmetic — the
	// server strips non-digits, so the stored value is unaffected. Exposed so pages
	// with their own phone inputs (profile) can opt in.
	function formatPhoneValue(raw) {
		const d = String(raw || "").replace(/\D/g, "").slice(0, 10);
		if (d.length === 0) return "";
		if (d.length < 4) return "(" + d;
		if (d.length < 7) return "(" + d.slice(0, 3) + ") " + d.slice(3);
		return "(" + d.slice(0, 3) + ") " + d.slice(3, 6) + "-" + d.slice(6);
	}

	function attachPhoneFormatter(input) {
		if (!input) return;
		// Always (re)format the current value — this is what makes a *prefilled* value
		// (profile/checkout prefill) display formatted, not just live typing. The input
		// listener is wired only once so re-calling this is safe.
		input.value = formatPhoneValue(input.value);
		if (input._phoneFormatted) return;
		input._phoneFormatted = true;
		input.addEventListener("input", () => { input.value = formatPhoneValue(input.value); });
	}

	// ---- Live Canadian postal-code formatting --------------------------------
	// Upper-cases and inserts the space so the field always reads "A1A 1A1" while
	// typing. Cosmetic only (the value is validated server-side); keeps at most
	// 6 alphanumerics. Exposed for pages with their own postal inputs (profile).
	function formatPostalValue(raw) {
		const s = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
		return s.length > 3 ? s.slice(0, 3) + " " + s.slice(3) : s;
	}

	function attachPostalFormatter(input) {
		if (!input) return;
		input.value = formatPostalValue(input.value); // (re)format prefilled value too
		if (input._postalFormatted) return;
		input._postalFormatted = true;
		input.addEventListener("input", () => { input.value = formatPostalValue(input.value); });
	}

	// ---- Custom styled dropdown ----------------------------------------------
	// Native <select> option lists can't be styled, so we build a custom menu that
	// mirrors the real <select> (which stays in the DOM, hidden, to carry the value
	// and submit with the form). Progressive enhancement: until this runs, the native
	// select is fully usable. Re-syncs when the underlying select fires "change", so
	// programmatic prefill (profile/checkout) updates the visible label too.
	function enhanceSelect(select) {
		if (!select || select._enhanced) return;
		select._enhanced = true;

		const wrap = document.createElement("div");
		wrap.className = "c-select";

		const trigger = document.createElement("button");
		trigger.type = "button";
		trigger.className = "c-select-trigger";
		trigger.setAttribute("aria-haspopup", "listbox");
		trigger.setAttribute("aria-expanded", "false");
		const valueEl = document.createElement("span");
		valueEl.className = "c-select-value";
		trigger.appendChild(valueEl);
		trigger.insertAdjacentHTML(
			"beforeend",
			'<svg class="c-select-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>',
		);

		const menu = document.createElement("ul");
		menu.className = "c-select-menu";
		menu.setAttribute("role", "listbox");

		Array.from(select.options).forEach((opt) => {
			const li = document.createElement("li");
			li.className = "c-select-option" + (opt.value === "" ? " is-placeholder" : "");
			li.setAttribute("role", "option");
			li.dataset.value = opt.value;
			li.textContent = opt.textContent;
			li.addEventListener("click", () => {
				select.value = opt.value;
				select.dispatchEvent(new Event("change", { bubbles: true }));
				close();
				trigger.focus();
			});
			menu.appendChild(li);
		});

		function syncFromSelect() {
			const sel = select.options[select.selectedIndex] || select.options[0];
			const isPlaceholder = !sel || sel.value === "";
			valueEl.textContent = sel ? sel.textContent : "";
			wrap.classList.toggle("is-placeholder", isPlaceholder);
			menu.querySelectorAll(".c-select-option").forEach((li) => {
				const on = li.dataset.value === select.value;
				li.classList.toggle("is-selected", on);
				li.setAttribute("aria-selected", on ? "true" : "false");
			});
		}

		function open() {
			wrap.classList.add("is-open");
			trigger.setAttribute("aria-expanded", "true");
			const sel = menu.querySelector(".c-select-option.is-selected");
			if (sel) sel.scrollIntoView({ block: "nearest" });
			document.addEventListener("click", onDocClick, true);
			document.addEventListener("keydown", onKey, true);
		}
		function close() {
			wrap.classList.remove("is-open");
			trigger.setAttribute("aria-expanded", "false");
			document.removeEventListener("click", onDocClick, true);
			document.removeEventListener("keydown", onKey, true);
		}
		function onDocClick(e) { if (!wrap.contains(e.target)) close(); }
		function onKey(e) {
			const opts = Array.from(menu.querySelectorAll(".c-select-option"));
			const cur = opts.findIndex((li) => li.dataset.value === select.value);
			if (e.key === "Escape") { close(); trigger.focus(); }
			else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
				e.preventDefault();
				const next = e.key === "ArrowDown" ? Math.min(opts.length - 1, cur + 1) : Math.max(0, cur - 1);
				const li = opts[next];
				if (li) { select.value = li.dataset.value; syncFromSelect(); li.scrollIntoView({ block: "nearest" }); }
			} else if (e.key === "Enter" || e.key === " ") {
				e.preventDefault(); close(); trigger.focus();
			}
		}

		trigger.addEventListener("click", (e) => {
			e.preventDefault();
			wrap.classList.contains("is-open") ? close() : open();
		});
		select.addEventListener("change", syncFromSelect);

		select.parentNode.insertBefore(wrap, select.nextSibling);
		wrap.appendChild(trigger);
		wrap.appendChild(menu);
		select.classList.add("c-select-native"); // visually hide the native control
		syncFromSelect();
	}

	// ---- Refund confirmation card --------------------------------------------
	// Shared by the profile order list and the order detail page. `opts`:
	//   { creds, headers, purchaseId?, onDone? }
	// creds/headers address the order (owner: {orderId}+Bearer; guest: {purchaseId,phone}).
	let refundCtx = null;

	function closeRefundModal() {
		const modal = document.getElementById("refund-modal");
		if (modal) modal.classList.remove("active");
		refundCtx = null;
	}

	function openRefundConfirm(opts) {
		const modal = document.getElementById("refund-modal");
		if (!modal || !opts) return;
		refundCtx = opts;
		const sub = document.getElementById("refund-modal-sub");
		if (sub) {
			sub.textContent = opts.purchaseId
				? `This refunds order #${opts.purchaseId} in full back to your card and cancels it. This can't be undone.`
				: "This refunds the full amount back to your card and cancels the order. This can't be undone.";
		}
		const msg = document.getElementById("refund-modal-message");
		if (msg) { msg.textContent = ""; msg.className = "auth-message"; }
		const btn = document.getElementById("refund-confirm-btn");
		if (btn) { btn.disabled = false; btn.textContent = "Yes, refund my order"; }
		modal.classList.add("active");
	}

	async function performRefund() {
		if (!refundCtx) return;
		const btn = document.getElementById("refund-confirm-btn");
		const msg = document.getElementById("refund-modal-message");
		const setMsg = (t, kind) => { if (msg) { msg.textContent = t || ""; msg.className = "auth-message" + (t ? " " + (kind || "error") : ""); } };
		if (btn) { btn.disabled = true; btn.textContent = "Refunding…"; }
		setMsg("");
		try {
			const res = await fetch("/api/orders/refund", {
				method: "POST",
				credentials: "same-origin",
				headers: Object.assign({ "Content-Type": "application/json" }, refundCtx.headers || {}),
				body: JSON.stringify(refundCtx.creds || {}),
			});
			const json = await res.json().catch(() => ({}));
			if (res.ok && json.success && json.data) {
				const cents = Number(json.data.refundedCents) || 0;
				setMsg(`Refunded ${formatMoney(cents / 100)} to your card.`, "success");
				const onDone = refundCtx.onDone;
				setTimeout(() => { closeRefundModal(); if (typeof onDone === "function") onDone(); }, 1300);
				return;
			}
			setMsg((json && json.message) || "Could not refund this order.");
			if (btn) { btn.disabled = false; btn.textContent = "Yes, refund my order"; }
		} catch (_) {
			setMsg("Could not refund this order. Please try again.");
			if (btn) { btn.disabled = false; btn.textContent = "Yes, refund my order"; }
		}
	}

	function wireRefundModal() {
		document.querySelectorAll("[data-close-refund='1']").forEach((el) => el.addEventListener("click", closeRefundModal));
		const btn = document.getElementById("refund-confirm-btn");
		if (btn) btn.addEventListener("click", performRefund);
		// Format the +1 phone fields that live in the injected header (checkout +
		// guest lookup). Page-local fields opt in via window.pamcaFormatPhone.
		["checkout-phone", "purchase-phone-input"].forEach((id) => attachPhoneFormatter(document.getElementById(id)));
		// Auto-format the checkout postal code (A1A 1A1). Profile opts in itself.
		attachPostalFormatter(document.getElementById("checkout-postal-code"));
		// Replace the native province <select> with the styled custom dropdown.
		enhanceSelect(document.getElementById("checkout-province"));
	}

	// Renders an order summary card (shared by the profile page and guest lookup).
	// Edit/Refund buttons appear only when the server says the order still qualifies.
	function renderOrderCard(order) {
		if (!order) return "";
		const money = (cents) => formatMoney((Number(cents) || 0) / 100);
		const status = String(order.status || "pending").toLowerCase();
		const created = order.created_at ? new Date(order.created_at).toLocaleDateString() : "";
		const lines = (order.items || [])
			.map((it) => {
				const variant = it.variation_label
					? `<span class="order-line-variant"> — ${escapeHtml(it.variation_label)}</span>`
					: "";
				return `<li><span class="order-line-name">${Number(it.quantity) || 0} × ${escapeHtml(it.product_name)}${variant}</span><span>${money(it.line_total_cents)}</span></li>`;
			})
			.join("");
		const refunded = Number(order.amount_refunded_cents) > 0
			? `<div class="order-refunded">${money(order.amount_refunded_cents)} refunded</div>`
			: "";
		// Shipping row(s): a per-line breakdown when present (Canada Post combined +
		// each third-party item), else a single row when shipping was charged.
		const shipMethodName = (m) => (m === "third_party" ? "Third-Party Courier" : "Canada Post");
		const shipBreakdown = Array.isArray(order.shipping_breakdown) ? order.shipping_breakdown : [];
		const shippingRow = shipBreakdown.length
			? `<div class="order-tax-row"><span>Shipping</span><span>${money(order.shipping_cents)}</span></div>` +
				shipBreakdown.map((l) => `<div class="order-ship-line"><span>${shipMethodName(l.method)} — ${escapeHtml(l.label)}</span><span>${money(l.cents)}</span></div>`).join("")
			: (Number(order.shipping_cents) > 0
				? `<div class="order-tax-row"><span>Shipping${order.shipping_service_name ? ` (${escapeHtml(order.shipping_service_name)})` : ""}</span><span>${money(order.shipping_cents)}</span></div>`
				: "");
		// Tax breakdown row (only for orders that actually carry HST; older pre-tax
		// orders have tax_cents = 0 and just show their single total).
		const taxRow = Number(order.tax_cents) > 0
			? `<div class="order-tax-row"><span>HST (${Number(order.hst_percent) || 0}%)</span><span>${money(order.tax_cents)}</span></div>`
			: "";
		// Tracking number (live status/timeline is shown on the order page).
		const trackingRow = order.tracking_pin
			? `<div class="order-tracking-row"><span>Tracking</span><span class="order-tracking-pin">${escapeHtml(order.tracking_pin)}</span></div>`
			: "";
		const completedPill = order.completed_at
			? `<span class="order-status order-status-completed">completed</span>`
			: "";
		const actions = [];
		if (order.editable) actions.push(`<button type="button" class="order-edit-btn" data-order-id="${escapeHtml(order.id)}">Edit order</button>`);
		if (order.refundable) actions.push(`<button type="button" class="order-refund-btn" data-order-id="${escapeHtml(order.id)}">Refund</button>`);
		const actionsHtml = actions.length ? `<div class="order-actions-row">${actions.join("")}</div>` : "";
		return `
			<div class="order-card" data-order-id="${escapeHtml(order.id)}">
				<div class="order-card-head">
					<span class="order-pid">#${escapeHtml(order.purchase_id || "")}</span>
					<span class="order-card-pills">${completedPill}<span class="order-status order-status-${escapeHtml(status)}">${escapeHtml(status)}</span></span>
				</div>
				<div class="order-meta">${escapeHtml(created)} · Total ${money(order.total_cents)}</div>
				${refunded}
				<ul class="order-lines">${lines}</ul>
					${shippingRow}
					${taxRow}
				${trackingRow}
				${actionsHtml}
			</div>`;
	}

	// One-time banner shown when Square returns the shopper after payment. When a
	// Purchase ID is present we surface it so guests can save it to track the order.
	function maybeShowOrderStatus() {
		const params = new URLSearchParams(window.location.search);
		const order = params.get("order");
		if (order !== "success" && order !== "edit-success") return;
		const pid = (params.get("pid") || "").trim();
		let text;
		if (order === "edit-success") {
			text = pid
				? `Thank you! Your additional payment was received and order ${pid} has been updated.`
				: "Thank you! Your additional payment was received and your order has been updated.";
		} else {
			text = pid
				? `Thank you! Your payment was received. Your Purchase ID is ${pid} — keep it to track your order.`
				: "Thank you! Your payment was received and your order is confirmed.";
		}
		const bar = document.createElement("div");
		bar.textContent = text;
		bar.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:9999;background:#d4edda;color:#155724;padding:14px;text-align:center;font-weight:600;box-shadow:0 2px 8px rgba(0,0,0,0.15);";
		document.body.appendChild(bar);
		setTimeout(() => bar.remove(), pid ? 12000 : 6000);
	}

	// --- Quantity updates: optimistic UI + debounced, serialized server sync ---
	// Spam-clicking +/- must not fire a request (and full re-render) per click —
	// that races the responses, so an earlier (lower) value can land after a later
	// one and the number jumps around. Instead we update the cart locally on every
	// click and sync only the *final* value per item once clicking pauses, with at
	// most one request in flight per item so responses can't arrive out of order.
	const qtyUpdates = {}; // cart_item_key -> { desired, timer, inflight }

	function formatMoney(n) {
		return "$" + (Number(n) || 0).toFixed(2);
	}

	function recomputeCartLocally() {
		let count = 0;
		let subtotal = 0;
		document.querySelectorAll("#cart-items .cart-item").forEach((row) => {
			const unit = parseFloat(row.getAttribute("data-unit-price")) || 0;
			const input = row.querySelector("[data-qty-input], input.qty, input[type='number']");
			const qty = Math.max(1, parseInt(input && input.value, 10) || 1);
			const sub = unit * qty;
			count += qty;
			subtotal += sub;
			const subEl = row.querySelector(".cart-item-subtotal");
			if (subEl) subEl.textContent = " · " + formatMoney(sub);
		});
		// Mirror the server's cents-based tax rounding so the optimistic total matches
		// the next /api/cart response (and what Square will charge).
		const subtotalCents = Math.round(subtotal * 100);
		const taxCents = Math.round((subtotalCents * (Number(cartHstPercent) || 0)) / 100);
		const badge = document.getElementById("cart-badge");
		if (badge) badge.textContent = String(count);
		rememberCartCount(count);
		const subtotalEl = document.querySelector(".cart-subtotal-amount");
		if (subtotalEl) subtotalEl.innerHTML = formatMoney(subtotalCents / 100);
		const taxEl = document.querySelector(".cart-tax-amount");
		if (taxEl) taxEl.innerHTML = formatMoney(taxCents / 100);
		const totalEl = document.querySelector(".cart-total-amount");
		if (totalEl) totalEl.innerHTML = formatMoney((subtotalCents + taxCents) / 100);
	}

	function queueQtyUpdate(key, quantity) {
		let st = qtyUpdates[key];
		if (!st) st = qtyUpdates[key] = { desired: quantity, timer: null, inflight: false };
		st.desired = quantity;
		if (st.timer) clearTimeout(st.timer);
		st.timer = setTimeout(() => { st.timer = null; flushQtyUpdate(key); }, 350);
	}

	async function flushQtyUpdate(key) {
		const st = qtyUpdates[key];
		if (!st) return;
		if (st.timer) { clearTimeout(st.timer); st.timer = null; }
		if (st.inflight) return; // a request is already running; it re-checks on completion

		st.inflight = true;
		const sent = st.desired;
		let data = null;
		try {
			const res = await postAjax({
				action: "pamca_update_cart_qty",
				cart_item_key: key,
				quantity: String(sent),
				security: "stateless",
			});
			if (res?.success && res.data) data = res.data;
		} catch (_) {}
		st.inflight = false;

		// The value changed while the request was in flight — send the latest and
		// don't paint the now-stale response.
		if (st.desired !== sent) { flushQtyUpdate(key); return; }

		// Settled: repaint the authoritative server state once (this also reflects
		// any stock clamping the server applied) and warn if we hit the stock cap.
		if (data) {
			applyCartData(data);
			if (data.clamped) showStockNotice(data.available);
		}
		delete qtyUpdates[key];
	}

	// Amber "alarm" shown in the cart when a quantity was reduced to the available
	// stock. Lives inside .cart-content (a sibling of #cart-items) so it survives
	// the cart repaint, and auto-dismisses.
	function showStockNotice(available) {
		const content = document.querySelector("#cart-modal .cart-content");
		if (!content) return;

		let notice = content.querySelector(".cart-stock-notice");
		if (!notice) {
			notice = document.createElement("div");
			notice.className = "cart-stock-notice";
			notice.setAttribute("role", "alert");
			const footer = content.querySelector(".cart-footer");
			content.insertBefore(notice, footer);
		}

		const n = Number(available);
		notice.textContent = !Number.isFinite(n)
			? "Quantity adjusted to the maximum available."
			: n <= 0
				? "Sorry — this item is now out of stock."
				: "Only " + n + " in stock — quantity set to the maximum available.";

		// Replay the shake each time so repeated bumps re-alarm.
		notice.classList.remove("is-flash");
		void notice.offsetWidth;
		notice.classList.add("is-flash");

		clearTimeout(notice._dismiss);
		notice._dismiss = setTimeout(() => { if (notice) notice.remove(); }, 4500);
	}

	// Force-syncs any pending quantity changes and resolves once they have all
	// settled (used before checkout). Bails out after ~5s so it can never hang.
	async function flushPendingQty() {
		Object.keys(qtyUpdates).forEach((key) => flushQtyUpdate(key));
		for (let i = 0; i < 100 && Object.keys(qtyUpdates).length; i++) {
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}

	function wireCartInteractions() {
		document.addEventListener("click", async (e) => {
			const checkout = e.target.closest("#checkout-btn, .checkout-btn");
			if (checkout) {
				e.preventDefault();
				openCheckoutModal();
				return;
			}

			const remove = e.target.closest("a.remove-item, a[href*='remove_item=']");
			if (remove) {
				e.preventDefault();
				const key = remove.getAttribute("data-cart-item-key") || "";
				if (!key) return;

				const res = await postAjax({
					action: "pamca_remove_cart_item",
					cart_item_key: key,
					security: "stateless",
				});

				// The remove response already carries the updated cart — paint it
				// directly instead of a second /api/cart/get round trip.
				if (res?.success) {
					if (res.data) applyCartData(res.data);
					else await refreshCart();
				}
				return;
			}

			const qtyBtn = e.target.closest("[data-action='qty-change']");
			if (!qtyBtn) return;

			e.preventDefault();
			const row = qtyBtn.closest("[data-cart-item-key]");
			const key = row?.getAttribute("data-cart-item-key") || qtyBtn.getAttribute("data-key") || "";
			const input = row?.querySelector("[data-qty-input], input.qty, input[type='number']");
			const current = Number.parseInt(input?.value || "1", 10) || 1;
			const delta = Number.parseInt(qtyBtn.getAttribute("data-delta") || "0", 10);
			const quantity = Math.max(1, current + delta);

			if (input) input.value = String(quantity);
			if (!key) return;

			recomputeCartLocally();        // instant local feedback
			queueQtyUpdate(key, quantity); // debounced + serialized server sync
		});

		// Typing directly into a cart quantity field goes through the same
		// debounced/serialized sync path.
		document.addEventListener("change", (e) => {
			const input = e.target.closest("[data-qty-input], input.qty");
			if (!input || !input.closest("#cart-items")) return;
			const row = input.closest("[data-cart-item-key]");
			const key = row?.getAttribute("data-cart-item-key") || input.getAttribute("data-cart-item-key") || "";
			let quantity = Number.parseInt(input.value, 10);
			if (!Number.isFinite(quantity) || quantity < 1) quantity = 1;
			input.value = String(quantity);
			if (!key) return;

			recomputeCartLocally();
			queueQtyUpdate(key, quantity);
		});
	}

	const PRODUCTS_CACHE_KEY = "pamca_cache_products";

	// Product photos are stored full-size in Supabase Storage; on the live site serve
	// them through Vercel Image Optimization, resized to the slot (AVIF/WebP). Must
	// match optimizedImage() in src/controllers/pageController.ts so server preloads
	// and the page request the same URL. Local dev (no optimizer) uses the original.
	const STORAGE_IMAGE = /^https:\/\/[a-z0-9]+\.supabase\.co\/storage\/v1\/object\/public\//;
	const IMAGE_OPTIMIZER = /(^|\.)pamca\.net$|\.vercel\.app$/.test(location.hostname);
	function optimizedImage(src, width) {
		if (!src || !IMAGE_OPTIMIZER || !STORAGE_IMAGE.test(src)) return src;
		return `/_vercel/image?url=${encodeURIComponent(src)}&w=${width}&q=75`;
	}
	window.pamcaOptimizedImage = optimizedImage;

	function renderProducts(grid, products) {
		if (!Array.isArray(products)) return;
		grid.innerHTML = products
			.map((p) => {
				const regular = Number(p.price_regular || 0);
				const sale = p.price_sale == null ? null : Number(p.price_sale);
				const saleMarkup = p.is_on_sale && sale != null
					? `<div class="sale-price"><div class="sale-price-horizontal"><div class="original-price">$${regular.toFixed(2)}</div><div class="current-price">$${sale.toFixed(2)}</div></div></div>`
					: `<div class="price">$${regular.toFixed(2)}</div>`;
				// Canonical, server-rendered product URL (/products/<slug>, see vercel.json).
				// A real <a> so search engines can follow it and keyboard users can reach it.
				const href = `/products/${encodeURIComponent(p.slug || "")}`;
				const name = escapeHtml(p.name || "");

				// No entrance animation here on purpose — these cards are injected
				// dynamically, and animating them caused a late "pop"/jiggle.
				return `<a class="product-card${p.is_on_sale ? " on-sale-special" : ""}" href="${href}">${p.is_on_sale ? '<div class="sale-badge">Sale</div>' : ""}<div class="product-image">${p.image_url ? `<img src="${escapeHtml(optimizedImage(p.image_url, 384))}" srcset="${[256, 384, 640].map((w) => `${escapeHtml(optimizedImage(p.image_url, w))} ${w}w`).join(", ")}" sizes="(max-width: 600px) 45vw, 260px" alt="${name}" loading="lazy" decoding="async">` : ""}</div><div class="product-content"><h3 class="product-name">${name}</h3><div class="product-price">${saleMarkup}</div></div></a>`;
			})
			.join("");
	}

	async function hydrateProductsPage() {
		const grid = document.querySelector(".products-grid");
		if (!grid) return;

		// Server-rendered (GET /pharmacy-products): the cards are already in the HTML
		// and fresh (CDN-cached ≤5 min). Just seed the cache product pages read from.
		if (grid.dataset.ssr === "1") {
			if (Array.isArray(window.__PAMCA_PRODUCTS__)) {
				try { localStorage.setItem(PRODUCTS_CACHE_KEY, JSON.stringify(window.__PAMCA_PRODUCTS__)); } catch (_) {}
			}
			return;
		}

		// 1) Paint instantly from the last-known list so there is no late "pop".
		let cachedRaw = null;
		try {
			cachedRaw = localStorage.getItem(PRODUCTS_CACHE_KEY);
			const cached = JSON.parse(cachedRaw || "null");
			if (Array.isArray(cached) && cached.length) renderProducts(grid, cached);
		} catch (_) {}

		// 2) Revalidate from the API and refresh the cache. Skip the repaint when
		// nothing changed, so the grid (and its images) isn't rebuilt for nothing.
		try {
			const response = await fetch("/api/products", { credentials: "same-origin" });
			if (!response.ok) return;
			const payload = await response.json();
			const products = payload?.data;
			if (Array.isArray(products)) {
				const raw = JSON.stringify(products);
				if (raw === cachedRaw) return;
				renderProducts(grid, products);
				try { localStorage.setItem(PRODUCTS_CACHE_KEY, raw); } catch (_) {}
			}
		} catch (_) {}
	}

	function wireContactForm() {
		const form = document.getElementById("contactForm");
		if (!form) return;

		form.setAttribute("action", "/api/contact/submit");
		form.setAttribute("method", "post");

		const status = new URLSearchParams(window.location.search).get("status");
		if (!status) return;

		const box = document.createElement("div");
		box.style.padding = "12px";
		box.style.borderRadius = "6px";
		box.style.marginBottom = "20px";

		if (status === "success") {
			box.style.background = "#d4edda";
			box.style.color = "#155724";
			box.style.border = "1px solid #c3e6cb";
			box.textContent = "Thank you, your message has been sent successfully!";
		} else {
			box.style.background = "#f8d7da";
			box.style.color = "#721c24";
			box.style.border = "1px solid #f5c6cb";
			const reason = new URLSearchParams(window.location.search).get("reason");
			box.textContent = reason === "rate"
				? "You've sent several messages recently. Please wait a while before sending another, or email sales@pamca.net."
				: "Sorry, something went wrong. Please try again.";
		}

		const host = form.closest(".contact-form");
		if (host) host.insertBefore(box, host.firstChild.nextSibling);
	}

	async function initAuthModal() {
		const authModal = document.getElementById("auth-modal");
		const authOverlay = document.querySelector(".auth-overlay");
		const authClose = document.getElementById("auth-close");
		const navLoginBtn = document.getElementById("nav-login-btn");
		const authTabs = document.querySelectorAll(".auth-tab");
		const authForms = document.querySelectorAll(".auth-form");
		const loginForm = document.getElementById("login-form");
		const signupForm = document.getElementById("signup-form");

		if (!authModal) return;

		window.togglePasswordVisibility = function(toggle) {
			const button = toggle?.closest ? toggle.closest(".password-toggle") : toggle;
			if (!button) return;

			const targetId = button.dataset.target;
			const passwordInput = document.getElementById(targetId);
			if (!passwordInput) return;

			const reveal = passwordInput.type === "password";
			passwordInput.type = reveal ? "text" : "password";
			button.classList.toggle("is-revealed", reveal);
			button.setAttribute("aria-pressed", String(reveal));
			button.setAttribute("aria-label", reveal ? "Hide password" : "Show password");
		};

		// Wait for auth to be ready
		if (!window.authReady) {
			await new Promise(resolve => {
				if (window.authReady) {
					resolve();
				} else {
					window.addEventListener('authReady', resolve, { once: true });
				}
			});
		}

		// Open modal (or, when signed in, go straight to the admin console / profile)
		navLoginBtn?.addEventListener("click", (event) => {
			if (navLoginBtn.dataset.mode === "admin") {
				event.preventDefault();
				window.location.href = "/admin.html";
				return;
			}
			if (navLoginBtn.dataset.mode === "profile") {
				event.preventDefault();
				window.location.href = "/profile.html";
				return;
			}
			authModal.classList.add("active");
		});

		// Close modal (and always reset back to the login view)
		const closeModal = () => { authModal.classList.remove("active"); showPurchaseView(false); };
		authClose?.addEventListener("click", closeModal);
		authOverlay?.addEventListener("click", closeModal);

		// Tab switching
		authTabs.forEach(tab => {
			tab.addEventListener("click", () => {
				const tabName = tab.dataset.tab;
				authTabs.forEach(t => t.classList.remove("active"));
				authForms.forEach(f => f.classList.remove("active"));
				tab.classList.add("active");
				document.getElementById(`${tabName}-form`).classList.add("active");
			});
		});

		// Purchase ID flow — the "Purchase ID" link swaps the login card for a
		// dedicated entry card; Back returns to login.
		const loginView = document.getElementById("auth-login-view");
		const purchaseView = document.getElementById("auth-purchase-view");
		function showPurchaseView(show) {
			if (loginView) loginView.style.display = show ? "none" : "";
			if (purchaseView) purchaseView.style.display = show ? "block" : "none";
		}
		document.getElementById("open-purchase-id")?.addEventListener("click", (e) => {
			e.preventDefault();
			showPurchaseView(true);
			document.getElementById("purchase-id-input")?.focus();
		});
		document.getElementById("auth-purchase-back")?.addEventListener("click", () => {
			showPurchaseView(false);
			const result = document.getElementById("purchase-id-result");
			if (result) { result.style.display = "none"; result.innerHTML = ""; }
		});
		// Verifies the Purchase ID + phone, then hands off to the dedicated order page
		// (the creds are stashed in sessionStorage so they never travel in the URL).
		async function runPurchaseLookup(purchaseId, phone) {
			const message = document.getElementById("purchase-id-message");
			const setMsg = (text, kind) => {
				if (message) { message.textContent = text || ""; message.className = "auth-message" + (text ? " " + (kind || "error") : ""); }
			};
			setMsg("Looking up your order…", "success");
			try {
				const res = await fetch("/api/orders/lookup", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ purchaseId, phone }),
				});
				const json = await res.json().catch(() => ({}));
				if (res.ok && json?.success && json.data?.order) {
					setMsg("");
					try { sessionStorage.setItem("pamca_order_lookup", JSON.stringify({ purchaseId, phone })); } catch (_) {}
					window.location.href = "/order.html";
					return;
				}
				setMsg((json && json.message) || "No order matches that Purchase ID and phone number.");
			} catch (_) {
				setMsg("Something went wrong. Please try again.");
			}
		}

		document.getElementById("purchase-id-form")?.addEventListener("submit", (e) => {
			e.preventDefault();
			const purchaseId = (document.getElementById("purchase-id-input")?.value || "").trim();
			const phone = (document.getElementById("purchase-phone-input")?.value || "").trim();
			if (!/^\d{6}$/.test(purchaseId) || phone.replace(/\D/g, "").length !== 10) {
				const message = document.getElementById("purchase-id-message");
				if (message) { message.textContent = "Enter your 6-digit Purchase ID and the phone number on the order."; message.className = "auth-message error"; }
				return;
			}
			runPurchaseLookup(purchaseId, phone);
		});

		const togglePasswordVisibility = (toggle) => {
			const targetId = toggle.dataset.target;
			const passwordInput = document.getElementById(targetId);
			if (!passwordInput) return;

			const reveal = passwordInput.type === "password";
			passwordInput.type = reveal ? "text" : "password";
			toggle.classList.toggle("is-revealed", reveal);
			toggle.setAttribute("aria-pressed", String(reveal));
			toggle.setAttribute("aria-label", reveal ? "Hide password" : "Show password");
		};

		authModal.addEventListener("click", (event) => {
			const toggle = event.target.closest?.(".password-toggle");
			if (!toggle || !authModal.contains(toggle)) return;

			event.preventDefault();
			togglePasswordVisibility(toggle);
		});

		// Login form
		loginForm?.addEventListener("submit", async (e) => {
			e.preventDefault();
			const email = document.getElementById("login-email").value;
			const password = document.getElementById("login-password").value;
			const message = document.getElementById("login-message");

			try {
				const result = await window.signIn(email, password);
				if (result.error) {
					message.textContent = result.error.message;
					message.className = "auth-message error";
				} else {
					const goAdmin = await isAdminUser();
					try { localStorage.setItem(AUTH_CACHE_KEY, JSON.stringify({ loggedIn: true, isAdmin: goAdmin })); } catch (_) {}
					message.textContent = goAdmin ? "Welcome back, admin — redirecting…" : "Login successful!";
					message.className = "auth-message success";
					setTimeout(() => {
						closeModal();
						if (goAdmin) {
							window.location.href = "/admin.html";
						} else {
							updateAuthUI();
							location.reload();
						}
					}, 900);
				}
			} catch (err) {
				message.textContent = err.message;
				message.className = "auth-message error";
			}
		});

		// Signup form
		signupForm?.addEventListener("submit", async (e) => {
			e.preventDefault();
			const email = document.getElementById("signup-email").value;
			const password = document.getElementById("signup-password").value;
			const confirm = document.getElementById("signup-confirm").value;
			const message = document.getElementById("signup-message");
			const passwordRules = /^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])(?=.*[^A-Za-z0-9]).{8,}$/;

			if (password !== confirm) {
				message.textContent = "Passwords do not match";
				message.className = "auth-message error";
				return;
			}

			if (!passwordRules.test(password)) {
				message.textContent = "Use at least 8 characters with uppercase, lowercase, number, and symbol.";
				message.className = "auth-message error";
				return;
			}

			try {
				const result = await window.signUp(email, password);
				if (result.error) {
					message.textContent = result.error.message;
					message.className = "auth-message error";
				} else {
					message.textContent = "Account created — you're signed in!";
					message.className = "auth-message success";
					setTimeout(() => {
						closeModal();
						loginForm.reset();
						signupForm.reset();
						updateAuthUI();
						location.reload();
					}, 1000);
				}
			} catch (err) {
				message.textContent = err.message;
				message.className = "auth-message error";
			}
		});

		// Live password criteria checklist on the signup form
		const signupPassword = document.getElementById("signup-password");
		const signupCriteria = document.getElementById("signup-criteria");
		if (signupPassword && signupCriteria) {
			const updateCriteria = () => {
				const v = signupPassword.value;
				const checks = {
					len: v.length >= 8,
					lower: /[a-z]/.test(v),
					upper: /[A-Z]/.test(v),
					num: /[0-9]/.test(v),
					sym: /[^A-Za-z0-9]/.test(v),
				};
				signupCriteria.querySelectorAll("[data-rule]").forEach((li) => {
					li.classList.toggle("met", !!checks[li.dataset.rule]);
				});
			};
			signupPassword.addEventListener("input", updateCriteria);
			updateCriteria();
		}

		// Check current auth state
		await updateAuthUI();
	}

	async function isAdminUser() {
		try {
			const session = window.getSession && window.getSession();
			if (!session || !session.access_token) return false;
			const res = await fetch("/api/admin/session", {
				headers: { Authorization: "Bearer " + session.access_token },
			});
			if (!res.ok) return false;
			const json = await res.json();
			return !!(json && json.data && json.data.isAdmin);
		} catch (e) {
			return false;
		}
	}

	async function updateAuthUI() {
		// Wait for auth to be ready
		if (!window.authReady) {
			await new Promise(resolve => {
				if (window.authReady) {
					resolve();
				} else {
					window.addEventListener('authReady', resolve, { once: true });
				}
			});
		}

		const navLoginBtn = document.getElementById("nav-login-btn");
		const navActions = document.querySelector(".nav-actions");
		const user = await window.getCurrentUser();

		if (user && navLoginBtn) {
			const admin = await isAdminUser();
			const state = { loggedIn: true, isAdmin: admin };
			applyNavAuthState(state);
			try { localStorage.setItem(AUTH_CACHE_KEY, JSON.stringify(state)); } catch (_) {}
		} else if (navLoginBtn) {
			applyNavAuthState(null);
			try { localStorage.removeItem(AUTH_CACHE_KEY); } catch (_) {}
			try { sessionStorage.removeItem(AUTH_CACHE_KEY); } catch (_) {}
		}
	}

	// Prefetch same-site pages when a link is hovered/pressed so navigation feels
	// instant (Chromium only; other browsers ignore it). API and admin URLs excluded.
	function enableLinkPrefetch() {
		if (!HTMLScriptElement.supports || !HTMLScriptElement.supports("speculationrules")) return;
		const rules = document.createElement("script");
		rules.type = "speculationrules";
		rules.textContent = JSON.stringify({
			prefetch: [{
				source: "document",
				where: {
					and: [
						{ href_matches: "/*" },
						{ not: { href_matches: "/api/*" } },
						{ not: { href_matches: "/admin*" } },
					],
				},
				eagerness: "moderate",
			}],
		});
		document.head.appendChild(rules);
	}

	async function bootstrap() {
		// Guard against this script being included more than once on a page — a
		// second run would attach duplicate listeners (e.g. the cart toggle would
		// open then immediately close again).
		if (window.__pamcaBootstrapped) return;
		window.__pamcaBootstrapped = true;

		// Expose shared helpers synchronously, BEFORE the awaited network round-trips
		// below. Product pages render their own Add-to-Cart button from a localStorage
		// cache, so it becomes clickable almost immediately; if these were assigned at
		// the end of bootstrap (after header/footer/refreshCart/auth awaits) a first
		// click would find window.pamcaAddToCart undefined and hit the
		// "Could not add to cart. Please try again." fallback until the retry.
		window.pamca_ajax_url = ajaxUrl;
		window.pamcaAddToCart = addToCart;
		window.pamcaOpenCart = openCart;
		window.pamcaRefreshCart = refreshCart;
		window.pamcaRenderOrderCard = renderOrderCard;
		window.pamcaGetAuthHeader = getAuthHeader;
		window.pamcaConfirmRefund = openRefundConfirm;
		window.pamcaFormatPhone = attachPhoneFormatter;
		window.pamcaFormatPostal = attachPostalFormatter;
		window.pamcaEnhanceSelect = enhanceSelect;

		// Kick off product data immediately (in parallel with header/footer/cart) so it
		// is ready as early as possible instead of waiting on those network round-trips.
		const productsReady = hydrateProductsPage();


		await Promise.all([
			loadPartial("#header-placeholder", "/partials/header.html"),
			loadPartial("#footer-placeholder", "/partials/footer.html"),
		]);
		// Set the nav button from the cached auth state immediately (before paint) so
		// it doesn't flash "Profile" before the async check resolves to "Admin".
		applyNavAuthState(getCachedAuthState());
		// Keep the footer copyright year current without a yearly code change.
		const footerYear = document.getElementById("footer-year");
		if (footerYear) footerYear.textContent = String(new Date().getFullYear());
		initNavbar();
		enableLinkPrefetch();
		wireCartInteractions();
		wireCheckoutModal();
		wireRefundModal();
		maybeShowOrderStatus();
		// Don't block the login button / contact form on the cart API round-trip
		// (a cold serverless start can take a second or more), and skip it entirely
		// when this browser's cart is known to be empty.
		const cartReady = cartMayHaveItems() ? refreshCart().catch(() => {}) : Promise.resolve();
		wireContactForm();
		await initAuthModal();

		await Promise.allSettled([cartReady, productsReady]);
	}

	document.addEventListener("DOMContentLoaded", bootstrap);
})();
