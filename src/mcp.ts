import { Env, randomId, origin, localDay, addDays, json, putFile } from './util';
import {
  IgError, listAccounts, findAccount, syncAccount, advance, publishingLimit, Scheduled, Formato,
} from './ig';

/* Minimal MCP server over Streamable HTTP (stateless, JSON responses). */

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_UPLOAD = 100 * 1024 * 1024;
const TYPES: Record<string, string> = {
  'image/jpeg': 'jpg', 'video/mp4': 'mp4', 'video/quicktime': 'mov',
};

type Tool = {
  name: string;
  title: string;
  description: string;
  inputSchema: any;
  annotations?: Record<string, boolean>;
  run: (args: any, env: Env, req: Request) => Promise<any>;
};

const conta = { type: 'string', description: 'A conta: @usuario, usuario ou o id. Veja listar_contas.' };

function pubAccount(a: any) {
  return {
    id: a.id,
    usuario: '@' + a.username,
    nome: a.name,
    tipo: a.account_type,
    foto: a.picture,
    seguidores: a.followers,
    publicacoes: a.media_count,
    status: a.status,
    aviso: a.status_msg,
    acesso_expira_em: new Date(a.token_expires).toISOString(),
    ultima_sincronizacao: a.last_sync ? new Date(a.last_sync).toISOString() : null,
  };
}

function pubSched(s: Scheduled, username?: string) {
  return {
    id: s.id,
    conta: username ? '@' + username : s.account_id,
    formato: s.formato,
    legenda: s.caption,
    midias: JSON.parse(s.media_json),
    quando: new Date(s.publish_at).toISOString(),
    status: s.status,
    erro: s.error,
    link: s.permalink,
    origem: s.origem,
  };
}

function parseWhen(v: unknown): number {
  if (v === undefined || v === null || v === '') return Date.now();
  const t = Date.parse(String(v));
  if (Number.isNaN(t)) throw new IgError(`Data inválida: "${v}". Use o formato ISO, por exemplo 2026-12-20T18:30:00-03:00.`);
  return t;
}

