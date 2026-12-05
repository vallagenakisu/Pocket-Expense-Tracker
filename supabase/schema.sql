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
