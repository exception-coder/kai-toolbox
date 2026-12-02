import { createHmac, timingSafeEqual } from 'node:crypto';

const base64url = /^[A-Za-z0-9_-]+$/;
const decimalId = /^[1-9][0-9]{0,39}$/;

export function readAilyUser(token, channel) {
  if (typeof token !== 'string' || token.length > 8192) return null;
  const segments = token.split('.');
  if (segments.length !== 3 || !segments.every(part => base64url.test(part))) return null;
  const [header, body, signature] = segments;
  const expected = createHmac('sha256', channel.ailySecret).update(header + '.' + body).digest();
  const received = Buffer.from(signature, 'base64url');
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null;

  try {
    if (JSON.parse(Buffer.from(header, 'base64url').toString('utf8'))?.alg !== 'HS256') return null;
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'), (key, value, context) => {
      // 飞书的数字 ID 可以超过 JS 安全整数，须使用签名载荷里的原始十进制值。
      if ((key === 'user_id' || key === 'tenant_id') && typeof value === 'number') return context.source;
      return value;
    });
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(claims.exp) || claims.exp <= now) return null;
    if (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > now)) return null;
    if (claims.tenant_id !== channel.ailyTenant || claims.agent_id !== channel.ailyAgent) return null;
    return typeof claims.user_id === 'string' && decimalId.test(claims.user_id)
      ? 'aily:' + claims.user_id : null;
  } catch {
    return null;
  }
}
