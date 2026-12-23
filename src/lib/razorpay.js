const encoder = new TextEncoder();

export async function verifyRazorpaySignature(env, orderId, paymentId, signature) {
  if (!env.RAZORPAY_KEY_SECRET) throw new Error("RAZORPAY_KEY_SECRET is not configured.");
  if (typeof orderId !== "string" || typeof paymentId !== "string" || typeof signature !== "string") return false;
  if (!/^pay_[A-Za-z0-9]+$/.test(paymentId) || !/^order_[A-Za-z0-9]+$/.test(orderId) || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.RAZORPAY_KEY_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(orderId + "|" + paymentId)));
  const expected = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

export async function fetchVerifiedRazorpayPayment(env, details, expectedAmountPaise, expectedUserId) {
  const orderId = details?.razorpay_order_id;
  const paymentId = details?.razorpay_payment_id;
  if (!(await verifyRazorpaySignature(env, orderId, paymentId, details?.razorpay_signature))) {
    throw new Error("Razorpay payment signature is invalid.");
  }
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) throw new Error("Razorpay credentials are not configured.");
  const authorization = "Basic " + btoa(env.RAZORPAY_KEY_ID + ":" + env.RAZORPAY_KEY_SECRET);
  const [paymentResponse, orderResponse] = await Promise.all([
    fetch("https://api.razorpay.com/v1/payments/" + encodeURIComponent(paymentId), { headers: { Authorization: authorization } }),
    fetch("https://api.razorpay.com/v1/orders/" + encodeURIComponent(orderId), { headers: { Authorization: authorization } }),
  ]);
  const [payment, order] = await Promise.all([
    paymentResponse.json().catch(() => ({})),
    orderResponse.json().catch(() => ({})),
  ]);
  if (!paymentResponse.ok || !orderResponse.ok) throw new Error("Unable to confirm payment with Razorpay.");
  if (payment.order_id !== orderId || payment.status !== "captured") throw new Error("Payment is not captured for this Razorpay order.");
  if (payment.currency !== "INR" || order.currency !== "INR") throw new Error("Only INR payments are accepted.");
  if (order.status !== "paid") throw new Error("Razorpay order is not marked as paid.");
  if (expectedUserId != null && String(order.notes?.user_id) !== String(expectedUserId)) throw new Error("This payment order does not belong to the signed-in account.");
  if (Number(order.amount) !== Number(payment.amount)) throw new Error("Payment amount does not match the Razorpay order.");
  if (expectedAmountPaise != null && Number(payment.amount) !== Number(expectedAmountPaise)) throw new Error("Payment amount does not match the cart total.");
  return payment;
}
