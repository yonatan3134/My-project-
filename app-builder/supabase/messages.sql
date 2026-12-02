-- App builder: one AI (a team of ten models). Each user gets a few messages a day and may use at most a
-- share of the day's AI; after that, message packs they ask to buy and the owner approves.
-- Run once in Supabase after jobs.sql.

-- ----- settings the owner changes in the admin screen -----
create table if not exists public.ai_settings (
  id int primary key default 1 check (id = 1),
  daily_messages int not null default 3,          -- free messages per user per day
  daily_capacity bigint not null default 3000000, -- about how many tokens the free AI services give per day
  user_share real not null default 0.1,           -- each user may use this part of it per day (10%)
  updated_at timestamptz not null default now()
);
insert into public.ai_settings (id) values (1) on conflict do nothing;
alter table public.ai_settings enable row level security;
drop policy if exists "everyone reads settings" on public.ai_settings;
create policy "everyone reads settings" on public.ai_settings for select to anon, authenticated using (true);

-- profiles.premium_credits now counts the messages a user bought; nobody starts with bought messages
alter table public.profiles alter column premium_credits set default 0;

-- ----- how much AI each build uses -----
alter table public.ai_jobs add column if not exists paid boolean not null default false; -- a bought message (no daily share limit)
alter table public.ai_jobs add column if not exists budget bigint;                       -- tokens this build may use (null: no limit)
alter table public.ai_jobs add column if not exists tokens bigint not null default 0;    -- tokens it used so far
alter table public.ai_jobs add column if not exists team jsonb not null default '{}'::jsonb; -- {builders, judge, reviewers}
alter table public.ai_jobs add column if not exists judge text not null default '';      -- why the judge chose the winner

-- server only: count the tokens a build used, for the build and for its user's day
create or replace function public.job_spend(p_job uuid, p_tokens int) returns void
language plpgsql security definer set search_path = public as $$
declare u uuid;
begin
  if p_tokens <= 0 then return; end if;
  update public.ai_jobs set tokens = tokens + p_tokens where id = p_job returning user_id into u;
  if u is null then return; end if;
  insert into public.ai_usage (user_id, day, kind, count) values (u, current_date, 'tokens', p_tokens)
  on conflict (user_id, day, kind) do update set count = public.ai_usage.count + excluded.count;
end $$;

-- server only: a build that failed before writing anything gives its message back
create or replace function public.refund_message(p_user uuid) returns void
language sql security definer set search_path = public as $$
  update public.ai_usage set count = count - 1 where user_id = p_user and day = current_date and kind = 'message' and count > 0;
$$;

revoke all on function public.job_spend(uuid, int), public.refund_message(uuid) from public, anon, authenticated;
grant execute on function public.job_spend(uuid, int), public.refund_message(uuid) to service_role;

-- ----- buying message packs: the user asks, the owner approves in the admin screen -----
create table if not exists public.purchase_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  email text not null default '',
  pack int not null check (pack > 0),
  note text not null default '',
  status text not null default 'pending', -- pending | approved | rejected
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
create index if not exists purchase_requests_pending on public.purchase_requests (created_at) where status = 'pending';
alter table public.purchase_requests enable row level security;
drop policy if exists "read own requests" on public.purchase_requests;
create policy "read own requests" on public.purchase_requests for select to authenticated using ((select auth.uid()) = user_id);

create or replace function public.request_purchase(p_pack int, p_note text default '') returns uuid
language plpgsql security definer set search_path = public as $$
declare r uuid;
begin
  if auth.uid() is null then raise exception 'login'; end if;
  if p_pack not in (10, 30, 100) then raise exception 'bad_pack'; end if;
  if (select count(*) from public.purchase_requests where user_id = auth.uid() and status = 'pending') >= 3 then raise exception 'too_many'; end if;
  insert into public.purchase_requests (user_id, email, pack, note)
  values (auth.uid(), coalesce((select email from auth.users where id = auth.uid()), ''), p_pack, left(coalesce(p_note, ''), 300))
  returning id into r;
  return r;
end $$;
revoke all on function public.request_purchase(int, text) from public, anon;
grant execute on function public.request_purchase(int, text) to authenticated;

-- ----- the owner -----
create or replace function public.list_purchase_requests() returns table (id uuid, email text, pack int, note text, status text, created_at timestamptz)
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not_admin'; end if;
  return query select r.id, r.email, r.pack, r.note, r.status, r.created_at from public.purchase_requests r
    order by (r.status = 'pending') desc, r.created_at desc limit 100;
end $$;

-- approve: the user gets the pack; returns their new balance (0 when rejected or already decided)
create or replace function public.decide_purchase(p_id uuid, p_approve boolean) returns int
language plpgsql security definer set search_path = public as $$
declare u uuid; n int; balance int := 0;
begin
  if not public.is_admin() then raise exception 'not_admin'; end if;
  update public.purchase_requests set status = case when p_approve then 'approved' else 'rejected' end, decided_at = now()
  where id = p_id and status = 'pending' returning user_id, pack into u, n;
  if u is null or not p_approve then return 0; end if;
  insert into public.profiles (user_id) values (u) on conflict do nothing;
  update public.profiles set premium_credits = premium_credits + n where user_id = u returning premium_credits into balance;
  return balance;
end $$;

-- today's use of the AI, for the admin screen
create or replace function public.usage_today() returns table (tokens bigint, users bigint, messages bigint, builds bigint)
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not_admin'; end if;
  return query select
    coalesce((select sum(count) from public.ai_usage where day = current_date and kind = 'tokens'), 0)::bigint,
    (select count(distinct user_id) from public.ai_usage where day = current_date and kind in ('tokens', 'message'))::bigint,
    coalesce((select sum(count) from public.ai_usage where day = current_date and kind = 'message'), 0)::bigint,
    (select count(*) from public.ai_jobs where created_at::date = current_date)::bigint;
end $$;

create or replace function public.set_ai_settings(p_messages int, p_capacity bigint) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not_admin'; end if;
  if p_messages < 0 or p_messages > 100 or p_capacity < 10000 then raise exception 'bad_numbers'; end if;
  update public.ai_settings set daily_messages = p_messages, daily_capacity = p_capacity, updated_at = now() where id = 1;
end $$;

revoke all on function public.list_purchase_requests(), public.decide_purchase(uuid, boolean), public.usage_today(), public.set_ai_settings(int, bigint) from public, anon;
grant execute on function public.list_purchase_requests(), public.decide_purchase(uuid, boolean), public.usage_today(), public.set_ai_settings(int, bigint) to authenticated;
