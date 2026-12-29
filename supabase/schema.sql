-- Pocket database schema for a NEW Supabase project. Run in the SQL editor.
-- For an existing project, run the files in supabase/migrations that it has not run yet, oldest first.
create table if not exists public.categories (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  icon text not null default '✦',
  color text not null default '#9a9a8e',
  kind text not null default 'expense' check (kind in ('expense','income','both')),
  created_at timestamptz not null default now()
);
create table if not exists public.transactions (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('expense','income')),
  title text not null,
  category text not null,
  amount numeric(12,2) not null check (amount > 0),
  date date not null,
  note text,
  created_at timestamptz not null default now()
);
create table if not exists public.savings_goals (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  target numeric(12,2) not null check (target > 0),
  saved numeric(12,2) not null default 0 check (saved >= 0),
  frequency text not null check (frequency in ('daily','monthly','yearly')),
  created_at timestamptz not null default now()
);
alter table public.categories enable row level security;
alter table public.transactions enable row level security;
alter table public.savings_goals enable row level security;

-- ===== Seamless sync (same as the migration file) =====
create sequence if not exists public.sync_seq;

-- ---------------------------------------------------------------------------
-- Savings goal contributions are separate rows so that contributions made on
-- two devices add up instead of conflicting.
create table if not exists public.goal_contributions (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  goal_id uuid not null,
  amount numeric(12,2) not null check (amount <> 0),
  date date not null,
  note text,
  created_at timestamptz not null default now()
);
alter table public.goal_contributions enable row level security;

-- ---------------------------------------------------------------------------
-- Sync columns on every synced table.
do $$
declare
  t text;
begin
  foreach t in array array['transactions','categories','savings_goals','goal_contributions'] loop
    execute format('alter table public.%I add column if not exists field_clock jsonb not null default %L::jsonb', t, '{}');
    execute format('alter table public.%I add column if not exists deleted_at timestamptz', t);
    execute format('alter table public.%I add column if not exists updated_at timestamptz not null default now()', t);
    execute format('alter table public.%I add column if not exists server_seq bigint', t);
    execute format('update public.%I set server_seq = nextval(%L) where server_seq is null', t, 'public.sync_seq');
    execute format('alter table public.%I alter column server_seq set default nextval(%L)', t, 'public.sync_seq');
    execute format('alter table public.%I alter column server_seq set not null', t);
    execute format('create index if not exists %I on public.%I (user_id, server_seq)', t || '_user_seq_idx', t);
  end loop;
end $$;

create or replace function public.sync_stamp() returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  new.server_seq := nextval('public.sync_seq');
  new.updated_at := now();
  return new;
end;
$$;

do $$
declare
  t text;
begin
  foreach t in array array['transactions','categories','savings_goals','goal_contributions'] loop
    execute format('drop trigger if exists sync_stamp on public.%I', t);
    execute format('create trigger sync_stamp before insert or update on public.%I for each row execute function public.sync_stamp()', t);
  end loop;
end $$;

-- Two devices may create a category with the same name; sync_push merges them
-- instead of failing, so the old unique constraint is no longer needed.
alter table public.categories drop constraint if exists categories_user_id_name_key;

-- Length limits for new writes (existing rows are not re-checked).
alter table public.transactions drop constraint if exists transactions_text_limits;
alter table public.transactions add constraint transactions_text_limits
  check (char_length(title) between 1 and 200 and char_length(category) between 1 and 80 and (note is null or char_length(note) <= 1000)) not valid;
alter table public.categories drop constraint if exists categories_text_limits;
alter table public.categories add constraint categories_text_limits
  check (char_length(name) between 1 and 80 and char_length(icon) <= 16 and char_length(color) <= 32) not valid;
alter table public.savings_goals drop constraint if exists savings_goals_text_limits;
alter table public.savings_goals add constraint savings_goals_text_limits
  check (char_length(name) between 1 and 120) not valid;
alter table public.goal_contributions drop constraint if exists goal_contributions_text_limits;
alter table public.goal_contributions add constraint goal_contributions_text_limits
  check (note is null or char_length(note) <= 1000) not valid;

-- ---------------------------------------------------------------------------
-- Access: clients read their own rows; every write goes through sync_push().
drop policy if exists "Users manage own categories" on public.categories;
drop policy if exists "Users manage own transactions" on public.transactions;
drop policy if exists "Users manage own savings goals" on public.savings_goals;
drop policy if exists "Users read own categories" on public.categories;
drop policy if exists "Users read own transactions" on public.transactions;
drop policy if exists "Users read own savings goals" on public.savings_goals;
drop policy if exists "Users read own goal contributions" on public.goal_contributions;
create policy "Users read own categories" on public.categories for select to authenticated using (auth.uid() = user_id);
create policy "Users read own transactions" on public.transactions for select to authenticated using (auth.uid() = user_id);
create policy "Users read own savings goals" on public.savings_goals for select to authenticated using (auth.uid() = user_id);
create policy "Users read own goal contributions" on public.goal_contributions for select to authenticated using (auth.uid() = user_id);

