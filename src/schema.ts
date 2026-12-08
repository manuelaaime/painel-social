// Same as migrations/0001_init.sql: the Worker creates its tables itself on first use,
// so it can be installed without running migrations by hand.
import type { Env } from './util';

const SCHEMA: string[] = [
  "CREATE TABLE IF NOT EXISTS accounts ( id TEXT PRIMARY KEY, username TEXT NOT NULL, name TEXT, account_type TEXT, picture TEXT, followers INTEGER, media_count INTEGER, token_enc TEXT NOT NULL, token_expires INTEGER NOT NULL, connected_at INTEGER NOT NULL, last_sync INTEGER, status TEXT NOT NULL DEFAULT 'ativo', status_msg TEXT )",
  "CREATE TABLE IF NOT EXISTS daily ( account_id TEXT NOT NULL, day TEXT NOT NULL, followers INTEGER, new_followers INTEGER, reach INTEGER, views INTEGER, engaged INTEGER, interactions INTEGER, likes INTEGER, comments INTEGER, shares INTEGER, saves INTEGER, updated_at INTEGER, PRIMARY KEY (account_id, day) )",
  "CREATE TABLE IF NOT EXISTS media ( id TEXT PRIMARY KEY, account_id TEXT NOT NULL, media_type TEXT, product TEXT, caption TEXT, permalink TEXT, thumb TEXT, posted_at INTEGER, likes INTEGER, comments INTEGER, reach INTEGER, views INTEGER, saves INTEGER, shares INTEGER, interactions INTEGER, replies INTEGER, updated_at INTEGER )",
  "CREATE INDEX IF NOT EXISTS media_account ON media (account_id, posted_at DESC)",
  "CREATE TABLE IF NOT EXISTS schedule ( id TEXT PRIMARY KEY, account_id TEXT NOT NULL, formato TEXT NOT NULL, caption TEXT, media_json TEXT NOT NULL, publish_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'agendado', container_id TEXT, media_id TEXT, permalink TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, origem TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL )",
  "CREATE INDEX IF NOT EXISTS schedule_due ON schedule (status, publish_at)",
  "CREATE TABLE IF NOT EXISTS files ( key TEXT PRIMARY KEY, content_type TEXT NOT NULL, size INTEGER NOT NULL, name TEXT, created_at INTEGER NOT NULL )"
];

let ready: Promise<void> | null = null;

export function ensureSchema(env: Env): Promise<void> {
  return (ready ??= env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s))).then(
    () => undefined,
    (e) => {
      ready = null;
      throw e;
    },
  ));
}
