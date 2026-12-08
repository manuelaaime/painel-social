// End-to-end test against `wrangler dev` (port 8787) and the fake Instagram (port 8788).
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const B = 'http://localhost:8787';
const jar = {};
const cookieHeader = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
function keep(res) {
  for (const c of res.headers.getSetCookie?.() || []) {
    const [kv] = c.split(';');
    const i = kv.indexOf('=');
    jar[kv.slice(0, i)] = kv.slice(i + 1);
  }
}
async function req(path, opts = {}) {
  const res = await fetch(B + path, { redirect: 'manual', ...opts, headers: { Cookie: cookieHeader(), ...(opts.headers || {}) } });
  keep(res);
  return res;
}
const form = (o) => {
  const f = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) (Array.isArray(v) ? v : [v]).forEach((x) => f.append(k, x));
  return { method: 'POST', body: f, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } };
};
const ok = (name) => console.log('✔', name);

// 1. Admin needs login
let r = await req('/admin');
assert.match(await r.text(), /Digite a senha/);
r = await req('/login', form({ password: 'errada', next: '/admin' }));
assert.equal(r.status, 401);
r = await req('/login', form({ password: 'senha-de-teste', next: '/admin' }));
assert.equal(r.status, 303);
r = await req('/admin');
let t = await r.text();
assert.match(t, /Nenhuma conta ainda/);
ok('login and admin page');

// 2. Connect an Instagram account
r = await req('/ig/connect');
assert.equal(r.status, 302);
const loc = new URL(r.headers.get('Location'));
assert.equal(loc.host, 'www.instagram.com');
assert.equal(loc.searchParams.get('redirect_uri'), B + '/ig/callback');
r = await req('/ig/callback?code=abc%23_&state=wrong');
assert.match(decodeURIComponent(r.headers.get('Location')), /expirou/);
r = await req(`/ig/callback?code=abc%23_&state=${loc.searchParams.get('state')}`);
assert.match(decodeURIComponent(r.headers.get('Location')).replace(/\+/g, ' '), /@cliente_um conectada/);
t = await (await req('/admin')).text();
assert.match(t, /@cliente_um/);
assert.match(t, /1520 seguidores/);
ok('instagram account connected');

// 3. MCP needs a token
r = await fetch(B + '/mcp', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
assert.equal(r.status, 401);
assert.match(r.headers.get('WWW-Authenticate') || '', /resource_metadata/);
const prm = await (await fetch(B + '/.well-known/oauth-protected-resource/mcp')).json();
assert.equal(prm.resource, B + '/mcp');
ok('mcp challenge + resource metadata');

// 4. OAuth like claude.ai: register, authorize (consent), token
const redirect = 'https://claude.ai/api/mcp/auth_callback';
r = await fetch(B + '/register', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
});
const client = await r.json();
assert.ok(client.client_id, JSON.stringify(client));
const verifier = crypto.randomBytes(32).toString('base64url');
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
const q = new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'st1', scope: 'painel', resource: B + '/mcp' });
r = await req('/authorize?' + q);
t = await r.text();
assert.equal(r.status, 200, t.slice(0, 300));
assert.match(t, /Permitir que Claude/);
const handle = t.match(/name="handle" value="([^"]+)"/)[1];
r = await req('/authorize?' + q, form({ handle, decision: 'approve', scope: 'painel' }));
assert.equal(r.status, 302, await r.text());
const back = new URL(r.headers.get('Location'));
assert.equal(back.origin + back.pathname, redirect);
assert.equal(back.searchParams.get('state'), 'st1');
r = await fetch(B + '/oauth/token', form({ grant_type: 'authorization_code', code: back.searchParams.get('code'), redirect_uri: redirect, client_id: client.client_id, code_verifier: verifier, resource: B + '/mcp' }));
const tok = await r.json();
assert.ok(tok.access_token, JSON.stringify(tok));
ok('oauth authorization code + PKCE');

