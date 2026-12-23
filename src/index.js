import { handlePublicBlogs } from "./routes/blogs.js";
import { handleAdminBlogs } from "./routes/adminBlogs.js";
import { handleAuth } from "./routes/auth.js";
import { handleOrders } from "./routes/orders.js";
import { handleProducts } from "./routes/products.js";
import { handleUsers } from "./routes/users.js";
import { handlePayments } from "./routes/payments.js";
import { authenticateRequest } from "./lib/auth.js";

const allowedOrigins = new Set([
  "https://idexcy.com",
  "https://www.idexcy.com",
  "http://localhost:8080",
  "http://127.0.0.1:8080",
]);

function getCorsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": allowedOrigins.has(origin) ? origin : "https://idexcy.com",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Vary": "Origin",
  };
}

export default {
  async fetch(request, env) {
    const corsHeaders = getCorsHeaders(request);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
    const url = new URL(request.url);
    const isAdminRoute = url.pathname.startsWith("/api/admin/");
    const isProtectedRoute = isAdminRoute ||
      url.pathname === "/api/orders" ||
      url.pathname.startsWith("/api/orders/") ||
      url.pathname === "/api/user/orders" ||
      (url.pathname.startsWith("/api/users/") && url.pathname.split("/").length === 4) ||
      url.pathname.startsWith("/api/razorpay/");

    let authUser = null;
    if (isProtectedRoute) {
      try {
        authUser = await authenticateRequest(request, env);
      } catch (error) {
        console.error("Authentication configuration error:", error);
        return Response.json({ success: false, message: "Authentication service is not configured." }, { status: 503, headers: corsHeaders });
      }
      if (!authUser) return Response.json({ success: false, message: "Authentication required." }, { status: 401, headers: corsHeaders });
      if (isAdminRoute || (url.pathname.startsWith("/api/users/") && url.pathname.split("/").length === 4)) {
        if (Number(authUser.is_admin) !== 1) return Response.json({ success: false, message: "Administrator access required." }, { status: 403, headers: corsHeaders });
      }
    }

    const handlers = [
      handlePayments,
      handlePublicBlogs,
      handleAdminBlogs,
      handleAuth,
      (req, bindings, parsedUrl, headers) => handleOrders(req, bindings, parsedUrl, headers, authUser),
      handleProducts,
      handleUsers,
    ];
    for (const handler of handlers) {
      const response = await handler(request, env, url, corsHeaders);
      if (response) return response;
    }
    return Response.json({ success: false, message: "Not found." }, { status: 404, headers: corsHeaders });
  },
};
