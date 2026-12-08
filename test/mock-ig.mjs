// Fake Instagram Graph API for local tests. Logs every call to stdout as JSON lines.
import http from 'node:http';

const ACC = '17841400000000001';
let n = 0;
const containers = {};
export const calls = [];

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
const err = (res, code, message) => send(res, 400, { error: { message, code, type: 'OAuthException' } });

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  let body = '';
  for await (const c of req) body += c;
  const p = Object.fromEntries(req.method === 'POST' ? new URLSearchParams(body) : u.searchParams);
  const path = u.pathname;
  calls.push({ m: req.method, path, p });
  console.log(JSON.stringify({ m: req.method, path, p }));

  if (path === '/oauth/access_token')
    return send(res, 200, { data: [{ access_token: 'short-tok', user_id: ACC, permissions: 'x' }] });
  if (p.access_token === 'revoked') return send(res, 401, { error: { message: 'Error validating access token', code: 190 } });
  if (path === '/access_token') return send(res, 200, { access_token: 'long-tok', token_type: 'bearer', expires_in: 5184000 });
  if (path === '/refresh_access_token') return send(res, 200, { access_token: 'long-tok-2', expires_in: 5184000 });
  if (path === '/me')
    return send(res, 200, {
      user_id: ACC, id: 'app-scoped', username: 'cliente_um', name: 'Cliente Um', account_type: 'BUSINESS',
      followers_count: 1520, follows_count: 10, media_count: 3, profile_picture_url: 'https://example.com/p.jpg',
    });
  if (path === `/${ACC}/insights`) {
    const metrics = p.metric.split(',');
    if (metrics.includes('follower_count')) {
      const vals = [];
      for (let t = Number(p.since); t < Number(p.until); t += 86400)
        vals.push({ value: 5 + (t / 86400) % 7, end_time: new Date((t + 86400) * 1000).toISOString().replace('Z', '+0000') });
      return send(res, 200, { data: [{ name: 'follower_count', period: 'day', values: vals }] });
    }
    // 'saves' is "unsupported" here, to exercise the fallback.
    if (metrics.includes('saves')) return err(res, 100, '(#100) Param metric must be one of ...');
    return send(res, 200, {
      data: metrics.map((m, i) => ({ name: m, period: 'day', total_value: { value: 100 * (i + 1) + (Number(p.since) / 86400) % 50 } })),
    });
  }
  if (path === `/${ACC}/media` && req.method === 'GET')
    return send(res, 200, {
      data: [
        { id: 'm1', caption: 'Post 1 #marketing', media_type: 'IMAGE', media_product_type: 'FEED', timestamp: '2026-12-05T15:00:00+0000', permalink: 'https://instagram.com/p/1', media_url: 'https://example.com/1.jpg', like_count: 40, comments_count: 3 },
        { id: 'm2', caption: 'Reel', media_type: 'VIDEO', media_product_type: 'REELS', timestamp: '2026-12-03T15:00:00+0000', permalink: 'https://instagram.com/reel/2', thumbnail_url: 'https://example.com/2.jpg', like_count: 90, comments_count: 8 },
        { id: 'm3', caption: 'Carrossel', media_type: 'CAROUSEL_ALBUM', media_product_type: 'FEED', timestamp: '2026-12-01T15:00:00+0000', permalink: 'https://instagram.com/p/3', media_url: 'https://example.com/3.jpg', like_count: 55, comments_count: 1 },
      ],
    });
  if (path === `/${ACC}/stories`)
    return send(res, 200, { data: [{ id: 's1', media_type: 'IMAGE', timestamp: '2026-12-08T01:00:00+0000', media_url: 'https://example.com/s.jpg' }] });
  const mi = path.match(/^\/(m\d|s\d)\/insights$/);
  if (mi) {
    const metrics = p.metric.split(',');
    if (mi[1] === 'm2' && metrics.includes('saved') && metrics.length > 1) return err(res, 100, 'unsupported combo');
    return send(res, 200, { data: metrics.map((m, i) => ({ name: m, values: [{ value: 10 * (i + 1) }] })) });
  }
  if (path === `/${ACC}/media` && req.method === 'POST') {
    const id = 'c' + ++n;
    containers[id] = { video: !!p.video_url, polls: 0, p };
    return send(res, 200, { id });
  }
  const cs = path.match(/^\/(c\d+)$/);
  if (cs) {
    const c = containers[cs[1]];
    c.polls++;
    return send(res, 200, { status_code: c.video && c.polls < 2 ? 'IN_PROGRESS' : 'FINISHED', id: cs[1] });
  }
  if (path === `/${ACC}/media_publish`) return send(res, 200, { id: 'pub-' + p.creation_id });
  if (path.startsWith('/pub-')) return send(res, 200, { permalink: 'https://instagram.com/p/' + path.slice(1), id: path.slice(1) });
  if (path === `/${ACC}/content_publishing_limit`) return send(res, 200, { data: [{ quota_usage: 2, config: { quota_total: 100 } }] });
  return send(res, 404, { error: { message: 'mock: unknown ' + path, code: 1 } });
});

server.listen(8788, () => console.log('mock on 8788'));