grant usage on schema public to authenticated;
revoke insert, update, delete on public.transactions, public.categories, public.savings_goals, public.goal_contributions from anon, authenticated;
grant select on public.transactions, public.categories, public.savings_goals, public.goal_contributions to authenticated;

-- The previous sync design is replaced.
drop function if exists public.sync_apply_mutation(text, uuid, uuid, bigint, text, jsonb);
drop table if exists public.sync_mutations;
drop table if exists public.sync_tombstones;

-- ---------------------------------------------------------------------------
-- Push: apply a batch of field-level changes.
-- p_changes: [{"entity": "transactions", "id": "<uuid>",
--              "patch": {"title": "Lunch", ...}, "clock": {"title": "<hlc>", ...}}]
-- Returns:   [{"entity", "id", "status": "ok" | "merged" | "rejected", "into"?, "error"?}]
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
-- Pull: rows changed after p_since (including deleted ones), oldest first.
-- Returns {"changes": [{"entity", "row"}], "cursor": <bigint>, "has_more": <bool>}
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

revoke all on function public.sync_push(jsonb) from public, anon;
revoke all on function public.sync_pull(bigint, integer) from public, anon;
grant execute on function public.sync_push(jsonb) to authenticated;
grant execute on function public.sync_pull(bigint, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- Live updates: let Supabase Realtime announce changes to these tables.
do $$
declare
  t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['transactions','categories','savings_goals','goal_contributions'] loop
      if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $$;

-- ===== Bank SMS import (same as migrations/20261213120000_bank_sms_import.sql) =====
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

-- ===== Buckets, unallocated money and savings pool (same as migrations/20261221000000_buckets.sql) =====
-- Pocket: buckets, unallocated money and a savings pool.
--
-- Run after 20261213120000_bank_sms_import.sql. Safe to run more than once.
--
-- How it works
--   * Every new entry moves money from one place to another: from_account and
--     to_account are 'outside', 'unallocated', 'savings' or a bucket id.
--     Balances are never stored; the app adds up the entries.
--   * Entries from before buckets have neither, and count toward no balance.
--   * Buckets are the existing categories, with an optional monthly budget,
--     warning threshold (percent) and archive date.

-- ---------------------------------------------------------------------------
alter table public.transactions add column if not exists from_account text;
alter table public.transactions add column if not exists to_account text;
alter table public.transactions add column if not exists merchant text;

-- The old check allowed only 'expense' and 'income'.
do $$
declare
  v_name text;
begin
  for v_name in
    select c.conname from pg_constraint c
      where c.conrelid = 'public.transactions'::regclass and c.contype = 'c'
        and c.conname <> 'transactions_ledger_checks'
        and pg_get_constraintdef(c.oid) ~ '\mkind\M'
  loop
    execute format('alter table public.transactions drop constraint %I', v_name);
  end loop;
end $$;

-- Each kind of entry may only move money between certain places.
alter table public.transactions drop constraint if exists transactions_ledger_checks;
alter table public.transactions add constraint transactions_ledger_checks check (
  (merchant is null or char_length(merchant) <= 120)
  and (
    (from_account is null and to_account is null and kind in ('expense', 'income'))
    or (
      from_account is not null and to_account is not null and from_account <> to_account
      and char_length(from_account) <= 64 and char_length(to_account) <= 64
      and (
        (kind = 'income' and from_account = 'outside' and to_account = 'unallocated')
        or (kind = 'expense' and to_account = 'outside' and from_account not in ('outside', 'unallocated', 'savings'))
        or (kind = 'allocation' and from_account = 'unallocated' and to_account not in ('outside', 'unallocated', 'savings'))
        or (kind = 'transfer' and from_account not in ('outside', 'unallocated', 'savings') and to_account not in ('outside', 'unallocated', 'savings'))
        or (kind = 'savings_deposit' and to_account = 'savings' and from_account not in ('outside', 'savings'))
        or (kind = 'savings_withdrawal' and from_account = 'savings' and to_account not in ('outside', 'savings'))
      )
    )
  )
);

alter table public.categories add column if not exists monthly_budget numeric(12,2);
alter table public.categories add column if not exists warning_threshold smallint;
alter table public.categories add column if not exists archived_at timestamptz;
alter table public.categories drop constraint if exists categories_bucket_checks;
alter table public.categories add constraint categories_bucket_checks check (
  (monthly_budget is null or monthly_budget >= 0)
  and (warning_threshold is null or warning_threshold between 1 and 99)
);

-- The spending category a bucket counts toward in the charts (a key from lib/spending.ts).
alter table public.categories add column if not exists spend_category text;
alter table public.categories drop constraint if exists categories_spend_category_check;
alter table public.categories add constraint categories_spend_category_check check (
  spend_category is null or spend_category ~ '^[a-z][a-z_]{0,31}$'
);

-- ---------------------------------------------------------------------------
-- Push: same as before, plus the new fields.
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
        when 'transactions' then array['kind','title','category','amount','date','note','merchant','from_account','to_account','created_at','deleted_at']
        when 'categories' then array['name','icon','color','kind','monthly_budget','warning_threshold','spend_category','archived_at','created_at','deleted_at']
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

revoke all on function public.sync_push(jsonb) from public, anon;
grant execute on function public.sync_push(jsonb) to authenticated;
