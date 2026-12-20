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
        when 'categories' then array['name','icon','color','kind','monthly_budget','warning_threshold','archived_at','created_at','deleted_at']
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
