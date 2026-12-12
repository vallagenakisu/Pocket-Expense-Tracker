-- Pocket: import bank transactions from SMS.
--
-- Run after 20261213000000_seamless_sync.sql. Safe to run more than once.
--
-- How it works
--   * bank_messages holds bank SMS waiting for review ("what was this for?").
--     It syncs like every other table (field_clock, soft deletes, server_seq),
--     so a message imported on one device can be reviewed on another.
--   * An iPhone Shortcuts automation sends each new bank SMS to
--     sms_inbox_push() with a personal import key. The key is stored only as a
--     SHA-256 hash and can be replaced or turned off from the app.
--   * sms_inbox_push() refuses one-time passwords and anything that does not
--     look like a transaction, so security codes are never stored.
--   * The record id is derived from the account and the exact message text, so
--     the same SMS sent twice (or also imported from the Mac) is one record.

-- ---------------------------------------------------------------------------
create table if not exists public.bank_messages (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  body text not null,
  received_at timestamptz,
  status text not null default 'pending',
  transaction_id uuid,
  created_at timestamptz not null default now(),
  field_clock jsonb not null default '{}'::jsonb,
  deleted_at timestamptz,
  updated_at timestamptz not null default now(),
  server_seq bigint not null default nextval('public.sync_seq')
);
alter table public.bank_messages enable row level security;
alter table public.bank_messages drop constraint if exists bank_messages_checks;
alter table public.bank_messages add constraint bank_messages_checks
  check (char_length(body) between 1 and 2000 and status in ('pending', 'added', 'skipped'));
create index if not exists bank_messages_user_seq_idx on public.bank_messages (user_id, server_seq);

drop trigger if exists sync_stamp on public.bank_messages;
create trigger sync_stamp before insert or update on public.bank_messages for each row execute function public.sync_stamp();

drop policy if exists "Users read own bank messages" on public.bank_messages;
create policy "Users read own bank messages" on public.bank_messages for select to authenticated using (auth.uid() = user_id);
revoke insert, update, delete on public.bank_messages from anon, authenticated;
grant select on public.bank_messages to authenticated;

