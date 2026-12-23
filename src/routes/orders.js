import { fetchVerifiedRazorpayPayment } from '../lib/razorpay.js';

const json = (body, status = 200, corsHeaders = {}) =>
  Response.json(body, { status, headers: corsHeaders });

const cleanText = (value, maxLength = 250) =>
  typeof value === 'string' ? value.trim().slice(0, maxLength) : '';

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

const validId = (value) => /^[1-9]\d*$/.test(String(value));

async function sendOrderEmail(env, payload) {
  if (!env.RESEND_API_KEY) throw new Error('RESEND_API_KEY is not configured.');
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + env.RESEND_API_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const details = await response.text();
    console.error('Order email failed:', response.status, details.slice(0, 500));
    throw new Error('Order email could not be sent.');
  }
}

export async function handleOrders(request, env, url, corsHeaders, authUser) {
  if (url.pathname === '/api/orders' && request.method === 'POST') {
    try {
      const { razorpay, customer, shipping, items } = await request.json();
      if (!authUser?.id || !Array.isArray(items) || items.length === 0 || items.length > 30 || !customer || !shipping) {
        return json({ success: false, message: 'Invalid order data.' }, 400, corsHeaders);
      }

      const customerName = cleanText(customer.name, 100);
      const phone = cleanText(customer.phone, 30);
      const address = cleanText(shipping.address, 500);
      const city = cleanText(shipping.city, 100);
      const state = cleanText(shipping.state, 100);
      const pincode = cleanText(shipping.pincode, 20);
      if (!customerName || !phone || !address || !city || !state || !pincode) {
        return json({ success: false, message: 'Complete customer and shipping details are required.' }, 400, corsHeaders);
      }

      const seenProductIds = new Set();
      const orderItems = [];
      let total = 0;
      let itemsHtml = '';

      for (const item of items) {
        const productId = item?.productId;
        const quantity = item?.quantity;
        if (!validId(productId) || !Number.isInteger(quantity) || quantity < 1 || quantity > 50 || seenProductIds.has(String(productId))) {
          return json({ success: false, message: 'Each cart item must have a unique valid product and quantity (1–50).' }, 400, corsHeaders);
        }
        seenProductIds.add(String(productId));

        const product = await env.d1_server.prepare(
          'SELECT id, name, price, stock FROM products WHERE id = ?'
        ).bind(productId).first();
        if (!product) return json({ success: false, message: 'A product in your cart is unavailable.' }, 404, corsHeaders);
        const price = Number(product.price);
        if (!Number.isFinite(price) || price <= 0) {
          console.error('Invalid product price in D1:', product.id);
          return json({ success: false, message: 'A product price is invalid. Please contact support.' }, 500, corsHeaders);
        }
        if (Number(product.stock) < quantity) {
          return json({ success: false, message: 'Insufficient stock for ' + cleanText(product.name, 100) + '.' }, 409, corsHeaders);
        }

        total += price * quantity;
        orderItems.push({ productId: product.id, productName: cleanText(product.name, 200), quantity, price });
        itemsHtml += '<tr><td style="padding:8px;border:1px solid #ddd;">' +
          escapeHtml(product.name) + '</td><td style="padding:8px;border:1px solid #ddd;text-align:center;">' +
          quantity + '</td><td style="padding:8px;border:1px solid #ddd;text-align:right;">₹' +
          price.toFixed(2) + '</td></tr>';
      }

      if (!Number.isSafeInteger(Math.round(total * 100)) || total <= 0) {
        return json({ success: false, message: 'Invalid order total.' }, 400, corsHeaders);
      }

      const payment = await fetchVerifiedRazorpayPayment(env, razorpay, Math.round(total * 100), authUser.id);
      const duplicatePayment = await env.d1_server.prepare(
        'SELECT id FROM orders WHERE razorpay_payment_id = ?'
      ).bind(payment.id).first();
      if (duplicatePayment) return json({ success: false, message: 'This payment has already been used.' }, 409, corsHeaders);

      const statements = [
        env.d1_server.prepare(
          'INSERT INTO orders (user_id, razorpay_order_id, razorpay_payment_id, razorpay_signature, amount, customer_name, email, phone, address, city, state, pincode, payment_status, order_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(
          authUser.id, razorpay.razorpay_order_id, payment.id, razorpay.razorpay_signature,
          total, customerName, authUser.email, phone, address, city, state, pincode, 'Paid', 'Pending'
        ),
        ...orderItems.map((item) => env.d1_server.prepare(
          'INSERT INTO order_items (order_id, product_id, product_name, quantity, price) SELECT id, ?, ?, ?, ? FROM orders WHERE razorpay_payment_id = ?'
        ).bind(item.productId, item.productName, item.quantity, item.price, payment.id)),
      ];

      // D1 batch runs these statements in one transaction so an order cannot be
      // committed without all its item rows.
      const batchResults = await env.d1_server.batch(statements);
      const orderId = batchResults?.[0]?.meta?.last_row_id;
      if (!orderId) throw new Error('The order could not be saved. Please contact support.');

      let emailSent = false;
      try {
        await sendOrderEmail(env, {
          from: 'Idexcy <orders@idexcy.com>',
          to: [authUser.email],
          cc: ['idexcy.com@gmail.com'],
          subject: 'Your Idexcy Order #' + orderId + ' is Confirmed',
          html: '<div style="font-family:Arial,sans-serif"><h2>Thank you for your order, ' +
            escapeHtml(customerName) + '!</h2><p>Your order has been placed and payment received.</p>' +
            '<p><strong>Order ID:</strong> #' + orderId + '</p><p><strong>Payment:</strong> Paid</p>' +
            '<p><strong>Total:</strong> ₹' + total.toFixed(2) + '</p><h3>Items</h3><table>' +
            itemsHtml + '</table><p>Thank you for choosing Idexcy.</p></div>',
        });
        emailSent = true;
      } catch (emailError) {
        console.error('Order saved but confirmation email failed:', emailError);
      }

      return json({ success: true, orderId, total, emailSent, message: 'Order placed successfully.' }, 200, corsHeaders);
    } catch (err) {
      console.error('Create order error:', err);
      return json({ success: false, message: 'Unable to place the order. Please contact support if your payment was captured.' }, 500, corsHeaders);
    }
  }

  if (request.method === 'GET' && url.pathname === '/api/orders') {
    const orders = await env.d1_server.prepare(
      'SELECT id, amount, payment_status, order_status, created_at FROM orders WHERE user_id = ? ORDER BY created_at DESC'
    ).bind(authUser.id).all();
    return json({ success: true, orders: orders.results }, 200, corsHeaders);
  }

  if (request.method === 'PUT' && /^\/api\/orders\/[^/]+$/.test(url.pathname)) {
    try {
      const orderId = url.pathname.split('/').pop();
      if (!validId(orderId)) return json({ success: false, message: 'Invalid order ID.' }, 400, corsHeaders);
      const body = await request.json();
      const customerName = cleanText(body.customer_name, 100);
      const phone = cleanText(body.phone, 30);
      const address = cleanText(body.address, 500);
      const city = cleanText(body.city, 100);
      const state = cleanText(body.state, 100);
      const pincode = cleanText(body.pincode, 20);
      if (!customerName || !phone || !address || !city || !state || !pincode) {
        return json({ success: false, message: 'Complete customer and shipping details are required.' }, 400, corsHeaders);
      }
      const result = await env.d1_server.prepare(
        'UPDATE orders SET customer_name = ?, phone = ?, address = ?, city = ?, state = ?, pincode = ? WHERE id = ? AND user_id = ?'
      ).bind(customerName, phone, address, city, state, pincode, orderId, authUser.id).run();
      if (result.meta.changes === 0) return json({ success: false, message: 'Order not found.' }, 404, corsHeaders);
      return json({ success: true, message: 'Order updated successfully.' }, 200, corsHeaders);
    } catch (err) {
      console.error('Update order error:', err);
      return json({ success: false, message: 'Unable to update the order.' }, 500, corsHeaders);
    }
  }

  if (request.method === 'GET' && /^\/api\/orders\/[^/]+$/.test(url.pathname)) {
    try {
      const orderId = url.pathname.split('/').pop();
      if (!validId(orderId)) return json({ success: false, message: 'Order not found.' }, 404, corsHeaders);
      const order = await env.d1_server.prepare('SELECT * FROM orders WHERE id = ?').bind(orderId).first();
      if (!order) return json({ success: false, message: 'Order not found.' }, 404, corsHeaders);
      if (Number(order.user_id) !== Number(authUser.id) && Number(authUser.is_admin) !== 1) {
        return json({ success: false, message: 'Access denied.' }, 403, corsHeaders);
      }
      const items = await env.d1_server.prepare(
        'SELECT oi.id, oi.product_id, oi.product_name AS name, p.image, oi.quantity, oi.price, (oi.quantity * oi.price) AS subtotal FROM order_items oi LEFT JOIN products p ON oi.product_id = p.id WHERE oi.order_id = ?'
      ).bind(orderId).all();
      order.items = items.results;
      return json({ success: true, order }, 200, corsHeaders);
    } catch (err) {
      console.error('Get order error:', err);
      return json({ success: false, message: 'Unable to retrieve the order.' }, 500, corsHeaders);
    }
  }

  if (request.method === 'GET' && url.pathname === '/api/user/orders') {
    try {
      const orders = await env.d1_server.prepare(
        'SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC'
      ).bind(authUser.id).all();
      for (const order of orders.results) {
        const items = await env.d1_server.prepare(
          'SELECT oi.id, oi.product_id, oi.product_name AS name, p.image, oi.quantity, oi.price FROM order_items oi LEFT JOIN products p ON oi.product_id = p.id WHERE oi.order_id = ?'
        ).bind(order.id).all();
        order.items = items.results;
      }
      return json({ success: true, totalOrders: orders.results.length, orders: orders.results }, 200, corsHeaders);
    } catch (err) {
      console.error('Get user orders error:', err);
      return json({ success: false, message: 'Unable to retrieve orders.' }, 500, corsHeaders);
    }
  }

  if (request.method === 'GET' && url.pathname === '/api/admin/orders') {
    try {
      const orders = await env.d1_server.prepare(
        'SELECT o.id, o.amount, o.payment_status, o.order_status, o.created_at, u.name, u.email FROM orders o JOIN users u ON o.user_id = u.id ORDER BY o.created_at DESC'
      ).all();
      return json({ success: true, orders: orders.results }, 200, corsHeaders);
    } catch (err) {
      console.error('Admin orders error:', err);
      return json({ success: false, message: 'Unable to retrieve orders.' }, 500, corsHeaders);
    }
  }

  if (request.method === 'PUT' && /^\/api\/admin\/orders\/[^/]+\/status$/.test(url.pathname)) {
    try {
      const orderId = url.pathname.split('/')[4];
      if (!validId(orderId)) return json({ success: false, message: 'Invalid order ID.' }, 400, corsHeaders);
      const { order_status: orderStatus } = await request.json();
      const validStatuses = ['Received', 'In Transit', 'Delivered', 'Unable to Reach'];
      if (!validStatuses.includes(orderStatus)) return json({ success: false, message: 'Invalid order status.' }, 400, corsHeaders);
      const order = await env.d1_server.prepare(
        'SELECT id, customer_name, email, amount FROM orders WHERE id = ?'
      ).bind(orderId).first();
      if (!order) return json({ success: false, message: 'Order not found.' }, 404, corsHeaders);
      const result = await env.d1_server.prepare(
        'UPDATE orders SET order_status = ? WHERE id = ?'
      ).bind(orderStatus, orderId).run();
      if (result.meta.changes === 0) return json({ success: false, message: 'Order status was not updated.' }, 400, corsHeaders);

      const messages = {
        Received: "We've received your order and will begin preparing it shortly.",
        'In Transit': 'Good news! Your Idexcy order is on its way.',
        Delivered: 'Your Idexcy order has been delivered. We hope you enjoy every bite.',
        'Unable to Reach': 'We were unable to reach you while attempting to deliver your Idexcy order. Our delivery team may try again soon.',
      };
      let emailSent = false;
      try {
        await sendOrderEmail(env, {
          from: 'Idexcy <orders@idexcy.com>',
          to: [order.email],
          subject: 'Your Idexcy Order #' + orderId + ' Update',
          html: '<div style="font-family:Arial,sans-serif"><h1>IDEXCY</h1><p>Hi ' +
            escapeHtml(order.customer_name || 'there') + ',</p><h2>Your order is now ' +
            escapeHtml(orderStatus) + '</h2><p>' + escapeHtml(messages[orderStatus]) +
            '</p><p><strong>Order #:</strong> ' + order.id + '</p><p><strong>Status:</strong> ' +
            escapeHtml(orderStatus) + '</p><p><strong>Order Total:</strong> ₹' +
            Number(order.amount).toFixed(2) + '</p></div>',
        });
        emailSent = true;
      } catch (emailError) {
        console.error('Order status email failed:', emailError);
      }
      return json({ success: true, message: 'Order status updated successfully.', orderId, order_status: orderStatus, emailSent }, 200, corsHeaders);
    } catch (err) {
      console.error('Order status error:', err);
      return json({ success: false, message: 'Unable to update order status.' }, 500, corsHeaders);
    }
  }

  return null;
}
