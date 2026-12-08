import { ApiRequest, ApiResponse, parseBody } from "./http.js";
import { UserError, publicErrorMessage } from "./errors.js";
import {
  handleAddToCart,
  handleGetCart,
  handleRemoveCartItem,
  handleUpdateCartItem,
  handleUpdateCartQty,
} from "../controllers/cartController.js";
import { handleGetProduct, handleListProducts } from "../controllers/productController.js";
import { handleContactSubmit } from "../controllers/contactController.js";
import { handleSignup } from "../controllers/authController.js";
import { handleGetContent, handleSaveContent } from "../controllers/contentController.js";
import { handleSession, handleUploadUrl } from "../controllers/adminController.js";
import { handleGetHST, handleSetHST } from "../controllers/adminTaxController.js";
import {
  handleAdminListProducts,
  handleDeleteProduct,
  handleArrangeProducts,
  handleSaveProduct,
  handleSetupEmailTest,
} from "../controllers/adminProductController.js";
import { handleCreateCheckout, handleWebhook, handleGetShippingRates } from "../controllers/checkoutController.js";
import { handleSetupEmailCron, handleBrevoWebhook, handleAdminResendSetupEmail } from "../controllers/setupEmailController.js";
import { handleGetProfile, handleUpdateProfile, handleLookupOrder } from "../controllers/profileController.js";
import {
  handleAdminListOrders,
  handleAdminFlagOrder,
  handleAdminCompleteOrder,
  handleAdminSetTracking,
  handleAdminCreateLabel,
  handleAdminDashboard,
} from "../controllers/adminOrderController.js";
import { handleGetOrder, handleEditPreview, handleEditCommit, handleRefundOrder, handleOrderTracking } from "../controllers/orderEditController.js";
import { handleKeepalive } from "../controllers/keepaliveController.js";
import { handleCleanup } from "../controllers/cleanupController.js";
import { handleProductPage, handleProductsListPage, handleSitemap } from "../controllers/pageController.js";

/**
 * Single source of truth for API routing, shared by the Vercel catch-all
 * function (`api/[...path].ts`) and the local dev server (`scripts/dev-server.ts`).
 * Adding or renaming a route is now a one-file change here.
 *
 * On the Hobby plan Vercel allows at most 12 Serverless Functions per deployment;
 * collapsing every endpoint into one catch-all keeps the whole API as a single
 * function, mirroring how the dev server has always routed.
 */

type RouteHandler = (req: ApiRequest, res: ApiResponse) => Promise<void>;

interface Route {
  method: string;
  pattern: RegExp;
  handler: RouteHandler;
  /** Name to store the first captured group under in `req.query` (dynamic segment). */
  param?: string;
  /** Error envelope shape on a thrown handler error. Most routes use `{ message }`;
   *  the legacy cart endpoints use `{ data: { message } }`. */
  errorEnvelope?: "message" | "data";
}

/**
 * `/api/ajax` multiplexes the legacy WordPress cart actions by the `action` field
 * in the form body. Mirrors the former `api/ajax.ts` exactly, including its
 * `{ data: { message } }` error envelope.
 */
async function handleAjax(req: ApiRequest, res: ApiResponse): Promise<void> {
  try {
    const body = await parseBody(req);
    const action = body.action ?? "";

    if (action === "pamca_add_to_cart") {
      await handleAddToCart({ ...req, body }, res);
      return;
    }
    if (action === "pamca_update_cart_qty") {
      await handleUpdateCartQty({ ...req, body }, res);
      return;
    }
    if (action === "update_cart_item") {
      await handleUpdateCartItem({ ...req, body }, res);
      return;
    }
    if (action === "pamca_remove_cart_item") {
      await handleRemoveCartItem({ ...req, body }, res);
      return;
    }

    res.status(400).json({ success: false, data: { message: "Unknown action" } });
  } catch (error) {
    const status = error instanceof UserError ? error.status : 500;
    res.status(status).json({ success: false, data: { message: publicErrorMessage(error, "api/ajax") } });
  }
}

