import { OAuthProvider, AuthorizationError } from '@cloudflare/workers-oauth-provider';
import { Env, esc, html, page, sign, verify, safeEqual, derived, origin, randomId, json, serveFile, deleteFiles } from './util';
import {
  authorizeUrl, exchangeCode, saveAccount, listAccounts, findAccount, syncAccount, refreshTokens, runDue, IgError,
} from './ig';
import { handleMcp } from './mcp';
import { ensureSchema } from './schema';

const SESSION_COOKIE = '__Host-ps_admin';
const SESSION_DAYS = 30;

/* ------------------------------------------------------------- session */

function cookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.get('Cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

async function session(req: Request, env: Env): Promise<string | null> {
  const raw = cookies(req)[SESSION_COOKIE];
  if (!raw) return null;
  const payload = await verify(env, decodeURIComponent(raw));
  if (!payload) return null;
  const [who, exp] = payload.split(':');
  return who === 'owner' && Number(exp) > Date.now() ? raw : null;
}

async function csrfFor(env: Env, sess: string) {
  return derived(env, 'csrf:' + sess);
}

async function checkCsrf(env: Env, sess: string, form: FormData) {
  return safeEqual(env, String(form.get('csrf') || ''), await csrfFor(env, sess));
}

function safeNext(v: unknown): string {
  const s = String(v || '/admin');
  return s.startsWith('/') && !s.startsWith('//') ? s : '/admin';
}

async function tooManyAttempts(req: Request, env: Env): Promise<boolean> {
  const ip = req.headers.get('CF-Connecting-IP') || 'local';
  const key = 'login-fail:' + ip;
  const n = Number((await env.OAUTH_KV.get(key)) || 0);
  return n >= 8;
}

async function noteFailure(req: Request, env: Env) {
  const ip = req.headers.get('CF-Connecting-IP') || 'local';
  const key = 'login-fail:' + ip;
  const n = Number((await env.OAUTH_KV.get(key)) || 0);
  await env.OAUTH_KV.put(key, String(n + 1), { expirationTtl: 900 });
}

function loginPage(next: string, error = '') {
  return html(page('Entrar', `
<h1>Painel Social · Servidor</h1>
<p class="mut">Área da dona do painel. Digite a senha definida na instalação.</p>
<div class="card">
<form method="post" action="/login">
<input type="hidden" name="next" value="${esc(next)}">
<label>Senha<input type="password" name="password" autocomplete="current-password" required autofocus></label>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<button class="btn">Entrar</button>
</form></div>`), { status: error ? 401 : 200 });
}

/* --------------------------------------------------------------- admin */

function fmtDate(ms: number | null) {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' });
}

async function adminPage(req: Request, env: Env, sess: string, msg = '', err = '') {
  const accs = await listAccounts(env);
  const csrf = await csrfFor(env, sess);
  const base = origin(env, req);
  const configured = env.IG_APP_ID && env.IG_APP_SECRET;
  const rows = accs.map((a) => {
    const days = Math.round((a.token_expires - Date.now()) / 86_400_000);
    const st = a.status === 'reconectar'
      ? `<span class="err">Precisa reconectar</span><br><small class="mut">${esc(a.status_msg)}</small>`
      : `<span class="ok">Ativa</span><br><small class="mut">acesso renova sozinho (${days} dias)</small>`;
    return `<tr>
<td><div class="row">${a.picture ? `<img class="av" src="${esc(a.picture)}" alt="">` : '<span class="av"></span>'}
<div><strong>@${esc(a.username)}</strong><br><small class="mut">${esc(a.account_type || '')} · ${a.followers ?? '—'} seguidores</small></div></div></td>
<td>${st}</td>
<td><small>${fmtDate(a.last_sync)}</small></td>
<td><div class="row">
<form method="post" action="/admin/sync"><input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="id" value="${esc(a.id)}"><button class="btn sec">Sincronizar</button></form>
<form method="post" action="/admin/disconnect" data-confirm><input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="id" value="${esc(a.id)}"><button class="btn bad">Desconectar</button></form>
</div></td></tr>`;
  }).join('');
  const pending = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM schedule WHERE status IN ('agendado','processando')`,
  ).first<{ n: number }>();
  const errors = await env.DB.prepare(
    `SELECT s.formato, s.error, s.publish_at, a.username FROM schedule s LEFT JOIN accounts a ON a.id=s.account_id
     WHERE s.status='erro' ORDER BY s.updated_at DESC LIMIT 5`,
  ).all<any>();
  return html(page('Painel Social · Servidor', `
<div class="row" style="justify-content:space-between"><div><h1>Painel Social · Servidor</h1>
<p class="mut">Contas do Instagram ligadas ao seu painel.</p></div>
<form method="post" action="/logout"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="btn sec">Sair</button></form></div>
${msg ? `<div class="card">${esc(msg)}</div>` : ''}${err ? `<div class="card warn err">${esc(err)}</div>` : ''}
${configured ? '' : `<div class="card warn"><strong>Falta configurar o app da Meta.</strong> Defina os segredos IG_APP_ID e IG_APP_SECRET (veja o LEIAME).</div>`}
<div class="card">
<h2 style="margin-top:0">Contas conectadas (${accs.length})</h2>
${accs.length ? `<table><tr><th>Conta</th><th>Acesso</th><th>Última sincronização</th><th></th></tr>${rows}</table>` : '<p class="mut">Nenhuma conta ainda.</p>'}
<p style="margin-top:16px"><a class="btn" href="/ig/connect">+ Conectar conta do Instagram</a></p>
<p class="mut"><small>O Instagram vai pedir login. Para conectar outra conta, entre com o usuário e a senha dela na tela do Instagram
(se ele entrar direto na conta errada, saia do instagram.com neste navegador e tente de novo). Cada conta precisa ser
<strong>profissional</strong> (Empresa ou Criador de conteúdo) e ter aceitado o convite de testadora no app da Meta.</small></p>
</div>
<div class="card"><h2 style="margin-top:0">Fila de publicação</h2>
<p>${pending?.n ?? 0} post(s) agendado(s) ou em processamento.</p>
${errors.results.length ? `<p class="err"><strong>Últimos erros:</strong></p><ul>${errors.results.map((e) =>
    `<li><small>@${esc(e.username)} · ${esc(e.formato)} · ${fmtDate(e.publish_at)}: ${esc(e.error)}</small></li>`).join('')}</ul>` : ''}
</div>
<div class="card"><h2 style="margin-top:0">Ligar ao Claude</h2>
<p>No claude.ai, em <strong>Configurações → Conectores → Adicionar conector personalizado</strong>, use:</p>
<p>Nome: <code>Painel Social</code><br>URL: <code>${esc(base)}/mcp</code></p>
<p class="mut"><small>Ao conectar, o Claude abre esta página para você autorizar com a sua senha.</small></p>
</div>
<div class="card"><h2 style="margin-top:0">Endereços para o app da Meta</h2>
<p><small>URI de redirecionamento do OAuth: <code>${esc(base)}/ig/callback</code><br>
Política de privacidade: <code>${esc(base)}/privacidade</code><br>
Exclusão de dados: <code>${esc(base)}/exclusao-de-dados</code></small></p></div>
<script>for(const f of document.querySelectorAll('form[data-confirm]'))f.addEventListener('submit',e=>{if(!confirm('Desconectar esta conta? Os posts agendados dela não serão publicados.'))e.preventDefault()})</script>
`));
}

/* -------------------------------------------------- claude.ai consent */

function consentPage(d: any, handle: string) {
  const scopes = (d.scope || []).map((s: string) =>
    `<input type="hidden" name="scope" value="${esc(s)}">`).join('');
  const who = d.clientDomain
    ? `publicado por <strong>${esc(d.clientDomain)}</strong>`
    : 'que se registrou sozinho (o nome não é verificado)';
  return page('Autorizar acesso', `
<h1>Permitir que ${esc(d.clientName)} use o Painel Social?</h1>
<div class="card">
<p>O app ${who} vai poder ler as métricas das suas contas do Instagram e agendar ou publicar posts nelas.</p>
<p>O acesso será enviado para <strong>${esc(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? '<p class="err"><strong>O acesso vai para um app neste computador.</strong> Continue só se você acabou de pedir isso.</p>' : ''}
<form method="post">
<input type="hidden" name="handle" value="${esc(handle)}">${scopes}
<div class="row"><button class="btn" name="decision" value="approve">Permitir</button>
<button class="btn sec" name="decision" value="deny">Recusar</button></div>
</form></div>`);
}

async function authorize(req: Request, env: Env): Promise<Response> {
  const sess = await session(req, env);
  const url = new URL(req.url);
  if (!sess) return loginPage(url.pathname + url.search);
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (req.method === 'GET') {
      const request = await oauth.parseAuthRequest(req);
      const details = await oauth.describeConsent(request);
      const consent = await oauth.beginConsent(request);
      consent.headers.set('Content-Type', 'text/html; charset=utf-8');
      return new Response(consentPage(details, consent.handle), { headers: consent.headers });
    }
    if (req.method === 'POST') {
      const form = await req.formData();
      const handle = String(form.get('handle'));
      if (form.get('decision') !== 'approve') {
        const denied = await oauth.denyConsent(req, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await oauth.approveConsent(req, handle, { scope: form.getAll('scope').map(String) });
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: 'owner',
        metadata: { label: 'Painel Social' },
        scope: approved.request.scope,
        props: { owner: true },
      });
      approved.headers.set('Location', redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }
    return new Response(null, { status: 405 });
  } catch (e) {
    if (e instanceof AuthorizationError && (e as any).redirectTo) return Response.redirect((e as any).redirectTo, 302);
    if (e instanceof AuthorizationError || (e as Error)?.name === 'CimdFetchError') {
      const m = e instanceof AuthorizationError ? (e as any).description || e.message : 'Não foi possível verificar este app.';
      return html(page('Erro', `<h1>Não deu para autorizar</h1><div class="card"><p>${esc(m)}</p><p>Volte ao Claude e tente conectar de novo.</p></div>`), { status: 400 });
    }
    throw e;
  }
}

/* -------------------------------------------------------------- routes */

async function app(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (path === '/authorize') return authorize(req, env);

  if (path.startsWith('/m/') && (req.method === 'GET' || req.method === 'HEAD')) {
    const key = path.slice(3);
    if (!/^[A-Za-z0-9_-]+\.(jpg|mp4|mov)$/.test(key)) return new Response('Not found', { status: 404 });
    return serveFile(env, key, req);
  }

  if (path === '/privacidade') {
    return html(page('Política de privacidade', `<h1>Política de privacidade</h1><div class="card">
<p>Este é um servidor pessoal do Painel Social, usado pela própria dona para gerenciar contas do Instagram que ela administra.</p>
<p>Guardamos, apenas para exibir métricas e publicar conteúdo a pedido da dona: o nome de usuário, nome e foto do perfil,
número de seguidores, métricas das contas e das publicações, legendas e as mídias enviadas para publicação. O token de acesso fica criptografado.</p>
<p>Nada é vendido nem compartilhado com terceiros. Os dados de uma conta são apagados quando ela é desconectada.
As mídias enviadas para publicação são apagadas em até 30 dias.</p>
<p>Para pedir a exclusão dos seus dados, veja <a href="/exclusao-de-dados">exclusão de dados</a>.</p></div>`));
  }
  if (path === '/exclusao-de-dados') {
    return html(page('Exclusão de dados', `<h1>Exclusão de dados</h1><div class="card">
<p>Para apagar todos os dados de uma conta do Instagram guardados aqui, a administradora desconecta a conta na área do servidor:
isso apaga o acesso, as métricas, os posts registrados e os agendamentos dessa conta.</p>
<p>Você também pode remover o acesso pelo próprio Instagram, em Configurações → Apps e sites.</p></div>`));
  }

  if (path === '/login' && req.method === 'POST') {
    const form = await req.formData();
    const next = safeNext(form.get('next'));
    if (await tooManyAttempts(req, env)) return loginPage(next, 'Muitas tentativas. Espere 15 minutos.');
    if (!env.OWNER_PASSWORD || !(await safeEqual(env, String(form.get('password') || ''), env.OWNER_PASSWORD))) {
      await noteFailure(req, env);
      return loginPage(next, 'Senha incorreta.');
    }
    const token = await sign(env, `owner:${Date.now() + SESSION_DAYS * 86_400_000}`);
    return new Response(null, {
      status: 303,
      headers: {
        Location: next,
        'Set-Cookie': `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`,
      },
    });
  }

  if (path === '/' ) return Response.redirect(origin(env, req) + '/admin', 302);

  // Everything below needs the owner's session.
  const sess = await session(req, env);
  if (!sess) {
    if (req.method === 'GET' && (path === '/admin' || path.startsWith('/ig/'))) return loginPage(path + url.search);
    return new Response('Not found', { status: 404 });
  }

  if (path === '/logout' && req.method === 'POST') {
    const form = await req.formData();
    if (!(await checkCsrf(env, sess, form))) return new Response('Bad request', { status: 400 });
    return new Response(null, {
      status: 303,
      headers: { Location: '/admin', 'Set-Cookie': `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0` },
    });
  }

  if (path === '/admin' && req.method === 'GET') {
    return adminPage(req, env, sess, url.searchParams.get('ok') || '', url.searchParams.get('erro') || '');
  }

  const back = (q: Record<string, string>) =>
    new Response(null, { status: 303, headers: { Location: '/admin?' + new URLSearchParams(q) } });

  if (path === '/ig/connect' && req.method === 'GET') {
    if (!env.IG_APP_ID || !env.IG_APP_SECRET) return back({ erro: 'Configure IG_APP_ID e IG_APP_SECRET primeiro.' });
    const state = randomId();
    await env.OAUTH_KV.put('ig-state:' + state, '1', { expirationTtl: 600 });
    return Response.redirect(authorizeUrl(env, origin(env, req) + '/ig/callback', state), 302);
  }

  if (path === '/ig/callback' && req.method === 'GET') {
    const state = url.searchParams.get('state') || '';
    if (!state || !(await env.OAUTH_KV.get('ig-state:' + state))) return back({ erro: 'O pedido de conexão expirou. Tente de novo.' });
    await env.OAUTH_KV.delete('ig-state:' + state);
    if (url.searchParams.get('error')) {
      return back({ erro: 'O Instagram não autorizou: ' + (url.searchParams.get('error_description') || url.searchParams.get('error')) });
    }
    try {
      const { token, expiresIn } = await exchangeCode(env, url.searchParams.get('code') || '', origin(env, req) + '/ig/callback');
      const acc = await saveAccount(env, token, expiresIn);
      // First pull of numbers; the hourly job fills in the rest.
      try {
        await syncAccount(env, await findAccount(env, acc.id), 7, 30);
      } catch {}
      return back({ ok: `Conta @${acc.username} conectada.` });
    } catch (e) {
      return back({ erro: 'Não foi possível conectar: ' + (e as Error).message });
    }
  }

  if ((path === '/admin/sync' || path === '/admin/disconnect') && req.method === 'POST') {
    const form = await req.formData();
    if (!(await checkCsrf(env, sess, form))) return new Response('Bad request', { status: 400 });
    const id = String(form.get('id') || '');
    try {
      const acc = await findAccount(env, id);
      if (path === '/admin/sync') {
        const r = await syncAccount(env, acc, 14, Number(env.CALL_BUDGET || 44));
        return back({ ok: `@${acc.username}: ${r.dias_atualizados} dia(s) e ${r.posts_atualizados} post(s) atualizados.${r.completo ? '' : ' Ainda falta um pouco: clique de novo.'}` });
      }
      await env.DB.batch([
        env.DB.prepare('DELETE FROM daily WHERE account_id=?1').bind(acc.id),
        env.DB.prepare('DELETE FROM media WHERE account_id=?1').bind(acc.id),
        env.DB.prepare(`UPDATE schedule SET status='cancelado', error='Conta desconectada' WHERE account_id=?1 AND status IN ('agendado','processando')`).bind(acc.id),
        env.DB.prepare('DELETE FROM accounts WHERE id=?1').bind(acc.id),
      ]);
      return back({ ok: `Conta @${acc.username} desconectada e dados apagados.` });
    } catch (e) {
      return back({ erro: (e as Error).message });
    }
  }

  return new Response('Not found', { status: 404 });
}

/* ---------------------------------------------------------------- cron */

async function hourly(env: Env, hourUtc: number) {
  if (hourUtc === 9) await refreshTokens(env); // 6h em Brasília
  // Keep each account fresh: the one synced longest ago, if more than 6 hours.
  const accs = (await listAccounts(env))
    .filter((a) => a.status !== 'reconectar' && (a.last_sync || 0) < Date.now() - 6 * 3_600_000)
    .sort((x, y) => (x.last_sync || 0) - (y.last_sync || 0));
  if (accs[0]) {
    try {
      await syncAccount(env, accs[0], 3, Number(env.CALL_BUDGET || 44) - 4);
    } catch (e) {
      console.error('sync', accs[0].username, (e as Error).message);
    }
  }
  // Media uploaded for publishing is only needed until Instagram has fetched it.
  const old = await env.DB.prepare('SELECT key FROM files WHERE created_at<?1 LIMIT 100')
    .bind(Date.now() - 30 * 86_400_000).all<{ key: string }>();
  if (old.results.length) {
    const keys = old.results.map((r) => r.key);
    await deleteFiles(env, keys);
    await env.DB.batch(keys.map((k) => env.DB.prepare('DELETE FROM files WHERE key=?1').bind(k)));
  }
}

/* ------------------------------------------------------------- export */

let provider: OAuthProvider<Env> | null = null;

function getProvider(base: string) {
  return (provider ??= new OAuthProvider<Env>({
    apiRoute: '/mcp',
    apiHandler: { fetch: (req: Request, env: Env) => handleMcp(req, env) } as any,
    defaultHandler: { fetch: (req: Request, env: Env) => app(req, env) } as any,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/oauth/token',
    clientRegistrationEndpoint: '/register',
    scopesSupported: ['painel'],
    requiredScopes: ['painel'],
    resourceMetadata: { resource: base + '/mcp', authorization_servers: [base] } as any,
    clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: 3600,
  }));
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      await ensureSchema(env);
      return await getProvider(origin(env, req)).fetch(req, env, ctx);
    } catch (e) {
      console.error(e);
      return json({ erro: 'Erro interno' }, 500);
    }
  },
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    await ensureSchema(env);
    if (event.cron === '0 * * * *') {
      ctx.waitUntil(hourly(env, new Date(event.scheduledTime).getUTCHours()));
    } else {
      ctx.waitUntil(runDue(env));
    }
  },
};

export { IgError };
