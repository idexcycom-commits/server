import { authenticateRequest } from '../lib/auth.js';
import { fetchVerifiedRazorpayPayment } from '../lib/razorpay.js';

const json = (body, status = 200, headers = {}) => Response.json(body, { status, headers });

export async function handlePayments(request, env, url, corsHeaders) {
  if (!url.pathname.startsWith('/api/razorpay/')) return null;
  if (request.method !== 'POST') return json({ success: false, message: 'Method not allowed.' }, 405, corsHeaders);
  const user = await authenticateRequest(request, env);
  if (!user) return json({ success: false, message: 'Authentication required.' }, 401, corsHeaders);

  try {
    if (url.pathname === '/api/razorpay/create-order') {
      if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
        return json({ success: false, message: 'Payment service is not configured.' }, 503, corsHeaders);
      }
      const { items } = await request.json();
      if (!Array.isArray(items) || items.length === 0 || items.length > 30) {
        return json({ success: false, message: 'Cart items are required.' }, 400, corsHeaders);
      }

      const seenProductIds = new Set();
      let total = 0;
      for (const item of items) {
        const productId = Number(item?.productId);
        const quantity = Number(item?.quantity);
        if (!Number.isSafeInteger(productId) || productId <= 0 ||
            !Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 50 ||
            seenProductIds.has(productId)) {
          return json({ success: false, message: 'Cart items must contain unique products and valid quantities.' }, 400, corsHeaders);
        }
        seenProductIds.add(productId);

        const product = await env.d1_server.prepare(
          'SELECT price, stock FROM products WHERE id = ?'
        ).bind(productId).first();
        if (!product) return json({ success: false, message: 'A product in your cart is unavailable.' }, 404, corsHeaders);
        const price = Number(product.price);
        const stock = Number(product.stock);
        if (!Number.isFinite(price) || price <= 0 || !Number.isSafeInteger(stock) || stock < 0) {
          console.error('Invalid product price or stock in D1:', productId);
          return json({ success: false, message: 'A product in your cart is temporarily unavailable.' }, 409, corsHeaders);
        }
        if (stock < quantity) return json({ success: false, message: 'Insufficient stock.' }, 409, corsHeaders);
        total += price * quantity;
      }

      const amount = Math.round(total * 100);
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        return json({ success: false, message: 'Invalid order amount.' }, 400, corsHeaders);
      }
      const authorization = 'Basic ' + btoa(env.RAZORPAY_KEY_ID + ':' + env.RAZORPAY_KEY_SECRET);
      const upstream = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount,
          currency: 'INR',
          receipt: 'idexcy_' + crypto.randomUUID(),
          notes: { user_id: String(user.id) },
        }),
      });
      const order = await upstream.json().catch(() => ({}));
      if (!upstream.ok) {
        console.error('Razorpay order creation failed:', upstream.status, order?.error?.description || 'unknown');
        return json({ success: false, message: 'Unable to start payment. Please try again.' }, 502, corsHeaders);
      }
      return json({ success: true, order, keyId: env.RAZORPAY_KEY_ID }, 200, corsHeaders);
    }

    if (url.pathname === '/api/razorpay/verify') {
      const details = await request.json();
      const payment = await fetchVerifiedRazorpayPayment(env, details, undefined, user.id);
      return json({ success: true, valid: payment.status === 'captured' }, 200, corsHeaders);
    }

    return json({ success: false, message: 'Not found.' }, 404, corsHeaders);
  } catch (error) {
    console.error('Razorpay API error:', error);
    return json({ success: false, valid: false, message: 'Payment verification failed. Please contact support if money was deducted.' }, 400, corsHeaders);
  }
}