const routes: Route[] = [
  { method: "POST", pattern: /^\/api\/ajax$/, handler: handleAjax },
  { method: "GET", pattern: /^\/api\/cart\/get$/, handler: handleGetCart, errorEnvelope: "data" },
  { method: "POST", pattern: /^\/api\/contact\/submit$/, handler: handleContactSubmit },
  { method: "GET", pattern: /^\/api\/products$/, handler: handleListProducts },
  { method: "GET", pattern: /^\/api\/products\/([^/]+)$/, handler: handleGetProduct, param: "slug" },
  { method: "POST", pattern: /^\/api\/auth\/signup$/, handler: handleSignup },
  { method: "GET", pattern: /^\/api\/content\/([^/]+)$/, handler: handleGetContent, param: "key" },
  { method: "GET", pattern: /^\/api\/admin\/session$/, handler: handleSession },
  { method: "POST", pattern: /^\/api\/admin\/content$/, handler: handleSaveContent },
  { method: "PUT", pattern: /^\/api\/admin\/content$/, handler: handleSaveContent },
  { method: "GET", pattern: /^\/api\/admin\/products$/, handler: handleAdminListProducts },
  { method: "POST", pattern: /^\/api\/admin\/products$/, handler: handleSaveProduct },
  { method: "PUT", pattern: /^\/api\/admin\/products$/, handler: handleSaveProduct },
  { method: "DELETE", pattern: /^\/api\/admin\/products$/, handler: handleDeleteProduct },
  { method: "PUT", pattern: /^\/api\/admin\/products\/arrange$/, handler: handleArrangeProducts },
  { method: "POST", pattern: /^\/api\/admin\/products\/setup-email-test$/, handler: handleSetupEmailTest },
  { method: "POST", pattern: /^\/api\/admin\/upload-url$/, handler: handleUploadUrl },
  { method: "GET", pattern: /^\/api\/admin\/tax\/hst$/, handler: handleGetHST },
  { method: "POST", pattern: /^\/api\/admin\/tax\/hst$/, handler: handleSetHST },
  { method: "POST", pattern: /^\/api\/checkout\/rates$/, handler: handleGetShippingRates },
  { method: "POST", pattern: /^\/api\/checkout\/create$/, handler: handleCreateCheckout },
  { method: "POST", pattern: /^\/api\/checkout\/webhook$/, handler: handleWebhook },
  { method: "GET", pattern: /^\/api\/profile$/, handler: handleGetProfile },
  { method: "PUT", pattern: /^\/api\/profile$/, handler: handleUpdateProfile },
  { method: "POST", pattern: /^\/api\/orders\/lookup$/, handler: handleLookupOrder },
  { method: "POST", pattern: /^\/api\/orders\/get$/, handler: handleGetOrder },
  { method: "POST", pattern: /^\/api\/orders\/tracking$/, handler: handleOrderTracking },
  { method: "POST", pattern: /^\/api\/orders\/edit\/preview$/, handler: handleEditPreview },
  { method: "POST", pattern: /^\/api\/orders\/edit\/commit$/, handler: handleEditCommit },
  { method: "POST", pattern: /^\/api\/orders\/refund$/, handler: handleRefundOrder },
  { method: "GET", pattern: /^\/api\/admin\/orders$/, handler: handleAdminListOrders },
  { method: "POST", pattern: /^\/api\/admin\/orders\/flag$/, handler: handleAdminFlagOrder },
  { method: "POST", pattern: /^\/api\/admin\/orders\/complete$/, handler: handleAdminCompleteOrder },
  { method: "POST", pattern: /^\/api\/admin\/orders\/tracking$/, handler: handleAdminSetTracking },
  { method: "POST", pattern: /^\/api\/admin\/orders\/label$/, handler: handleAdminCreateLabel },
  { method: "POST", pattern: /^\/api\/admin\/orders\/setup-email\/resend$/, handler: handleAdminResendSetupEmail },
  { method: "GET", pattern: /^\/api\/admin\/dashboard$/, handler: handleAdminDashboard },
  // Invoked by the Vercel cron in vercel.json, not by the frontend. Guarded by CRON_SECRET.
  { method: "GET", pattern: /^\/api\/cron\/keepalive$/, handler: handleKeepalive },
  { method: "GET", pattern: /^\/api\/cron\/cleanup$/, handler: handleCleanup },
  { method: "GET", pattern: /^\/api\/cron\/setup-emails$/, handler: handleSetupEmailCron },
  // Brevo delivery events for setup emails; authenticated by ?token=BREVO_WEBHOOK_SECRET.
  { method: "POST", pattern: /^\/api\/webhooks\/brevo$/, handler: handleBrevoWebhook },
  // Server-rendered pages, reached via vercel.json rewrites (/products/:slug, /pharmacy-products, /sitemap.xml).
  { method: "GET", pattern: /^\/api\/pages\/product\/([^/]+)$/, handler: handleProductPage, param: "slug" },
  { method: "GET", pattern: /^\/api\/pages\/products$/, handler: handleProductsListPage },
  { method: "GET", pattern: /^\/api\/sitemap$/, handler: handleSitemap },
];

/**
 * Matches `pathname` + `method` against the route table, injects any dynamic
 * segment into `req.query`, and runs the handler (catching thrown errors into the
 * route's error envelope). Returns false when no route matched so the caller can
 * reply 404.
 */
export async function dispatch(req: ApiRequest, res: ApiResponse, pathname: string): Promise<boolean> {
  const requestMethod = (req.method ?? "GET").toUpperCase();
  const method = requestMethod === "HEAD" ? "GET" : requestMethod;

  for (const route of routes) {
    if (route.method !== method) continue;
    const match = pathname.match(route.pattern);
    if (!match) continue;

    if (route.param && match[1] != null) {
      req.query = { ...req.query, [route.param]: decodeURIComponent(match[1]) };
    }

    try {
      await route.handler(req, res);
    } catch (error) {
      // Never send internal error text (DB/provider details) to the browser.
      const status = error instanceof UserError ? error.status : 500;
      const message = publicErrorMessage(error, `${requestMethod} ${pathname}`);
      if (route.errorEnvelope === "data") {
        res.status(status).json({ success: false, data: { message } });
      } else {
        res.status(status).json({ success: false, message });
      }
    }
    return true;
  }

  return false;
}