// 5. MCP calls
let id = 0;
async function rpc(method, params) {
  const res = await fetch(B + '/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + tok.access_token },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  });
  assert.equal(res.status, 200);
  return (await res.json()).result;
}
const call = async (name, args = {}) => {
  const res = await rpc('tools/call', { name, arguments: args });
  if (res.isError) return { erro: res.content[0].text };
  return res.structuredContent;
};

const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
assert.equal(init.protocolVersion, '2025-06-18');
const n202 = await fetch(B + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok.access_token }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
assert.equal(n202.status, 202);
const tools = (await rpc('tools/list', {})).tools.map((x) => x.name);
assert.deepEqual(tools, ['listar_contas', 'sincronizar', 'metricas_diarias', 'posts_recentes', 'enviar_midia', 'agendar_post', 'listar_agendados', 'cancelar_agendado', 'limite_publicacao']);
ok('initialize, tools/list');

let out = await call('listar_contas');
assert.equal(out.contas[0].usuario, '@cliente_um');
out = await call('sincronizar', { conta: '@cliente_um', dias: 14 });
console.log('  sincronizar →', JSON.stringify(out.resultados[0]));
assert.ok(out.resultados[0].dias_atualizados >= 1);
out = await call('metricas_diarias', { conta: 'cliente_um' });
console.log('  dias com dados:', out.dias.length, 'exemplo:', JSON.stringify(out.dias.at(-2)));
assert.ok(out.dias.some((d) => d.alcance > 0 && d.novos_seguidores != null));
assert.equal(out.dias.at(-1).seguidores, 1520);
out = await call('posts_recentes', { conta: 'cliente_um' });
console.log('  posts:', out.posts.map((p) => `${p.tipo}:${p.alcance}/${p.curtidas}`).join(' '));
assert.ok(out.posts.length >= 3);
assert.ok(out.posts.find((p) => p.id === 'm2').alcance > 0, 'reel metrics via fallback');
out = await call('metricas_diarias', { conta: 'naoexiste' });
assert.match(out.erro, /não está conectada/);
ok('sync + metrics + posts');

// upload: PNG refused, JPEG accepted and served
out = await call('enviar_midia', { base64: 'data:image/png;base64,iVBORw0KGgo=' });
assert.match(out.erro, /Tipo não aceito/);
const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
out = await call('enviar_midia', { base64: 'data:image/jpeg;base64,' + jpg.toString('base64'), nome: 'arte.jpg' });
const imgUrl = out.url;
r = await fetch(imgUrl);
assert.equal(r.headers.get('content-type'), 'image/jpeg');
assert.deepEqual(Buffer.from(await r.arrayBuffer()), jpg);
r = await fetch(imgUrl, { headers: { Range: 'bytes=2-5' } });
assert.equal(r.status, 206);
assert.deepEqual(Buffer.from(await r.arrayBuffer()), jpg.subarray(2, 6));
const vid = await call('enviar_midia', { base64: Buffer.from('fakevideo').toString('base64'), tipo: 'video/mp4' });
ok('media upload + public serving');

// publish now: feed image
out = await call('agendar_post', { conta: '@cliente_um', formato: 'feed', midias: [imgUrl], legenda: 'Teste #um' });
assert.equal(out.agendamento.status, 'publicado', JSON.stringify(out));
assert.match(out.agendamento.link, /instagram.com/);
// carousel now
out = await call('agendar_post', { conta: '@cliente_um', formato: 'carrossel', midias: [imgUrl, imgUrl, imgUrl], legenda: 'Carrossel' });
assert.equal(out.agendamento.status, 'publicado', JSON.stringify(out));
// reels now: video still processing on first look
out = await call('agendar_post', { conta: '@cliente_um', formato: 'reels', midias: [vid.url], legenda: 'Reel' });
assert.equal(out.agendamento.status, 'processando', JSON.stringify(out));
const reelId = out.agendamento.id;
// story with image
out = await call('agendar_post', { conta: '@cliente_um', formato: 'story', midias: [imgUrl], legenda: 'ignorada' });
assert.equal(out.agendamento.status, 'publicado');
assert.equal(out.agendamento.legenda, null);
// validation
out = await call('agendar_post', { conta: '@cliente_um', formato: 'carrossel', midias: [imgUrl] });
assert.match(out.erro, /2 a 10/);
out = await call('agendar_post', { conta: '@cliente_um', formato: 'feed', midias: ['http://inseguro/x.jpg'] });
assert.match(out.erro, /https/);
out = await call('agendar_post', { conta: '@cliente_um', formato: 'feed', midias: [imgUrl], quando: 'amanhã' });
assert.match(out.erro, /Data inválida/);
// future post, then cancel
out = await call('agendar_post', { conta: '@cliente_um', formato: 'feed', midias: [imgUrl], legenda: 'Depois', quando: new Date(Date.now() + 86400000).toISOString() });
assert.equal(out.agendamento.status, 'agendado');
const fut = out.agendamento.id;
out = await call('cancelar_agendado', { id: fut });
assert.equal(out.cancelado, fut);
out = await call('cancelar_agendado', { id: fut });
assert.ok(out.erro);
ok('publish feed/carousel/story, reels processing, validation, cancel');

// cron finishes the reel
r = await fetch(B + '/__scheduled?cron=' + encodeURIComponent('*/5 * * * *'));
assert.equal(r.status, 200);
await new Promise((s) => setTimeout(s, 1500));
out = await call('listar_agendados', { conta: '@cliente_um' });
const reel = out.fila.find((s) => s.id === reelId);
assert.equal(reel.status, 'publicado', JSON.stringify(reel));
console.log('  fila:', out.fila.map((s) => `${s.formato}:${s.status}`).join(' '));
out = await call('limite_publicacao', { conta: '@cliente_um' });
assert.equal(out.limite_24h, 100);
ok('cron publishes processed video, queue, limit');

// hourly cron runs without error
r = await fetch(B + '/__scheduled?cron=' + encodeURIComponent('0 * * * *'));
assert.equal(r.status, 200);
ok('hourly cron');

// admin sync + csrf
t = await (await req('/admin')).text();
const csrf = t.match(/name="csrf" value="([^"]+)"/)[1];
const accId = t.match(/name="id" value="([^"]+)"/)[1];
r = await req('/admin/sync', form({ csrf: 'bad', id: accId }));
assert.equal(r.status, 400);
r = await req('/admin/sync', form({ csrf, id: accId }));
assert.match(decodeURIComponent(r.headers.get('Location')).replace(/\+/g, ' '), /atualizados/);
ok('admin sync with csrf');

// public pages
assert.equal((await fetch(B + '/privacidade')).status, 200);
assert.equal((await fetch(B + '/exclusao-de-dados')).status, 200);
assert.equal((await fetch(B + '/m/../../etc')).status, 404);
assert.equal((await fetch(B + '/admin/sync', { method: 'POST' })).status, 404);
ok('public pages and guards');

// disconnect wipes data
r = await req('/admin/disconnect', form({ csrf, id: accId }));
out = await call('listar_contas');
assert.equal(out.contas.length, 0);
ok('disconnect');
console.log('\nTODOS OS TESTES PASSARAM');
