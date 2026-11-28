-- App builder: premium AI credits. Run once in Supabase after ai.sql.
-- Security: credits change only on the server. Users can read their own balance and redeem a code,
-- nothing else. Spending, refunds and code creation run in SECURITY DEFINER functions.

-- ----- balances -----
create table if not exists public.profiles (
  user_id uuid primary key references auth.users (id) on delete cascade,
  premium_credits int not null default 2 check (premium_credits >= 0),  -- 2 premium builds to try
  is_admin boolean not null default false,
  created_at timestamptz not null default now()
);
alter table public.profiles enable row level security;
drop policy if exists "read own profile" on public.profiles;
create policy "read own profile" on public.profiles for select to authenticated using ((select auth.uid()) = user_id);
-- no insert/update/delete policies: users cannot change their balance

create or replace function public.new_profile() returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (user_id) values (new.id) on conflict do nothing;
  return new;
end $$;
drop trigger if exists on_auth_user_created_profile on auth.users;
create trigger on_auth_user_created_profile after insert on auth.users for each row execute function public.new_profile();
insert into public.profiles (user_id) select id from auth.users on conflict do nothing;

-- ----- codes people buy -----
create table if not exists public.credit_codes (
  code text primary key,
  credits int not null check (credits > 0),
  note text,
  created_at timestamptz not null default now(),
  redeemed_by uuid references auth.users (id) on delete set null,
  redeemed_at timestamptz
);
alter table public.credit_codes enable row level security; -- no policies: nobody reads codes directly

create table if not exists public.redeem_attempts (
  user_id uuid not null references auth.users (id) on delete cascade,
  day date not null default current_date,
  count int not null default 0,
  primary key (user_id, day)
);
alter table public.redeem_attempts enable row level security; -- no policies

-- ----- premium builds in progress (so continuing or fixing one build doesn't cost again) -----
create table if not exists public.premium_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  uses int not null default 0
);
alter table public.premium_jobs enable row level security; -- no policies

-- ----- server-only: spend, continue, refund -----
create or replace function public.start_premium_job(p_user uuid) returns uuid language plpgsql security definer set search_path = public as $$
declare j uuid;
begin
  update public.profiles set premium_credits = premium_credits - 1 where user_id = p_user and premium_credits > 0;
  if not found then return null; end if;
  insert into public.premium_jobs (user_id) values (p_user) returning id into j;
  return j;
end $$;

create or replace function public.use_premium_job(p_user uuid, p_job uuid) returns boolean language plpgsql security definer set search_path = public as $$
begin
  update public.premium_jobs set uses = uses + 1
  where id = p_job and user_id = p_user and uses < 6 and created_at > now() - interval '1 hour';
  return found;
end $$;

create or replace function public.refund_premium_job(p_user uuid, p_job uuid) returns void language plpgsql security definer set search_path = public as $$
begin
  delete from public.premium_jobs where id = p_job and user_id = p_user and uses = 0 and created_at > now() - interval '10 minutes';
  if found then update public.profiles set premium_credits = premium_credits + 1 where user_id = p_user; end if;
end $$;

revoke all on function public.start_premium_job(uuid), public.use_premium_job(uuid, uuid), public.refund_premium_job(uuid, uuid) from public, anon, authenticated;
grant execute on function public.start_premium_job(uuid), public.use_premium_job(uuid, uuid), public.refund_premium_job(uuid, uuid) to service_role;

-- ----- users: redeem a code (at most 10 tries a day, against guessing) -----
-- Returns the new balance, or -1 for a wrong or used code, or -2 after too many tries today.
-- (It answers instead of raising an error, so that the count of tries is kept.)
create or replace function public.redeem_code(p_code text) returns int language plpgsql security definer set search_path = public as $$
declare tries int; got int; balance int;
begin
  if auth.uid() is null then raise exception 'login'; end if;
  insert into public.redeem_attempts (user_id, count) values (auth.uid(), 1)
  on conflict (user_id, day) do update set count = public.redeem_attempts.count + 1
  returning count into tries;
  if tries > 10 then return -2; end if;
  update public.credit_codes set redeemed_by = auth.uid(), redeemed_at = now()
  where code = upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g')) and redeemed_by is null
  returning credits into got;
  if got is null then return -1; end if;
  insert into public.profiles (user_id) values (auth.uid()) on conflict do nothing;
  update public.profiles set premium_credits = premium_credits + got where user_id = auth.uid() returning premium_credits into balance;
  return balance;
end $$;
revoke all on function public.redeem_code(text) from public, anon;
grant execute on function public.redeem_code(text) to authenticated;

-- ----- the owner: create and see codes, give credits -----
create or replace function public.is_admin() returns boolean language sql security definer set search_path = public stable as $$
  select coalesce((select is_admin from public.profiles where user_id = auth.uid()), false);
$$;

create or replace function public.create_codes(p_count int, p_credits int, p_note text default null) returns setof text language plpgsql security definer set search_path = public, extensions as $$
declare alphabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; c text; b bytea; i int; n int;
begin
  if not public.is_admin() then raise exception 'not_admin'; end if;
  if p_count < 1 or p_count > 50 or p_credits < 1 or p_credits > 200 then raise exception 'bad_numbers'; end if;
  for n in 1..p_count loop
    b := gen_random_bytes(12);
    c := '';
    for i in 0..11 loop
      c := c || substr(alphabet, (get_byte(b, i) % 32) + 1, 1);
      if i in (3, 7) then c := c || '-'; end if;
    end loop;
    insert into public.credit_codes (code, credits, note) values (replace(c, '-', ''), p_credits, p_note);
    return next c;
  end loop;
end $$;

create or replace function public.list_codes() returns table (code text, credits int, note text, created_at timestamptz, redeemed boolean, redeemed_at timestamptz)
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not_admin'; end if;
  return query select substr(k.code, 1, 4) || '-' || substr(k.code, 5, 4) || '-' || substr(k.code, 9, 4), k.credits, k.note, k.created_at, k.redeemed_by is not null, k.redeemed_at
    from public.credit_codes k order by k.created_at desc limit 200;
end $$;

create or replace function public.give_credits(p_email text, p_credits int) returns int language plpgsql security definer set search_path = public as $$
declare uid uuid; balance int;
begin
  if not public.is_admin() then raise exception 'not_admin'; end if;
  select id into uid from auth.users where lower(email) = lower(trim(p_email));
  if uid is null then raise exception 'no_such_user'; end if;
  insert into public.profiles (user_id) values (uid) on conflict do nothing;
  update public.profiles set premium_credits = greatest(0, premium_credits + p_credits) where user_id = uid returning premium_credits into balance;
  return balance;
end $$;

revoke all on function public.create_codes(int, int, text), public.list_codes(), public.give_credits(text, int) from public, anon;
grant execute on function public.create_codes(int, int, text), public.list_codes(), public.give_credits(text, int), public.is_admin() to authenticated;
