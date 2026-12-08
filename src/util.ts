export interface Env {
  DB: D1Database;
  OAUTH_KV: KVNamespace;
  MEDIA?: R2Bucket;
  IG_APP_ID: string;
  IG_APP_SECRET: string;
  OWNER_PASSWORD: string;
  SESSION_SECRET: string;
  PUBLIC_URL?: string;
  TZ_OFFSET_MIN?: string;
  GRAPH_BASE?: string;
  CALL_BUDGET?: string;
  IG_API_BASE?: string;
  OAUTH_PROVIDER?: any;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export const esc = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const a = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(s: string): Uint8Array {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomId(bytes = 18): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function subKey(env: Env, label: string): Promise<ArrayBuffer> {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32)
    throw new Error('SESSION_SECRET ausente ou curto demais (mínimo 32 caracteres).');
  return crypto.subtle.digest('SHA-256', enc.encode(label + ':' + env.SESSION_SECRET));
}

export async function derived(env: Env, label: string): Promise<string> {
  return b64url(await subKey(env, label));
}

async function hmacKey(env: Env) {
  return crypto.subtle.importKey('raw', await subKey(env, 'cookie'), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

export async function sign(env: Env, payload: string): Promise<string> {
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(payload));
  return payload + '.' + b64url(sig);
}

export async function verify(env: Env, token: string): Promise<string | null> {
  const i = token.lastIndexOf('.');
  if (i < 1) return null;
  const payload = token.slice(0, i);
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(env), fromB64url(token.slice(i + 1)), enc.encode(payload));
  return ok ? payload : null;
}

async function aesKey(env: Env) {
  return crypto.subtle.importKey('raw', await subKey(env, 'token-encryption'), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encrypt(env: Env, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env), enc.encode(text));
  return b64url(iv) + '.' + b64url(ct);
}

export async function decrypt(env: Env, blob: string): Promise<string> {
  const [iv, ct] = blob.split('.');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(iv) }, await aesKey(env), fromB64url(ct));
  return dec.decode(pt);
}

/** Constant-time-ish string comparison via HMAC of both sides. */
export async function safeEqual(env: Env, a: string, b: string): Promise<boolean> {
  const k = await hmacKey(env);
  const [x, y] = await Promise.all([
    crypto.subtle.sign('HMAC', k, enc.encode(a)),
    crypto.subtle.sign('HMAC', k, enc.encode(b)),
  ]);
  return b64url(x) === b64url(y);
}

export function origin(env: Env, req?: Request): string {
  if (env.PUBLIC_URL) return env.PUBLIC_URL.replace(/\/$/, '');
  if (req) return new URL(req.url).origin;
  throw new Error('PUBLIC_URL não configurada.');
}

export function tzOffsetMs(env: Env): number {
  return Number(env.TZ_OFFSET_MIN ?? '-180') * 60_000;
}

/** 'YYYY-MM-DD' for the local day (per TZ_OFFSET_MIN) containing ms. */
export function localDay(env: Env, ms: number): string {
  return new Date(ms + tzOffsetMs(env)).toISOString().slice(0, 10);
}

/** Unix seconds of local midnight of day 'YYYY-MM-DD'. */
export function dayStartUnix(env: Env, day: string): number {
  return Math.floor((Date.parse(day + 'T00:00:00Z') - tzOffsetMs(env)) / 1000);
}

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(day + 'T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
}

export function html(body: string, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Content-Security-Policy', "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' https: data:; frame-ancestors 'none'");
  headers.set('Referrer-Policy', 'no-referrer');
  return new Response(body, { ...init, headers });
}

export function page(title: string, inner: string): string {
  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
:root{--blue:#2B3F9E;--ink:#1d2433;--mut:#5b6475;--bg:#f6f3ec;--card:#fff;--line:#e6e1d6;--bad:#b3261e;--ok:#1f7a4d}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--ink)}
main{max-width:760px;margin:0 auto;padding:32px 20px}
h1{font-size:24px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 10px}p{margin:8px 0}.mut{color:var(--mut)}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px;margin:14px 0}
.btn{display:inline-block;border:0;border-radius:8px;padding:10px 16px;background:var(--blue);color:#fff;font:inherit;font-weight:600;text-decoration:none;cursor:pointer}
.btn.sec{background:#fff;color:var(--blue);border:1px solid var(--blue)}.btn.bad{background:#fff;color:var(--bad);border:1px solid var(--bad)}
input[type=password],input[type=text]{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;font:inherit;margin:6px 0 12px}
table{width:100%;border-collapse:collapse}td,th{padding:10px 6px;border-bottom:1px solid var(--line);text-align:left;vertical-align:middle}th{font-size:13px;color:var(--mut);font-weight:600}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.av{width:36px;height:36px;border-radius:50%;object-fit:cover;background:var(--line)}
.warn{background:#fff6e0;border-color:#f0d48a}.err{color:var(--bad)}.ok{color:var(--ok)}
code{background:#efeae0;padding:1px 5px;border-radius:4px}
</style><main>${inner}</main></html>`;
}

export function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

/* ------------------------------------------------------------- files */
// Media for publishing lives in R2 when the MEDIA bucket is bound, else in KV (25 MB max per file).

export const KV_MAX = 25 * 1024 * 1024;

export async function putFile(env: Env, key: string, bytes: Uint8Array, type: string) {
  if (env.MEDIA) {
    await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: type } });
  } else {
    if (bytes.length > KV_MAX)
      throw new Error('Arquivo maior que 25 MB: ative o R2 no servidor (veja o LEIAME) ou envie um arquivo menor.');
    await env.OAUTH_KV.put('file:' + key, bytes, { metadata: { type }, expirationTtl: 31 * 86400 });
  }
}

export async function deleteFiles(env: Env, keys: string[]) {
  if (env.MEDIA) await env.MEDIA.delete(keys);
  else await Promise.all(keys.map((k) => env.OAUTH_KV.delete('file:' + k)));
}

export async function serveFile(env: Env, key: string, req: Request): Promise<Response> {
  let data: ArrayBuffer;
  let type: string;
  if (env.MEDIA) {
    const obj = await env.MEDIA.get(key);
    if (!obj) return new Response('Not found', { status: 404 });
    type = obj.httpMetadata?.contentType || 'application/octet-stream';
    data = await obj.arrayBuffer();
  } else {
    const r = await env.OAUTH_KV.getWithMetadata<{ type: string }>('file:' + key, 'arrayBuffer');
    if (!r.value) return new Response('Not found', { status: 404 });
    type = r.metadata?.type || 'application/octet-stream';
    data = r.value;
  }
  const h = new Headers({ 'Content-Type': type, 'Cache-Control': 'public, max-age=86400', 'Accept-Ranges': 'bytes' });
  const size = data.byteLength;
  const m = (req.headers.get('Range') || '').match(/^bytes=(\d*)-(\d*)$/);
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    let end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      h.set('Content-Range', `bytes */${size}`);
      return new Response(null, { status: 416, headers: h });
    }
    h.set('Content-Range', `bytes ${start}-${end}/${size}`);
    h.set('Content-Length', String(end - start + 1));
    return new Response(req.method === 'HEAD' ? null : data.slice(start, end + 1), { status: 206, headers: h });
  }
  h.set('Content-Length', String(size));
  return new Response(req.method === 'HEAD' ? null : data, { headers: h });
}
