import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
export const ROOT = new URL('../../', import.meta.url).pathname;
export const AUTH_STUB = `
create schema if not exists auth;
create table if not exists auth.users(id uuid primary key);
create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
do $$ begin create role authenticated; exception when duplicate_object then null; end $$;
do $$ begin create role anon; exception when duplicate_object then null; end $$;
`;
export async function makeDb(files) {
  const db = new PGlite();
  await db.exec(AUTH_STUB);
  for (const f of files) await db.exec(fs.readFileSync(f, 'utf8'));
  return db;
}
export async function rpc(db, uid, fn, args) {
  // each call in its own transaction, as PostgREST does
  return db.transaction(async (tx) => {
    await tx.query(`select set_config('app.uid', $1, true)`, [uid]);
    if (fn === 'sync_push') return (await tx.query('select public.sync_push($1::jsonb) r', [JSON.stringify(args.p_changes)])).rows[0].r;
    if (fn === 'sync_pull') return (await tx.query('select public.sync_pull($1, $2) r', [args.p_since, args.p_limit ?? 500])).rows[0].r;
    throw new Error('unknown rpc ' + fn);
  });
}
