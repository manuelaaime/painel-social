import { Env, encrypt, decrypt, localDay, dayStartUnix, addDays } from './util';

export const IG_SCOPES = [
  'instagram_business_basic',
  'instagram_business_content_publish',
  'instagram_business_manage_insights',
];

export class IgError extends Error {
  constructor(message: string, public status = 0, public code?: number, public subcode?: number) {
    super(message);
  }
}

const graph = (env: Env) => (env.GRAPH_BASE || 'https://graph.instagram.com').replace(/\/$/, '');

async function igFetch(url: string, init?: RequestInit): Promise<any> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 300) };
  }
  if (!res.ok || body?.error) {
    const e = body?.error || {};
    const msg = e.error_user_msg || e.message || body?.error_message || `HTTP ${res.status}`;
    throw new IgError(String(msg), res.status, e.code, e.error_subcode);
  }
  return body;
}

export async function igGet(env: Env, token: string, path: string, params: Record<string, string | number> = {}) {
  const u = new URL(graph(env) + '/' + path.replace(/^\//, ''));
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  u.searchParams.set('access_token', token);
  return igFetch(u.toString());
}

export async function igPost(env: Env, token: string, path: string, params: Record<string, string | number | boolean>) {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) form.set(k, String(v));
  form.set('access_token', token);
  return igFetch(graph(env) + '/' + path.replace(/^\//, ''), { method: 'POST', body: form });
}

/* ---------------------------------------------------------------- OAuth */

export function authorizeUrl(env: Env, redirectUri: string, state: string): string {
  const u = new URL('https://www.instagram.com/oauth/authorize');
  u.searchParams.set('client_id', env.IG_APP_ID);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', IG_SCOPES.join(','));
  u.searchParams.set('state', state);
  u.searchParams.set('force_reauth', 'true');
  return u.toString();
}

export async function exchangeCode(env: Env, code: string, redirectUri: string) {
  const form = new URLSearchParams({
    client_id: env.IG_APP_ID,
    client_secret: env.IG_APP_SECRET,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri,
    code: code.replace(/#_$/, ''),
  });
  const short = await igFetch((env.IG_API_BASE || 'https://api.instagram.com') + '/oauth/access_token', { method: 'POST', body: form });
  const s = Array.isArray(short?.data) ? short.data[0] : short;
  const long = await igGet(env, s.access_token, 'access_token', {
    grant_type: 'ig_exchange_token',
    client_secret: env.IG_APP_SECRET,
  });
  return { token: long.access_token as string, expiresIn: Number(long.expires_in || 5184000) };
}

export async function saveAccount(env: Env, token: string, expiresIn: number) {
  const me = await igGet(env, token, 'me', {
    fields: 'user_id,username,name,account_type,profile_picture_url,followers_count,follows_count,media_count',
  });
  const id = String(me.user_id || me.id);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO accounts (id, username, name, account_type, picture, followers, media_count, token_enc, token_expires, connected_at)
     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
     ON CONFLICT(id) DO UPDATE SET username=?2, name=?3, account_type=?4, picture=?5, followers=?6, media_count=?7,
       token_enc=?8, token_expires=?9, status='ativo', status_msg=NULL`,
  )
    .bind(id, me.username, me.name ?? null, me.account_type ?? null, me.profile_picture_url ?? null,
      me.followers_count ?? null, me.media_count ?? null, await encrypt(env, token), now + expiresIn * 1000, now)
    .run();
  return { id, username: me.username as string };
}

export interface Account {
  id: string;
  username: string;
  name: string | null;
  account_type: string | null;
  picture: string | null;
  followers: number | null;
  media_count: number | null;
  token_enc: string;
  token_expires: number;
  connected_at: number;
  last_sync: number | null;
  status: string;
  status_msg: string | null;
}

export async function listAccounts(env: Env): Promise<Account[]> {
  const r = await env.DB.prepare('SELECT * FROM accounts ORDER BY username').all<Account>();
  return r.results;
}

/** Find an account by id, @username or username (case-insensitive). */
export async function findAccount(env: Env, ref: string): Promise<Account> {
  const key = String(ref || '').trim().replace(/^@/, '').toLowerCase();
  const all = await listAccounts(env);
  const hit = all.find((a) => a.id === key || a.username.toLowerCase() === key);
  if (!hit) {
    const names = all.map((a) => '@' + a.username).join(', ') || 'nenhuma';
    throw new IgError(`Conta "${ref}" não está conectada. Contas conectadas: ${names}.`);
  }
  return hit;
}

export async function tokenOf(env: Env, a: Account): Promise<string> {
  return decrypt(env, a.token_enc);
}

async function markAccount(env: Env, id: string, status: string, msg: string | null) {
  await env.DB.prepare('UPDATE accounts SET status=?2, status_msg=?3 WHERE id=?1').bind(id, status, msg).run();
}

/** Run fn with the account token; record auth failures on the account. */
export async function withToken<T>(env: Env, a: Account, fn: (token: string) => Promise<T>): Promise<T> {
  try {
    return await fn(await tokenOf(env, a));
  } catch (e) {
    if (e instanceof IgError && (e.code === 190 || e.status === 401)) {
      await markAccount(env, a.id, 'reconectar', 'O acesso expirou ou foi revogado. Conecte a conta de novo.');
    }
    throw e;
  }
}

export async function refreshTokens(env: Env) {
  const soon = Date.now() + 20 * 86_400_000;
  for (const a of await listAccounts(env)) {
    if (a.token_expires > soon || a.status === 'reconectar') continue;
    try {
      const r = await igGet(env, await tokenOf(env, a), 'refresh_access_token', { grant_type: 'ig_refresh_token' });
      await env.DB.prepare('UPDATE accounts SET token_enc=?2, token_expires=?3 WHERE id=?1')
        .bind(a.id, await encrypt(env, r.access_token), Date.now() + Number(r.expires_in || 5184000) * 1000)
        .run();
    } catch (e) {
      await markAccount(env, a.id, 'reconectar', 'Não foi possível renovar o acesso: ' + (e as Error).message);
    }
  }
}

/* ------------------------------------------------------------- Insights */

type Get = (path: string, params?: Record<string, string | number>) => Promise<any>;

export class BudgetError extends Error {}

function readMetrics(r: any, out: Record<string, number>) {
  for (const m of r?.data || []) {
    const v = m.total_value?.value ?? m.values?.[0]?.value;
    if (typeof v === 'number') out[m.name] = v;
  }
}

/**
 * Ask for several metrics at once. If one is unsupported the whole call fails, so then ask one by one
 * and remember the ones that failed in `bad`, so later calls in the same run leave them out.
 */
async function metricsWithFallback(
  get: Get, left: () => number, path: string, metrics: string[], extra: Record<string, string | number>, bad: Set<string>,
) {
  const out: Record<string, number> = {};
  const ask = metrics.filter((m) => !bad.has(m));
  if (!ask.length) return out;
  try {
    readMetrics(await get(path, { metric: ask.join(','), ...extra }), out);
  } catch (e) {
    if (e instanceof BudgetError || (e instanceof IgError && e.code === 190)) throw e;
    if (left() < ask.length + 2) return out;
    for (const m of ask) {
      try {
        readMetrics(await get(path, { metric: m, ...extra }), out);
      } catch (e2) {
        if (e2 instanceof BudgetError) throw e2;
        bad.add(m);
      }
    }
  }
  return out;
}

const MEDIA_METRICS: Record<string, string[]> = {
  STORY: ['reach', 'views', 'replies', 'shares', 'total_interactions'],
  REELS: ['reach', 'views', 'likes', 'comments', 'saved', 'shares', 'total_interactions'],
  FEED: ['reach', 'views', 'likes', 'comments', 'saved', 'shares', 'total_interactions'],
};

export interface SyncResult {
  conta: string;
  dias_atualizados: number;
  posts_atualizados: number;
  stories: number;
  seguidores: number | null;
  completo: boolean;
  avisos: string[];
}

/**
 * Pull account and post metrics. Stays under `budget` Instagram calls (the free Workers plan
 * allows 50 outside requests per run); when it runs out it saves what it has and reports
 * completo=false, and the next call picks up where this one stopped.
 */
export async function syncAccount(env: Env, a: Account, days = 7, budget = 44): Promise<SyncResult> {
  return withToken(env, a, async (token) => {
    let left = budget;
    const get: Get = (path, params = {}) => {
      if (left <= 0) return Promise.reject(new BudgetError());
      left--;
      return igGet(env, token, path, params);
    };
    const avisos: string[] = [];
    const badDay = new Set<string>();
    const badMedia: Record<string, Set<string>> = { STORY: new Set(), REELS: new Set(), FEED: new Set() };
    let complete = true;
    const stmts: D1PreparedStatement[] = [];
    const now = Date.now();

    const me = await get('me', {
      fields: 'user_id,username,name,account_type,profile_picture_url,followers_count,media_count',
    });
    stmts.push(env.DB.prepare('UPDATE accounts SET username=?2, name=?3, picture=?4, followers=?5, media_count=?6, account_type=?7 WHERE id=?1')
      .bind(a.id, me.username, me.name ?? null, me.profile_picture_url ?? null, me.followers_count ?? null, me.media_count ?? null, me.account_type ?? null));
    const today = localDay(env, now);
    stmts.push(env.DB.prepare(
      `INSERT INTO daily (account_id, day, followers, updated_at) VALUES (?1,?2,?3,?4)
       ON CONFLICT(account_id, day) DO UPDATE SET followers=?3, updated_at=?4`,
    ).bind(a.id, today, me.followers_count ?? null, now));

    // Days to (re)fetch: complete days in range that are missing, plus the last 2 (still settling).
    const last = addDays(today, -1);
    const first = addDays(today, -Math.max(1, Math.min(30, days)));
    const have = await env.DB.prepare('SELECT day FROM daily WHERE account_id=?1 AND day BETWEEN ?2 AND ?3 AND reach IS NOT NULL')
      .bind(a.id, first, last).all<{ day: string }>();
    const done = new Set(have.results.map((r) => r.day));
    const want: string[] = [];
    for (let d = last; d >= first; d = addDays(d, -1)) if (!done.has(d) || d >= addDays(today, -2)) want.push(d);

    let daysDone = 0;
    try {
      const newF: Record<string, number> = {};
      if (want.length) {
        try {
          const r = await get(`${a.id}/insights`, {
            metric: 'follower_count', period: 'day',
            since: dayStartUnix(env, want[want.length - 1]), until: dayStartUnix(env, addDays(want[0], 1)),
          });
          for (const v of r?.data?.[0]?.values || []) newF[localDay(env, Date.parse(v.end_time) - 1000)] = v.value;
        } catch (e) {
          if (e instanceof BudgetError) throw e;
          if ((me.followers_count ?? 0) < 100) avisos.push('O Instagram só informa novos seguidores por dia para contas com 100 seguidores ou mais.');
        }
      }
      // Keep about half of the budget for posts.
      const reserve = Math.floor(budget / 2);
      for (const d of want) {
        if (left <= reserve) { complete = false; break; }
        const since = dayStartUnix(env, d);
        const t = await metricsWithFallback(get, () => left - reserve, `${a.id}/insights`,
          ['reach', 'views', 'accounts_engaged', 'total_interactions', 'likes', 'comments', 'shares', 'saves'],
          { period: 'day', metric_type: 'total_value', since, until: since + 86_400 }, badDay);
        stmts.push(env.DB.prepare(
          `INSERT INTO daily (account_id, day, new_followers, reach, views, engaged, interactions, likes, comments, shares, saves, updated_at)
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
           ON CONFLICT(account_id, day) DO UPDATE SET new_followers=COALESCE(?3,new_followers), reach=?4, views=?5, engaged=?6,
             interactions=?7, likes=?8, comments=?9, shares=?10, saves=?11, updated_at=?12`,
        ).bind(a.id, d, newF[d] ?? null, t.reach ?? 0, t.views ?? null, t.accounts_engaged ?? null, t.total_interactions ?? null,
          t.likes ?? null, t.comments ?? null, t.shares ?? null, t.saves ?? null, now));
        daysDone++;
      }
    } catch (e) {
      if (!(e instanceof BudgetError)) throw e;
      complete = false;
    }

    // Posts: refresh the newest ones whose numbers are older than 6 hours (newest first).
    let posts = 0;
    let stories = 0;
    try {
      const media = await get(`${a.id}/media`, {
        fields: 'id,caption,media_type,media_product_type,timestamp,permalink,thumbnail_url,media_url,like_count,comments_count',
        limit: 30,
      });
      const list: any[] = media?.data || [];
      const fresh = new Set(
        (await env.DB.prepare('SELECT id FROM media WHERE account_id=?1 AND updated_at>?2 AND reach IS NOT NULL')
          .bind(a.id, now - 6 * 3_600_000).all<{ id: string }>()).results.map((r) => r.id),
      );
      // Stories first: their numbers vanish 24 hours after posting.
      try {
        const st = await get(`${a.id}/stories`, { fields: 'id,media_type,timestamp,permalink,thumbnail_url,media_url' });
        for (const m of st?.data || []) {
          if (left < 3) { complete = false; break; }
          const ins = await metricsWithFallback(get, () => left - 2, `${m.id}/insights`, MEDIA_METRICS.STORY, {}, badMedia.STORY);
          stmts.push(mediaUpsert(env, a.id, { ...m, media_product_type: 'STORY' }, ins));
          stories++;
        }
      } catch (e) {
        if (e instanceof BudgetError) throw e;
      }
      for (const m of list) {
        if (fresh.has(m.id)) {
          stmts.push(mediaUpsert(env, a.id, m, {}));
          continue;
        }
        if (left < 2) { complete = false; stmts.push(mediaUpsert(env, a.id, m, {})); continue; }
        const ins = await metricsWithFallback(get, () => left - 1, `${m.id}/insights`,
          MEDIA_METRICS[m.media_product_type] || MEDIA_METRICS.FEED, {}, badMedia[m.media_product_type] || badMedia.FEED);
        stmts.push(mediaUpsert(env, a.id, m, ins));
        posts++;
      }
    } catch (e) {
      if (!(e instanceof BudgetError)) throw e;
      complete = false;
    }

    stmts.push(env.DB.prepare('UPDATE accounts SET last_sync=?2, status=\'ativo\', status_msg=NULL WHERE id=?1').bind(a.id, now));
    await env.DB.batch(stmts);
    if (!complete) avisos.push('Sincronização parcial por causa do limite de chamadas: rode de novo para completar.');
    return {
      conta: '@' + me.username, dias_atualizados: daysDone, posts_atualizados: posts, stories,
      seguidores: me.followers_count ?? null, completo: complete, avisos,
    };
  });
}

function mediaUpsert(env: Env, accountId: string, m: any, ins: Record<string, number>) {
  return env.DB.prepare(
    `INSERT INTO media (id, account_id, media_type, product, caption, permalink, thumb, posted_at,
       likes, comments, reach, views, saves, shares, interactions, replies, updated_at)
     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)
     ON CONFLICT(id) DO UPDATE SET caption=?5, permalink=?6, thumb=?7,
       likes=COALESCE(?9,likes), comments=COALESCE(?10,comments), reach=COALESCE(?11,reach), views=COALESCE(?12,views),
       saves=COALESCE(?13,saves), shares=COALESCE(?14,shares), interactions=COALESCE(?15,interactions),
       replies=COALESCE(?16,replies), updated_at=?17`,
  ).bind(
    m.id, accountId, m.media_type ?? null, m.media_product_type ?? 'FEED', m.caption ?? null, m.permalink ?? null,
    m.thumbnail_url || m.media_url || null, Date.parse(m.timestamp) || null,
    ins.likes ?? m.like_count ?? null, ins.comments ?? m.comments_count ?? null, ins.reach ?? null, ins.views ?? null,
    ins.saved ?? null, ins.shares ?? null, ins.total_interactions ?? null, ins.replies ?? null, Date.now(),
  );
}

/* ----------------------------------------------------------- Publishing */

export type Formato = 'feed' | 'carrossel' | 'reels' | 'story';

export interface Scheduled {
  id: string;
  account_id: string;
  formato: Formato;
  caption: string | null;
  media_json: string;
  publish_at: number;
  status: 'agendado' | 'processando' | 'publicado' | 'erro' | 'cancelado';
  container_id: string | null;
  media_id: string | null;
  permalink: string | null;
  error: string | null;
  attempts: number;
  origem: string | null;
  created_at: number;
  updated_at: number;
}

export function isVideo(url: string, contentType?: string | null): boolean {
  if (contentType) return contentType.startsWith('video/');
  return /\.(mp4|mov|m4v)(\?|$)/i.test(url);
}

async function contentTypeOf(env: Env, url: string): Promise<string | null> {
  const m = url.match(/\/m\/([A-Za-z0-9_-]+(?:\.[a-z0-9]+)?)$/);
  if (!m) return null;
  const row = await env.DB.prepare('SELECT content_type FROM files WHERE key=?1').bind(m[1]).first<{ content_type: string }>();
  return row?.content_type ?? null;
}

/** Create the container(s) for a scheduled post and return the container to publish. */
async function createContainer(env: Env, token: string, s: Scheduled): Promise<string> {
  const urls: string[] = JSON.parse(s.media_json);
  const types = await Promise.all(urls.map((u) => contentTypeOf(env, u)));
  const video = urls.map((u, i) => isVideo(u, types[i]));
  const caption = s.caption || '';
  const media = (i: number): Record<string, string> => (video[i] ? { video_url: urls[i] } : { image_url: urls[i] });

  if (s.formato === 'carrossel') {
    if (urls.length < 2 || urls.length > 10) throw new IgError('Carrossel precisa de 2 a 10 mídias.');
    const children: string[] = [];
    for (let i = 0; i < urls.length; i++) {
      const c = await igPost(env, token, `${s.account_id}/media`, {
        ...media(i), is_carousel_item: true, ...(video[i] ? { media_type: 'VIDEO' } : {}),
      });
      children.push(c.id);
    }
    for (const c of children) await waitReady(env, token, c, 20);
    const p = await igPost(env, token, `${s.account_id}/media`, { media_type: 'CAROUSEL', children: children.join(','), caption });
    return p.id;
  }
  if (urls.length !== 1) throw new IgError(`O formato ${s.formato} aceita uma mídia só.`);
  if (s.formato === 'story') {
    return (await igPost(env, token, `${s.account_id}/media`, { media_type: 'STORIES', ...media(0) })).id;
  }
  if (s.formato === 'reels' || video[0]) {
    if (!video[0]) throw new IgError('Reels precisa de um vídeo (MP4 ou MOV).');
    return (await igPost(env, token, `${s.account_id}/media`, { media_type: 'REELS', video_url: urls[0], caption, share_to_feed: true })).id;
  }
  return (await igPost(env, token, `${s.account_id}/media`, { image_url: urls[0], caption })).id;
}

async function containerStatus(env: Env, token: string, id: string): Promise<string> {
  const r = await igGet(env, token, id, { fields: 'status_code,status' });
  if (r.status_code === 'ERROR') throw new IgError('O Instagram recusou a mídia: ' + (r.status || 'erro no processamento'));
  return r.status_code || 'FINISHED';
}

async function waitReady(env: Env, token: string, id: string, tries: number) {
  for (let i = 0; i < tries; i++) {
    const st = await containerStatus(env, token, id);
    if (st === 'FINISHED' || st === 'PUBLISHED') return;
    if (st === 'EXPIRED') throw new IgError('A mídia expirou antes de ser publicada.');
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new IgError('O vídeo ainda está sendo processado pelo Instagram.');
}

async function setSched(env: Env, id: string, fields: Partial<Scheduled>) {
  const keys = Object.keys(fields);
  const sql = `UPDATE schedule SET ${keys.map((k, i) => `${k}=?${i + 2}`).join(', ')}, updated_at=?${keys.length + 2} WHERE id=?1`;
  await env.DB.prepare(sql).bind(id, ...keys.map((k) => (fields as any)[k]), Date.now()).run();
}

/** Advance one scheduled post as far as it can go now. */
export async function advance(env: Env, s: Scheduled): Promise<Scheduled> {
  const a = await env.DB.prepare('SELECT * FROM accounts WHERE id=?1').bind(s.account_id).first<Account>();
  if (!a) {
    await setSched(env, s.id, { status: 'erro', error: 'A conta foi desconectada.' });
    return { ...s, status: 'erro', error: 'A conta foi desconectada.' };
  }
  try {
    await withToken(env, a, async (token) => {
      let container = s.container_id;
      if (!container) {
        container = await createContainer(env, token, s);
        await setSched(env, s.id, { status: 'processando', container_id: container });
      }
      const st = await containerStatus(env, token, container);
      if (st === 'IN_PROGRESS') {
        // Videos take a while: the next cron run looks again (about 2 hours in all before giving up).
        const attempts = s.attempts + 1;
        if (attempts > 24) throw new IgError('O Instagram demorou demais para processar o vídeo.');
        await setSched(env, s.id, { attempts });
        s = { ...s, status: 'processando', container_id: container, attempts };
        return;
      }
      if (st === 'EXPIRED') throw new IgError('A mídia expirou antes de ser publicada (o Instagram guarda por 24 h).');
      const pub = await igPost(env, token, `${a.id}/media_publish`, { creation_id: container });
      let permalink: string | null = null;
      try {
        permalink = (await igGet(env, token, pub.id, { fields: 'permalink' })).permalink ?? null;
      } catch {}
      await setSched(env, s.id, { status: 'publicado', media_id: pub.id, permalink, error: null });
      s = { ...s, status: 'publicado', media_id: pub.id, permalink, error: null, container_id: container };
    });
  } catch (e) {
    const msg = (e as Error).message;
    await setSched(env, s.id, { status: 'erro', error: msg });
    s = { ...s, status: 'erro', error: msg };
  }
  return s;
}

export async function runDue(env: Env) {
  const due = await env.DB.prepare(
    `SELECT * FROM schedule WHERE (status='agendado' AND publish_at<=?1) OR status='processando' ORDER BY publish_at LIMIT 20`,
  ).bind(Date.now()).all<Scheduled>();
  for (const s of due.results) await advance(env, s);
}

export async function publishingLimit(env: Env, a: Account) {
  return withToken(env, a, async (token) => {
    const r = await igGet(env, token, `${a.id}/content_publishing_limit`, { fields: 'quota_usage,config' });
    const d = r?.data?.[0] || {};
    return { usados_24h: d.quota_usage ?? null, limite_24h: d.config?.quota_total ?? null };
  });
}
