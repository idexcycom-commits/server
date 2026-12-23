import { createAuthToken } from "../lib/auth.js";
const json = (body, status = 200, corsHeaders = {}) =>
  Response.json(body, { status, headers: corsHeaders });

const PBKDF2_ITERATIONS = 100000;

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const derivedBits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" }, keyMaterial, 256);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(new Uint8Array(derivedBits))}`;
}

async function verifyPassword(password, storedHash) {
  if (!storedHash?.startsWith("pbkdf2$")) return false;
  const [, iterations, saltBase64, hashBase64] = storedHash.split("$");
  const salt = base64ToBytes(saltBase64);
  const expected = base64ToBytes(hashBase64);
  const keyMaterial = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const derivedBits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: Number(iterations), hash: "SHA-256" }, keyMaterial, 256);
  const derived = new Uint8Array(derivedBits);
  if (derived.length !== expected.length) return false;
  let difference = 0;
  for (let i = 0; i < derived.length; i++) difference |= derived[i] ^ expected[i];
  return difference === 0;
}

async function sendResendEmail(env, payload) {
  if (!env.RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY is not configured in the Worker environment.");
  }

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const responseText = await response.text();
  let responseBody;
  try {
    responseBody = responseText ? JSON.parse(responseText) : {};
  } catch {
    responseBody = { raw: responseText };
  }

  if (!response.ok) {
    console.error("Resend API error:", response.status, responseBody);
    throw new Error(responseBody?.message || responseBody?.error || `Resend API returned HTTP ${response.status}`);
  }

  console.log("Resend email accepted:", responseBody?.id || "no message id returned");
  return responseBody;
}

async function verifyEmail(request, env, corsHeaders) {
  const { email, code } = await request.json();
  const normalizedEmail = String(email || "").trim().toLowerCase();
  // Accept a pasted OTP with spaces or hyphens, while preserving leading zeroes.
  const normalizedCode = String(code || "").replace(/\\D/g, "");
  if (!normalizedEmail || normalizedCode.length !== 6) return json({ success: false, message: "Enter the six-digit verification code sent to your email." }, 400, corsHeaders);

  const verification = await env.d1_server.prepare(`SELECT * FROM email_verifications WHERE email = ? AND code = ?`).bind(normalizedEmail, normalizedCode).first();
  if (!verification) return json({ success: false, message: "Invalid verification code." }, 400, corsHeaders);

  if (new Date(verification.expires_at) < new Date()) {
    await env.d1_server.prepare(`DELETE FROM email_verifications WHERE id = ?`).bind(verification.id).run();
    return json({ success: false, message: "Verification code has expired." }, 400, corsHeaders);
  }

  await env.d1_server.prepare(`UPDATE users SET email_verified = 1 WHERE id = ?`).bind(verification.user_id).run();
  await env.d1_server.prepare(`DELETE FROM email_verifications WHERE user_id = ?`).bind(verification.user_id).run();
  const user = await env.d1_server.prepare(`SELECT id, name, email, is_admin FROM users WHERE id = ?`).bind(verification.user_id).first();
  const token = await createAuthToken(env, user);
  return json({ success: true, message: "Email verified successfully.", user, token }, 200, corsHeaders);
}

async function register(request, env, corsHeaders) {
  const { name, email, password } = await request.json();
  const normalizedEmail = String(email || "").trim().toLowerCase();
  if (!String(name || "").trim() || !normalizedEmail || typeof password !== "string" || password.length < 6 || password.length > 128) return json({ success: false, message: "Name, valid email and password are required." }, 400, corsHeaders);

  const existingUser = await env.d1_server.prepare(`SELECT id FROM users WHERE email = ?`).bind(normalizedEmail).first();
  if (existingUser) return json({ success: false, message: "Email is already registered." }, 409, corsHeaders);

  const passwordHash = await hashPassword(password);
  const insertUser = await env.d1_server.prepare(`INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)`).bind(String(name).trim(), normalizedEmail, passwordHash).run();
  const userId = insertUser.meta.last_row_id;
  const randomCode = new Uint32Array(1);
  crypto.getRandomValues(randomCode);
  const code = String(100000 + (randomCode[0] % 900000));
  const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  await env.d1_server.prepare(`DELETE FROM email_verifications WHERE email = ?`).bind(normalizedEmail).run();
  await env.d1_server.prepare(`INSERT INTO email_verifications (user_id, email, code, expires_at) VALUES (?, ?, ?, ?)`).bind(userId, normalizedEmail, code, expires).run();

  try {
    await sendResendEmail(env, {
      from: "Idexcy <orders@idexcy.com>",
      to: [normalizedEmail],
      subject: "Verify your Email",
      html: `<div style="font-family:Arial,sans-serif"><h2>Welcome to Idexcy</h2><p>Thank you for creating your account.</p><p>Your verification code is:</p><h1 style="letter-spacing:5px;">${code}</h1><p>This code will expire in <strong>10 minutes</strong>.</p><p>If you didn't create this account, you can safely ignore this email.</p></div>`,
    });
  } catch (emailError) {
    console.error("Registration verification email failed:", emailError);
    return json({ success: false, message: "Account was created, but the verification email could not be sent. Please contact support to complete verification." }, 503, corsHeaders);
  }

  return json({ success: true, message: "Registration successful. Please verify your email.", requiresVerification: true }, 200, corsHeaders);
}

async function login(request, env, corsHeaders) {
  const { email, password } = await request.json();
  if (!email || !password) return json({ success: false, message: "Email and password are required" }, 400, corsHeaders);

  const cleanEmail = String(email || "").trim().toLowerCase();
  const user = await env.d1_server.prepare(`SELECT id, name, email, is_admin, email_verified, password_hash FROM users WHERE email = ?`).bind(cleanEmail).first();
  if (!user) return json({ success: false, message: "Invalid email or password" }, 401, corsHeaders);
  const passwordValid = await verifyPassword(password, user.password_hash);
  if (!passwordValid) return json({ success: false, message: "Invalid email or password" }, 401, corsHeaders);
  if (Number(user.email_verified) !== 1) return json({ success: false, message: "Please verify your email before signing in." }, 403, corsHeaders);
  const token = await createAuthToken(env, user);
  return json({ success: true, user: { id: user.id, name: user.name, email: user.email, is_admin: user.is_admin }, token }, 200, corsHeaders);
}

export async function handleAuth(request, env, url, corsHeaders) {
  if (request.method !== "POST") return null;
  try {
    if (url.pathname === "/api/register") return await register(request, env, corsHeaders);
    if (url.pathname === "/api/login") return await login(request, env, corsHeaders);
    if (url.pathname === "/api/verify-email") return await verifyEmail(request, env, corsHeaders);
    return null;
  } catch (err) {
    console.error("Auth error:", err);
    return json({ success: false, message: err.message || "Internal server error." }, 500, corsHeaders);
  }
}

export { hashPassword, verifyPassword, PBKDF2_ITERATIONS, sendResendEmail };
