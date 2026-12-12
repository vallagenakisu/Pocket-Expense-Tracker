-- Run in the Supabase SQL editor. Rows belong to the signed-in user.
create table if not exists public.categories (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  icon text not null default '✦',
  color text not null default '#9a9a8e',
  kind text not null default 'expense' check (kind in ('expense','income','both')),
  created_at timestamptz not null default now(),
  unique(user_id, name)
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
alter table public.categories enable row level security;
alter table public.transactions enable row level security;
create policy "Users manage own categories" on public.categories for all to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "Users manage own transactions" on public.transactions for all to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

create table if not exists public.savings_goals (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  target numeric(12,2) not null check (target > 0),
  saved numeric(12,2) not null default 0 check (saved >= 0),
  frequency text not null check (frequency in ('daily','monthly','yearly')),
  created_at timestamptz not null default now()
);
alter table public.savings_goals enable row level security;
create policy "Users manage own savings goals" on public.savings_goals for all to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- Allow signed-in clients to use the tables; RLS above still restricts each
-- user to rows whose user_id matches their authenticated account.
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.categories, public.transactions, public.savings_goals to authenticated;
-- Conflict-safe, offline-first synchronization for Pocket.
-- Existing rows start at revision 1; clients use compare-and-swap RPCs from now on.
alter table public.transactions add column if not exists sync_revision bigint not null default 1 check (sync_revision > 0);
alter table public.categories add column if not exists sync_revision bigint not null default 1 check (sync_revision > 0);
alter table public.savings_goals add column if not exists sync_revision bigint not null default 1 check (sync_revision > 0);

create table if not exists public.sync_tombstones (
  user_id uuid not null references auth.users(id) on delete cascade,
  entity text not null check (entity in ('transactions','categories','savings_goals')),
  entity_id uuid not null,
  revision bigint not null check (revision > 0),
  deleted_at timestamptz not null default now(),
  primary key (user_id, entity, entity_id)
);
alter table public.sync_tombstones enable row level security;
drop policy if exists "Users read own sync tombstones" on public.sync_tombstones;
create policy "Users read own sync tombstones" on public.sync_tombstones
  for select to authenticated using (auth.uid() = user_id);
grant select on public.sync_tombstones to authenticated;

create table if not exists public.sync_mutations (
  user_id uuid not null references auth.users(id) on delete cascade,
  mutation_id uuid not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  primary key (user_id, mutation_id)
);
alter table public.sync_mutations enable row level security;
revoke all on public.sync_mutations from anon, authenticated;

create or replace function public.sync_apply_mutation(
  p_entity text,
  p_entity_id uuid,
  p_mutation_id uuid,
  p_expected_revision bigint,
  p_operation text,
  p_payload jsonb default null
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_user uuid := auth.uid();
  v_table text;
  v_revision bigint;
  v_record jsonb;
  v_tombstone_revision bigint;
  v_result jsonb;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if p_entity not in ('transactions','categories','savings_goals') then raise exception 'Unsupported sync entity'; end if;
  if p_operation not in ('upsert','delete') then raise exception 'Unsupported sync operation'; end if;
  if p_expected_revision < 0 then raise exception 'Invalid expected revision'; end if;

  -- Serialize even when the row does not exist yet. Client timestamps never decide the winner.
  perform pg_advisory_xact_lock(hashtextextended(v_user::text || ':' || p_entity || ':' || p_entity_id::text, 0));
  select result into v_result from public.sync_mutations where user_id = v_user and mutation_id = p_mutation_id;
  if found then return v_result; end if;

  v_table := p_entity;
  execute format('select sync_revision, to_jsonb(t) from public.%I t where id = $1 and user_id = $2 for update', v_table)
    into v_revision, v_record using p_entity_id, v_user;
  select revision into v_tombstone_revision from public.sync_tombstones
    where user_id = v_user and entity = p_entity and entity_id = p_entity_id for update;

  if p_operation = 'delete' then
    if v_revision is null then
      if v_tombstone_revision is not null then
        v_result := jsonb_build_object('status','deleted','revision',v_tombstone_revision,'record',null);
      elsif p_expected_revision = 0 then
        insert into public.sync_tombstones(user_id,entity,entity_id,revision) values(v_user,p_entity,p_entity_id,1)
          on conflict (user_id,entity,entity_id) do nothing;
        v_result := jsonb_build_object('status','deleted','revision',1,'record',null);
      else
        v_result := jsonb_build_object('status','conflict','revision',null,'record',null);
      end if;
    elsif v_revision <> p_expected_revision then
      v_result := jsonb_build_object('status','conflict','revision',v_revision,'record',v_record);
    else
      execute format('delete from public.%I where id = $1 and user_id = $2', v_table) using p_entity_id, v_user;
      v_revision := v_revision + 1;
      insert into public.sync_tombstones(user_id,entity,entity_id,revision) values(v_user,p_entity,p_entity_id,v_revision)
        on conflict (user_id,entity,entity_id) do update set revision=excluded.revision, deleted_at=now();
      v_result := jsonb_build_object('status','deleted','revision',v_revision,'record',null);
    end if;
  elsif v_tombstone_revision is not null then
    -- A deleted id is never revived. Keeping a local copy requires a new id.
    v_result := jsonb_build_object('status','deleted_remotely','revision',v_tombstone_revision,'record',null);
  elsif v_revision is null and p_expected_revision <> 0 then
    v_result := jsonb_build_object('status','conflict','revision',null,'record',null);
  elsif v_revision is not null and v_revision <> p_expected_revision then
    v_result := jsonb_build_object('status','conflict','revision',v_revision,'record',v_record);
  else
    if p_entity = 'transactions' then
      if v_revision is null then
        insert into public.transactions(id,user_id,kind,title,category,amount,date,note,sync_revision)
        values(p_entity_id,v_user,p_payload->>'kind',p_payload->>'title',p_payload->>'category',(p_payload->>'amount')::numeric,(p_payload->>'date')::date,p_payload->>'note',1)
        returning sync_revision,to_jsonb(transactions.*) into v_revision,v_record;
      else
        update public.transactions set kind=p_payload->>'kind',title=p_payload->>'title',category=p_payload->>'category',amount=(p_payload->>'amount')::numeric,date=(p_payload->>'date')::date,note=p_payload->>'note',sync_revision=v_revision+1
        where id=p_entity_id and user_id=v_user returning sync_revision,to_jsonb(transactions.*) into v_revision,v_record;
      end if;
    elsif p_entity = 'categories' then
      if v_revision is null then
        insert into public.categories(id,user_id,name,icon,color,kind,sync_revision)
        values(p_entity_id,v_user,p_payload->>'name',coalesce(p_payload->>'icon','✦'),coalesce(p_payload->>'color','#9a9a8e'),coalesce(p_payload->>'kind','expense'),1)
        returning sync_revision,to_jsonb(categories.*) into v_revision,v_record;
      else
        update public.categories set name=p_payload->>'name',icon=coalesce(p_payload->>'icon','✦'),color=coalesce(p_payload->>'color','#9a9a8e'),kind=coalesce(p_payload->>'kind','expense'),sync_revision=v_revision+1
        where id=p_entity_id and user_id=v_user returning sync_revision,to_jsonb(categories.*) into v_revision,v_record;
      end if;
    else
      if v_revision is null then
        insert into public.savings_goals(id,user_id,name,target,saved,frequency,created_at,sync_revision)
        values(p_entity_id,v_user,p_payload->>'name',(p_payload->>'target')::numeric,coalesce((p_payload->>'saved')::numeric,0),p_payload->>'frequency',coalesce((p_payload->>'created_at')::timestamptz,now()),1)
        returning sync_revision,to_jsonb(savings_goals.*) into v_revision,v_record;
      else
        update public.savings_goals set name=p_payload->>'name',target=(p_payload->>'target')::numeric,saved=coalesce((p_payload->>'saved')::numeric,0),frequency=p_payload->>'frequency',sync_revision=v_revision+1
        where id=p_entity_id and user_id=v_user returning sync_revision,to_jsonb(savings_goals.*) into v_revision,v_record;
      end if;
    end if;
    v_result := jsonb_build_object('status','applied','revision',v_revision,'record',v_record);
  end if;

  insert into public.sync_mutations(user_id,mutation_id,result) values(v_user,p_mutation_id,v_result);
  return v_result;
end;
$$;

revoke all on function public.sync_apply_mutation(text,uuid,uuid,bigint,text,jsonb) from public, anon;
grant execute on function public.sync_apply_mutation(text,uuid,uuid,bigint,text,jsonb) to authenticated;
