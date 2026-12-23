const encoder = new TextEncoder();
const TOKEN_LIFETIME_SECONDS = 7 * 24 * 60 * 60;

function encode(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('=', '').replaceAll('+', '-').replaceAll('/', '_');
}
function decode(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid token encoding.');
  const normalized = value.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
async function getKey(secret) {
  if (typeof secret !== 'string' || encoder.encode(secret).length < 32) {
    throw new Error('AUTH_TOKEN_SECRET must be a random secret of at least 32 bytes.');
  }
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
export async function createAuthToken(env, user) {
  const now = Math.floor(Date.now() / 1000);
  const header = encode(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload = encode(encoder.encode(JSON.stringify({ sub: String(user.id), iat: now, exp: now + TOKEN_LIFETIME_SECONDS })));
  const unsigned = header + '.' + payload;
  const signature = await crypto.subtle.sign('HMAC', await getKey(env.AUTH_TOKEN_SECRET), encoder.encode(unsigned));
  return unsigned + '.' + encode(new Uint8Array(signature));
}
export async function authenticateRequest(request, env) {
  const parts = (request.headers.get('Authorization') || '').trim().split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') return null;
  try {
    const tokenParts = parts[1].split('.');
    if (tokenParts.length !== 3) return null;
    const header = JSON.parse(new TextDecoder().decode(decode(tokenParts[0])));
    if (header.alg !== 'HS256' || header.typ !== 'JWT') return null;

    const valid = await crypto.subtle.verify(
      'HMAC',
      await getKey(env.AUTH_TOKEN_SECRET),
      decode(tokenParts[2]),
      encoder.encode(tokenParts[0] + '.' + tokenParts[1])
    );
    if (!valid) return null;

    const payload = JSON.parse(new TextDecoder().decode(decode(tokenParts[1])));
    const now = Math.floor(Date.now() / 1000);
    if (
      typeof payload.sub !== 'string' ||
      !/^[1-9]\d*$/.test(payload.sub) ||
      !Number.isSafeInteger(payload.iat) ||
      !Number.isSafeInteger(payload.exp) ||
      payload.iat > now + 60 ||
      payload.exp <= now ||
      payload.exp <= payload.iat ||
      payload.exp - payload.iat > TOKEN_LIFETIME_SECONDS
    ) return null;

    const user = await env.d1_server.prepare(
      'SELECT id, name, email, is_admin, email_verified FROM users WHERE id = ?'
    ).bind(payload.sub).first();
    return user && Number(user.email_verified) === 1 ? user : null;
  } catch (error) {
    if (error && String(error.message).includes('AUTH_TOKEN_SECRET')) throw error;
    return null;
  }
}