-- One import key per account. No policies: only the functions below use it.
create table if not exists public.sms_import_keys (
  user_id uuid primary key references auth.users(id) on delete cascade,
  key_hash text not null unique,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
alter table public.sms_import_keys enable row level security;
revoke all on public.sms_import_keys from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Push: same as before, plus bank_messages.
create or replace function public.sync_push(p_changes jsonb) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_user uuid := auth.uid();
  v_change jsonb;
  v_entity text;
  v_id uuid;
  v_patch jsonb;
  v_clock jsonb;
  v_allowed text[];
  v_row jsonb;
  v_rowclock jsonb;
  v_new jsonb;
  v_newclock jsonb;
  v_key text;
  v_changed boolean;
  v_cols text;
  v_set text;
  v_existing uuid;
  v_results jsonb := '[]'::jsonb;
begin
  if v_user is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  if jsonb_typeof(p_changes) is distinct from 'array' then
    raise exception 'Expected an array of changes';
  end if;
  if jsonb_array_length(p_changes) > 200 then
    raise exception 'Send at most 200 changes per batch';
  end if;

  -- One writer per account at a time: server_seq then follows commit order.
  perform pg_advisory_xact_lock(hashtextextended('pocket-sync:' || v_user::text, 0));

  for v_change in select value from jsonb_array_elements(p_changes) loop
    begin
      v_entity := v_change->>'entity';
      v_allowed := case v_entity
        when 'transactions' then array['kind','title','category','amount','date','note','created_at','deleted_at']
        when 'categories' then array['name','icon','color','kind','created_at','deleted_at']
        when 'savings_goals' then array['name','target','saved','frequency','created_at','deleted_at']
        when 'goal_contributions' then array['goal_id','amount','date','note','created_at','deleted_at']
        when 'bank_messages' then array['body','received_at','status','transaction_id','created_at','deleted_at']
        else null
      end;
      if v_allowed is null then
        raise exception 'Unsupported entity %', coalesce(v_entity, '(missing)');
      end if;
      v_id := (v_change->>'id')::uuid;
      v_patch := coalesce(v_change->'patch', '{}'::jsonb);
      v_clock := coalesce(v_change->'clock', '{}'::jsonb);

      v_row := null;
      v_rowclock := null;
      execute format('select to_jsonb(t), t.field_clock from public.%I t where t.id = $1 for update', v_entity)
        into v_row, v_rowclock using v_id;
      if v_row is not null and (v_row->>'user_id')::uuid <> v_user then
        raise exception 'This record belongs to another account';
      end if;

      v_new := coalesce(v_row, jsonb_build_object('id', v_id));
      v_newclock := coalesce(v_rowclock, '{}'::jsonb);
      v_changed := false;
      for v_key in select jsonb_object_keys(v_patch) loop
        continue when not (v_key = any(v_allowed)) or (v_clock->>v_key) is null;
        if (v_newclock->>v_key) is null
           or (v_clock->>v_key) collate "C" > (v_newclock->>v_key) collate "C" then
          v_new := jsonb_set(v_new, array[v_key], v_patch->v_key, true);
          v_newclock := jsonb_set(v_newclock, array[v_key], v_clock->v_key, true);
          v_changed := true;
        end if;
      end loop;

      if v_row is not null and not v_changed then
        v_results := v_results || jsonb_build_array(jsonb_build_object('entity', v_entity, 'id', v_id, 'status', 'ok'));
        continue;
      end if;

      -- A new category whose name already exists is merged into the existing one.
      if v_entity = 'categories' and v_row is null and (v_new->>'deleted_at') is null then
        select c.id into v_existing from public.categories c
          where c.user_id = v_user and c.deleted_at is null and lower(c.name) = lower(v_new->>'name')
          limit 1;
        if v_existing is not null then
          v_results := v_results || jsonb_build_array(jsonb_build_object('entity', v_entity, 'id', v_id, 'status', 'merged', 'into', v_existing));
          continue;
        end if;
      end if;

      v_new := v_new || jsonb_build_object('field_clock', v_newclock, 'user_id', v_user);
      select string_agg(quote_ident(a.attname), ', ' order by a.attname),
             string_agg(format('%1$I = excluded.%1$I', a.attname), ', ' order by a.attname)
        into v_cols, v_set
        from pg_attribute a
        where a.attrelid = format('public.%I', v_entity)::regclass
          and a.attnum > 0 and not a.attisdropped
          and a.attname not in ('server_seq', 'updated_at', 'sync_revision')
          and v_new ? a.attname;

      if v_row is null and (v_new->>'deleted_at') is not null then
        -- Deleted before the server ever saw it. Keep a tombstone when the row is
        -- complete (e.g. a default category); otherwise there is nothing to store.
        begin
          execute format('insert into public.%1$I (%2$s) select %2$s from jsonb_populate_record(null::public.%1$I, $1) on conflict (id) do nothing', v_entity, v_cols)
            using v_new;
        exception when not_null_violation or check_violation then
          null;
        end;
      else
        execute format('insert into public.%1$I (%2$s) select %2$s from jsonb_populate_record(null::public.%1$I, $1) on conflict (id) do update set %3$s', v_entity, v_cols, v_set)
          using v_new;
      end if;

      v_results := v_results || jsonb_build_array(jsonb_build_object('entity', v_entity, 'id', v_id, 'status', 'ok'));
    exception when others then
      v_results := v_results || jsonb_build_array(jsonb_build_object(
        'entity', v_entity, 'id', v_change->>'id', 'status', 'rejected', 'error', sqlerrm));
    end;
  end loop;

  return v_results;
end;
$$;

-- ---------------------------------------------------------------------------
-- Pull: same as before, plus bank_messages.
create or replace function public.sync_pull(p_since bigint default 0, p_limit integer default 500) returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_user uuid := auth.uid();
  v_limit integer := least(greatest(coalesce(p_limit, 500), 1), 1000);
  v_since bigint := coalesce(p_since, 0);
  v_changes jsonb;
  v_cursor bigint;
  v_count integer;
begin
  if v_user is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  with changed as (
    select * from (
      (select 'transactions'::text as entity, t.server_seq, to_jsonb(t) - 'user_id' - 'sync_revision' as row
         from public.transactions t where t.user_id = v_user and t.server_seq > v_since order by t.server_seq limit v_limit)
      union all
      (select 'categories', c.server_seq, to_jsonb(c) - 'user_id' - 'sync_revision'
         from public.categories c where c.user_id = v_user and c.server_seq > v_since order by c.server_seq limit v_limit)
      union all
      (select 'savings_goals', g.server_seq, to_jsonb(g) - 'user_id' - 'sync_revision'
         from public.savings_goals g where g.user_id = v_user and g.server_seq > v_since order by g.server_seq limit v_limit)
      union all
      (select 'goal_contributions', gc.server_seq, to_jsonb(gc) - 'user_id'
         from public.goal_contributions gc where gc.user_id = v_user and gc.server_seq > v_since order by gc.server_seq limit v_limit)
      union all
      (select 'bank_messages', b.server_seq, to_jsonb(b) - 'user_id'
         from public.bank_messages b where b.user_id = v_user and b.server_seq > v_since order by b.server_seq limit v_limit)
    ) u
    order by server_seq
    limit v_limit
  )
  select coalesce(jsonb_agg(jsonb_build_object('entity', entity, 'row', row) order by server_seq), '[]'::jsonb),
         max(server_seq),
         count(*)
    into v_changes, v_cursor, v_count
    from changed;
  return jsonb_build_object('changes', v_changes, 'cursor', coalesce(v_cursor, v_since), 'has_more', v_count >= v_limit);
end;
$$;

-- ---------------------------------------------------------------------------
-- Import key: create (or replace), read its status, turn it off.
-- The key itself is returned once and never stored.
create or replace function public.sms_import_key_create() returns text
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_user uuid := auth.uid();
  v_key text;
begin
  if v_user is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  v_key := 'pocket_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  insert into public.sms_import_keys (user_id, key_hash)
    values (v_user, encode(sha256(convert_to(v_key, 'UTF8')), 'hex'))
    on conflict (user_id) do update set key_hash = excluded.key_hash, created_at = now(), last_used_at = null;
  return v_key;
end;
$$;

create or replace function public.sms_import_key_info() returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_user uuid := auth.uid();
  v_info jsonb;
begin
  if v_user is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  select jsonb_build_object('created_at', k.created_at, 'last_used_at', k.last_used_at) into v_info
    from public.sms_import_keys k where k.user_id = v_user;
  return v_info;
end;
$$;

create or replace function public.sms_import_key_revoke() returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  delete from public.sms_import_keys where user_id = auth.uid();
end;
$$;

-- ---------------------------------------------------------------------------
-- Inbox: called by the iPhone automation with the import key (no sign-in).
-- Returns {"status": "added" | "duplicate" | "ignored", "reason"?}.
create or replace function public.sms_inbox_push(p_key text, p_body text, p_received_at timestamptz default null) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_user uuid;
  v_digest bytea;
  v_id uuid;
  v_pending integer;
  v_inserted integer;
  v_seed constant text := '000000000000000:0000:seed';
begin
  select k.user_id into v_user from public.sms_import_keys k
    where k.key_hash = encode(sha256(convert_to(coalesce(p_key, ''), 'UTF8')), 'hex');
  if v_user is null then
    raise exception 'Unknown import key. Create a new one in Pocket.' using errcode = '28000';
  end if;
  if p_body is null or char_length(btrim(p_body)) = 0 or char_length(p_body) > 2000 then
    return jsonb_build_object('status', 'ignored', 'reason', 'empty or too long');
  end if;
  -- Never store security codes.
  if p_body ~* '\motp\M|one[ -]?time pass|verification code|security code|\mpin\M' then
    return jsonb_build_object('status', 'ignored', 'reason', 'one-time code');
  end if;
  if not (p_body ~* 'citytouch txn'
          or (p_body ~* '(tk|bdt)\.?\s*[0-9]'
              and p_body ~* '(debit|credit|withdraw|deposit|purchase|spent|paid|payment|received|transfer)'
              and p_body ~* '(a/c|account|card|\*\*|xxx)')) then
    return jsonb_build_object('status', 'ignored', 'reason', 'not a transaction');
  end if;

  perform pg_advisory_xact_lock(hashtextextended('pocket-sync:' || v_user::text, 0));
  select count(*) into v_pending from public.bank_messages b
    where b.user_id = v_user and b.status = 'pending' and b.deleted_at is null;
  if v_pending >= 1000 then
    raise exception 'Too many bank messages are waiting for review in Pocket.';
  end if;

  -- Same id as bankMessageId() in lib/bank-sms.ts.
  v_digest := sha256(convert_to('pocket-bank-sms:' || v_user::text || ':' || p_body, 'UTF8'));
  v_digest := set_byte(v_digest, 6, (get_byte(v_digest, 6) & 15) | 64);
  v_digest := set_byte(v_digest, 8, (get_byte(v_digest, 8) & 63) | 128);
  v_id := encode(substring(v_digest from 1 for 16), 'hex')::uuid;

  -- Seed clocks: any decision made in the app (added, skipped) always wins.
  insert into public.bank_messages (id, user_id, body, received_at, status, created_at, field_clock)
    values (v_id, v_user, p_body, coalesce(p_received_at, now()), 'pending', now(),
            jsonb_build_object('body', v_seed, 'received_at', v_seed, 'status', v_seed, 'created_at', v_seed))
    on conflict (id) do nothing;
  get diagnostics v_inserted = row_count;
  update public.sms_import_keys set last_used_at = now() where user_id = v_user;
  return jsonb_build_object('status', case when v_inserted > 0 then 'added' else 'duplicate' end);
end;
$$;

revoke all on function public.sync_push(jsonb) from public, anon;
revoke all on function public.sync_pull(bigint, integer) from public, anon;
revoke all on function public.sms_import_key_create() from public, anon;
revoke all on function public.sms_import_key_info() from public, anon;
revoke all on function public.sms_import_key_revoke() from public, anon;
revoke all on function public.sms_inbox_push(text, text, timestamptz) from public;
grant execute on function public.sync_push(jsonb) to authenticated;
grant execute on function public.sync_pull(bigint, integer) to authenticated;
grant execute on function public.sms_import_key_create() to authenticated;
grant execute on function public.sms_import_key_info() to authenticated;
grant execute on function public.sms_import_key_revoke() to authenticated;
grant execute on function public.sms_inbox_push(text, text, timestamptz) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Live updates: a new SMS shows up in an open app right away.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'bank_messages') then
    alter publication supabase_realtime add table public.bank_messages;
  end if;
end $$;
