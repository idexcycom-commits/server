const encoder = new TextEncoder();

function encode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
}
function decode(value) {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
async function getKey(secret) {
  if (!secret || secret.length < 32) throw new Error("AUTH_TOKEN_SECRET must be a random secret of at least 32 characters.");
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
export async function createAuthToken(env, user) {
  const now = Math.floor(Date.now() / 1000);
  const header = encode(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = encode(encoder.encode(JSON.stringify({ sub: String(user.id), iat: now, exp: now + 604800 })));
  const unsigned = header + "." + payload;
  const signature = await crypto.subtle.sign("HMAC", await getKey(env.AUTH_TOKEN_SECRET), encoder.encode(unsigned));
  return unsigned + "." + encode(new Uint8Array(signature));
}
export async function authenticateRequest(request, env) {
  const parts = (request.headers.get("Authorization") || "").trim().split(" ").filter(Boolean);
  if (parts.length !== 2 || parts[0].toLowerCase() !== "bearer") return null;
  try {
    const tokenParts = parts[1].split(".");
    if (tokenParts.length !== 3) return null;
    const valid = await crypto.subtle.verify("HMAC", await getKey(env.AUTH_TOKEN_SECRET), decode(tokenParts[2]), encoder.encode(tokenParts[0] + "." + tokenParts[1]));
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(decode(tokenParts[1])));
    const now = Math.floor(Date.now() / 1000);
    if (!payload.sub || !Number.isFinite(payload.exp) || payload.exp <= now || payload.iat > now + 60) return null;
    const user = await env.d1_server.prepare("SELECT id, name, email, is_admin, email_verified FROM users WHERE id = ?").bind(payload.sub).first();
    return user && Number(user.email_verified) === 1 ? user : null;
  } catch (error) {
    if (error && String(error.message).includes("AUTH_TOKEN_SECRET")) throw error;
    return null;
  }
}
