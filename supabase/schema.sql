-- Pocket database schema for a NEW Supabase project. Run in the SQL editor.
-- For an existing project, run supabase/migrations/20261213000000_seamless_sync.sql instead.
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