const TOOLS: Tool[] = [
  {
    name: 'listar_contas',
    title: 'Listar contas conectadas',
    description: 'Lista as contas do Instagram conectadas ao painel, com seguidores, status do acesso e a data da última sincronização.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(_a, env) {
      return { contas: (await listAccounts(env)).map(pubAccount) };
    },
  },
  {
    name: 'sincronizar',
    title: 'Buscar métricas novas no Instagram',
    description:
      'Busca no Instagram as métricas diárias da conta (alcance, visualizações, interações, novos seguidores) dos últimos dias e as métricas dos posts recentes e stories no ar. Sem conta, sincroniza todas. Leva alguns segundos por conta.',
    inputSchema: {
      type: 'object',
      properties: {
        conta,
        dias: { type: 'integer', minimum: 1, maximum: 30, description: 'Quantos dias para trás (padrão 7, máximo 30).' },
      },
      additionalProperties: false,
    },
    async run(a, env) {
      const dias = Math.max(1, Math.min(30, Number(a.dias) || 7));
      const accs = a.conta
        ? [await findAccount(env, a.conta)]
        : (await listAccounts(env)).sort((x, y) => (x.last_sync || 0) - (y.last_sync || 0));
      // One run may make only so many outside calls: share them between the accounts.
      const total = Number(env.CALL_BUDGET || 44);
      const each = Math.max(8, Math.floor(total / Math.max(1, accs.length)));
      const resultados = [];
      let used = 0;
      for (const acc of accs) {
        if (used + 8 > total) {
          resultados.push({ conta: '@' + acc.username, completo: false, avisos: ['Ficou para a próxima rodada: sincronize esta conta sozinha.'] });
          continue;
        }
        try {
          resultados.push(await syncAccount(env, acc, dias, Math.min(each, total - used)));
        } catch (e) {
          resultados.push({ conta: '@' + acc.username, erro: (e as Error).message });
        }
        used += Math.min(each, total - used);
      }
      return { resultados };
    },
  },
  {
    name: 'metricas_diarias',
    title: 'Métricas diárias da conta',
    description:
      'Métricas por dia já sincronizadas: seguidores (foto do dia), novos seguidores, alcance, visualizações, contas engajadas, interações, curtidas, comentários, compartilhamentos e salvamentos. Rode sincronizar antes se os dados estiverem velhos.',
    inputSchema: {
      type: 'object',
      properties: {
        conta,
        de: { type: 'string', description: 'Primeiro dia, AAAA-MM-DD (padrão: 30 dias atrás).' },
        ate: { type: 'string', description: 'Último dia, AAAA-MM-DD (padrão: hoje).' },
      },
      required: ['conta'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    async run(a, env) {
      const acc = await findAccount(env, a.conta);
      const hoje = localDay(env, Date.now());
      const de = /^\d{4}-\d{2}-\d{2}$/.test(a.de || '') ? a.de : addDays(hoje, -30);
      const ate = /^\d{4}-\d{2}-\d{2}$/.test(a.ate || '') ? a.ate : hoje;
      const r = await env.DB.prepare(
        `SELECT day AS dia, followers AS seguidores, new_followers AS novos_seguidores, reach AS alcance, views AS visualizacoes,
           engaged AS contas_engajadas, interactions AS interacoes, likes AS curtidas, comments AS comentarios,
           shares AS compartilhamentos, saves AS salvamentos
         FROM daily WHERE account_id=?1 AND day BETWEEN ?2 AND ?3 ORDER BY day`,
      ).bind(acc.id, de, ate).all();
      return {
        conta: '@' + acc.username,
        seguidores_agora: acc.followers,
        ultima_sincronizacao: acc.last_sync ? new Date(acc.last_sync).toISOString() : null,
        dias: r.results,
      };
    },
  },
  {
    name: 'posts_recentes',
    title: 'Posts recentes e suas métricas',
    description:
      'Posts, reels e stories já sincronizados da conta, do mais novo para o mais antigo, com alcance, visualizações, curtidas, comentários, salvamentos, compartilhamentos e interações.',
    inputSchema: {
      type: 'object',
      properties: {
        conta,
        limite: { type: 'integer', minimum: 1, maximum: 100, description: 'Quantos (padrão 30).' },
        tipo: { type: 'string', enum: ['FEED', 'REELS', 'STORY'], description: 'Filtrar por tipo.' },
      },
      required: ['conta'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    async run(a, env) {
      const acc = await findAccount(env, a.conta);
      const lim = Math.max(1, Math.min(100, Number(a.limite) || 30));
      const r = await env.DB.prepare(
        `SELECT id, product AS tipo, media_type AS midia, caption AS legenda, permalink AS link, thumb AS miniatura,
           posted_at, reach AS alcance, views AS visualizacoes, likes AS curtidas, comments AS comentarios,
           saves AS salvamentos, shares AS compartilhamentos, interactions AS interacoes, replies AS respostas
         FROM media WHERE account_id=?1 ${a.tipo ? 'AND product=?3' : ''} ORDER BY posted_at DESC LIMIT ?2`,
      ).bind(...(a.tipo ? [acc.id, lim, a.tipo] : [acc.id, lim])).all<any>();
      return {
        conta: '@' + acc.username,
        posts: r.results.map(({ posted_at, ...p }) => ({ ...p, publicado_em: posted_at ? new Date(posted_at).toISOString() : null })),
      };
    },
  },
  {
    name: 'enviar_midia',
    title: 'Enviar imagem ou vídeo',
    description:
      'Guarda uma imagem JPEG ou um vídeo MP4/MOV e devolve o endereço público que o Instagram usa para buscar a mídia na hora de publicar. Envie o arquivo em base64 (pode ser um data URL). PNG não é aceito pelo Instagram: converta para JPEG antes.',
    inputSchema: {
      type: 'object',
      properties: {
        base64: { type: 'string', description: 'Conteúdo do arquivo em base64, ou um data URL (data:image/jpeg;base64,...).' },
        tipo: { type: 'string', enum: Object.keys(TYPES), description: 'Tipo do arquivo, se não vier no data URL.' },
        nome: { type: 'string', description: 'Nome do arquivo, só para referência.' },
      },
      required: ['base64'],
      additionalProperties: false,
    },
    async run(a, env, req) {
      let data = String(a.base64 || '');
      let tipo = a.tipo as string | undefined;
      const m = data.match(/^data:([^;,]+);base64,/);
      if (m) {
        tipo = m[1];
        data = data.slice(m[0].length);
      }
      if (!tipo || !TYPES[tipo])
        throw new IgError(`Tipo não aceito: ${tipo || 'desconhecido'}. Use JPEG (imagens) ou MP4/MOV (vídeos).`);
      const bin = atob(data.replace(/\s/g, ''));
      if (bin.length > MAX_UPLOAD) throw new IgError('Arquivo grande demais (máximo 100 MB).');
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      if (tipo === 'image/jpeg' && !(bytes[0] === 0xff && bytes[1] === 0xd8))
        throw new IgError('O arquivo não é um JPEG válido.');
      const key = randomId(24) + '.' + TYPES[tipo];
      try {
        await putFile(env, key, bytes, tipo);
      } catch (e) {
        throw new IgError((e as Error).message);
      }
      await env.DB.prepare('INSERT INTO files (key, content_type, size, name, created_at) VALUES (?1,?2,?3,?4,?5)')
        .bind(key, tipo, bytes.length, a.nome ?? null, Date.now()).run();
      return { url: `${origin(env, req)}/m/${key}`, tipo, bytes: bytes.length };
    },
  },
  {
    name: 'agendar_post',
    title: 'Agendar ou publicar post',
    description:
      'Coloca um post na fila de publicação do Instagram. Sem "quando" (ou com data passada), publica agora. Formatos: feed (1 imagem JPEG), carrossel (2 a 10 mídias), reels (1 vídeo), story (1 imagem ou vídeo; figurinhas, enquetes e links não são possíveis pela API). As mídias são URLs públicas, por exemplo as devolvidas por enviar_midia. A publicação acontece em até 5 minutos depois do horário.',
    inputSchema: {
      type: 'object',
      properties: {
        conta,
        formato: { type: 'string', enum: ['feed', 'carrossel', 'reels', 'story'] },
        midias: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10, description: 'URLs públicas das mídias, na ordem.' },
        legenda: { type: 'string', description: 'Legenda com hashtags (até 2.200 caracteres; não vale para story).' },
        quando: { type: 'string', description: 'Data e hora ISO com fuso, ex.: 2026-12-20T18:30:00-03:00. Vazio = agora.' },
        origem: { type: 'string', description: 'Id do post no painel, para ligar os dois.' },
      },
      required: ['conta', 'formato', 'midias'],
      additionalProperties: false,
    },
    async run(a, env, req) {
      const acc = await findAccount(env, a.conta);
      if (acc.status === 'reconectar') throw new IgError(`A conta @${acc.username} precisa ser conectada de novo no painel do servidor.`);
      const formato = a.formato as Formato;
      if (!['feed', 'carrossel', 'reels', 'story'].includes(formato)) throw new IgError('Formato inválido.');
      const midias = (a.midias || []).map(String);
      for (const u of midias) if (!/^https:\/\//.test(u) && !u.startsWith(origin(env, req) + '/m/')) throw new IgError(`A mídia precisa ser um endereço https público: ${u}`);
      if (formato === 'carrossel' ? midias.length < 2 || midias.length > 10 : midias.length !== 1)
        throw new IgError(formato === 'carrossel' ? 'Carrossel precisa de 2 a 10 mídias.' : `O formato ${formato} aceita uma mídia só.`);
      const legenda = a.legenda ? String(a.legenda) : null;
      if (legenda && legenda.length > 2200) throw new IgError('A legenda passa de 2.200 caracteres.');
      if (legenda && (legenda.match(/#[\p{L}\p{N}_]+/gu) || []).length > 30) throw new IgError('O Instagram aceita no máximo 30 hashtags.');
      const when = parseWhen(a.quando);
      const now = Date.now();
      const s: Scheduled = {
        id: randomId(9), account_id: acc.id, formato, caption: formato === 'story' ? null : legenda,
        media_json: JSON.stringify(midias), publish_at: Math.max(when, now), status: 'agendado',
        container_id: null, media_id: null, permalink: null, error: null, attempts: 0,
        origem: a.origem ? String(a.origem) : null, created_at: now, updated_at: now,
      };
      await env.DB.prepare(
        `INSERT INTO schedule (id, account_id, formato, caption, media_json, publish_at, status, attempts, origem, created_at, updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,'agendado',0,?7,?8,?8)`,
      ).bind(s.id, s.account_id, s.formato, s.caption, s.media_json, s.publish_at, s.origem, now).run();
      const final = when <= now + 60_000 ? await advance(env, s) : s;
      return { agendamento: pubSched(final, acc.username) };
    },
  },
  {
    name: 'listar_agendados',
    title: 'Fila de publicação',
    description: 'Lista os posts da fila: agendados, processando, publicados, com erro ou cancelados.',
    inputSchema: {
      type: 'object',
      properties: {
        conta,
        status: { type: 'string', enum: ['agendado', 'processando', 'publicado', 'erro', 'cancelado'] },
        limite: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    async run(a, env) {
      const accs = await listAccounts(env);
      const names = Object.fromEntries(accs.map((x) => [x.id, x.username]));
      const where: string[] = [];
      const binds: any[] = [];
      if (a.conta) {
        binds.push((await findAccount(env, a.conta)).id);
        where.push(`account_id=?${binds.length}`);
      }
      if (a.status) {
        binds.push(a.status);
        where.push(`status=?${binds.length}`);
      }
      binds.push(Math.max(1, Math.min(200, Number(a.limite) || 50)));
      const r = await env.DB.prepare(
        `SELECT * FROM schedule ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
         ORDER BY CASE WHEN status IN ('agendado','processando') THEN 0 ELSE 1 END, publish_at DESC LIMIT ?${binds.length}`,
      ).bind(...binds).all<Scheduled>();
      return { fila: r.results.map((s) => pubSched(s, names[s.account_id])) };
    },
  },
  {
    name: 'cancelar_agendado',
    title: 'Cancelar post agendado',
    description: 'Cancela um post da fila que ainda não foi publicado.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'O id devolvido por agendar_post ou listar_agendados.' } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    async run(a, env) {
      const r = await env.DB.prepare(
        `UPDATE schedule SET status='cancelado', updated_at=?2 WHERE id=?1 AND status IN ('agendado','erro')`,
      ).bind(String(a.id), Date.now()).run();
      if (!r.meta.changes) throw new IgError('Não achei esse post na fila, ou ele já está sendo publicado ou já foi publicado.');
      return { cancelado: String(a.id) };
    },
  },
  {
    name: 'limite_publicacao',
    title: 'Limite de publicações',
    description: 'Quantas publicações pela API a conta já fez nas últimas 24 horas e qual é o limite.',
    inputSchema: { type: 'object', properties: { conta }, required: ['conta'], additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(a, env) {
      const acc = await findAccount(env, a.conta);
      return { conta: '@' + acc.username, ...(await publishingLimit(env, acc)) };
    },
  },
];

const byName = new Map(TOOLS.map((t) => [t.name, t]));

function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

async function handleOne(msg: any, env: Env, req: Request): Promise<any | null> {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return msg && 'id' in msg && !('method' in msg) ? null : rpcError(msg?.id, -32600, 'Invalid Request');
  }
  const isNotification = !('id' in msg);
  const { method, params = {} } = msg;
  let result: any;
  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      result = {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'painel-social-instagram', title: 'Painel Social: Instagram', version: '1.0.0' },
        instructions:
          'Dados reais das contas do Instagram conectadas ao Painel Social. Use listar_contas para ver as contas, sincronizar para buscar números novos, metricas_diarias e posts_recentes para analisar, enviar_midia e agendar_post para publicar. Datas no fuso de Brasília.',
      };
      break;
    }
    case 'ping':
      result = {};
      break;
    case 'tools/list':
      result = { tools: TOOLS.map(({ run, ...t }) => t) };
      break;
    case 'tools/call': {
      const tool = byName.get(params.name);
      if (!tool) return rpcError(msg.id, -32602, `Ferramenta desconhecida: ${params.name}`);
      try {
        const out = await tool.run(params.arguments || {}, env, req);
        result = { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
      } catch (e) {
        const known = e instanceof IgError;
        if (!known) console.error(e);
        result = {
          content: [{ type: 'text', text: known ? (e as Error).message : 'Erro interno: ' + (e as Error).message }],
          isError: true,
        };
      }
      break;
    }
    default:
      if (method.startsWith('notifications/')) return null;
      if (isNotification) return null;
      return rpcError(msg.id, -32601, `Método não suportado: ${method}`);
  }
  return isNotification ? null : { jsonrpc: '2.0', id: msg.id, result };
}

export async function handleMcp(req: Request, env: Env): Promise<Response> {
  if (req.method === 'GET') return new Response('Este servidor não abre fluxo SSE.', { status: 405, headers: { Allow: 'POST' } });
  if (req.method === 'DELETE') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  let body: any;
  try {
    body = await req.json();
  } catch {
    return json(rpcError(null, -32700, 'Parse error'), 400);
  }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleOne(m, env, req)))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202 });
  }
  const out = await handleOne(body, env, req);
  return out ? json(out) : new Response(null, { status: 202 });
}
