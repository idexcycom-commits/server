const encoder = new TextEncoder();

export async function verifyRazorpaySignature(env, orderId, paymentId, signature) {
  if (!env.RAZORPAY_KEY_SECRET) throw new Error("RAZORPAY_KEY_SECRET is not configured.");
  if (!orderId || !paymentId || !signature) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.RAZORPAY_KEY_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(orderId + "|" + paymentId)));
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  const expected = btoa(binary);
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

export async function fetchVerifiedRazorpayPayment(env, details, expectedAmountPaise) {
  const orderId = details?.razorpay_order_id;
  const paymentId = details?.razorpay_payment_id;
  if (!(await verifyRazorpaySignature(env, orderId, paymentId, details?.razorpay_signature))) {
    throw new Error("Razorpay payment signature is invalid.");
  }
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) throw new Error("Razorpay credentials are not configured.");
  const auth = btoa(env.RAZORPAY_KEY_ID + ":" + env.RAZORPAY_KEY_SECRET);
  const response = await fetch("https://api.razorpay.com/v1/payments/" + encodeURIComponent(paymentId), {
    headers: { Authorization: "Basic " + auth },
  });
  const payment = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("Unable to confirm payment with Razorpay.");
  if (payment.order_id !== orderId || payment.status !== "captured") throw new Error("Payment is not captured for this Razorpay order.");
  if (expectedAmountPaise != null && Number(payment.amount) !== Number(expectedAmountPaise)) throw new Error("Payment amount does not match the order total.");
  return payment;
}
