-- App builder: AI builds that run on the server by themselves (the app can be closed meanwhile).
-- Run once in Supabase after premium.sql. Only the server writes here; users read their own jobs.

create table if not exists public.ai_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  project_id text not null,
  level text not null default 'free',            -- free (today's messages) | paid (a bought message)
  mode text not null default 'single',           -- team (plan + 3 builders) | single | patch (a fix as small changes)
  fix boolean not null default false,            -- an automatic fix after the game hit errors
  prompt text not null,
  code text not null default '',                 -- the current code, when changing a project
  assets jsonb not null default '{}'::jsonb,     -- pictures the project already has: id -> {url, kind, description}
  premium_job uuid,
  status text not null default 'running',        -- running | done | failed
  stage text not null default 'start',           -- start | building | judging | checking | final | pictures | done
  message text not null default '',              -- the AI's short Hebrew message
  plan text not null default '',
  style text not null default '',
  images jsonb not null default '{}'::jsonb,     -- pictures being drawn: id -> {status, url, kind, description, error}
  pictures_set boolean not null default false,
  html text not null default '',                 -- the chosen code (without the pictures tag)
  provider text not null default '',
  fixes int not null default 0,
  checks jsonb not null default '[]'::jsonb,     -- what the last code check found
  note text not null default '',
  cut boolean not null default false,
  reply_saved boolean not null default false,
  error text not null default '',
  step_errors int not null default 0,
  leases jsonb not null default '{}'::jsonb,     -- which server step is working on what right now
  first_done_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists ai_jobs_user on public.ai_jobs (user_id, created_at desc);
create index if not exists ai_jobs_running on public.ai_jobs (updated_at) where status = 'running';
alter table public.ai_jobs enable row level security;
drop policy if exists "read own jobs" on public.ai_jobs;
create policy "read own jobs" on public.ai_jobs for select to authenticated using ((select auth.uid()) = user_id);

-- one row per builder (or the single writer): its text so far and how it ended
create table if not exists public.ai_job_parts (
  job_id uuid not null references public.ai_jobs (id) on delete cascade,
  part int not null,
  label text not null default '',
  status text not null default 'waiting',        -- waiting | writing | done | failed | slow
  text text not null default '',
  lines int not null default 0,
  provider text not null default '',
  tries int not null default 0,
  score real,
  findings jsonb not null default '[]'::jsonb,
  error text not null default '',
  updated_at timestamptz not null default now(),
  primary key (job_id, part)
);
alter table public.ai_job_parts enable row level security;
drop policy if exists "read own job parts" on public.ai_job_parts;
create policy "read own job parts" on public.ai_job_parts for select to authenticated
using (exists (select 1 from public.ai_jobs j where j.id = job_id and j.user_id = (select auth.uid())));

-- move a job from one stage to the next only if it is still at the expected stage (so two steps never both do it)
create or replace function public.job_advance(p_job uuid, p_from text[], p_to text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update public.ai_jobs set stage = p_to, updated_at = now() where id = p_job and stage = any (p_from) and status = 'running';
  return found;
end $$;

-- a server step takes a task (plan, build:0, draw, ...) unless another step holds it and is still alive
create or replace function public.job_claim(p_job uuid, p_task text, p_lease text, p_stale int default 60) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update public.ai_jobs
  set leases = jsonb_set(leases, array[p_task], jsonb_build_object('lease', p_lease, 'at', extract(epoch from now())), true), updated_at = now()
  where id = p_job and status = 'running'
    and (not (leases ? p_task) or coalesce((leases->p_task->>'at')::float8, 0) < extract(epoch from now()) - p_stale);
  return found;
end $$;

-- "still working on it"; answers whether the step still holds its task and the job is still running
create or replace function public.job_touch(p_job uuid, p_task text, p_lease text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r public.ai_jobs;
begin
  update public.ai_jobs set leases = jsonb_set(leases, array[p_task, 'at'], to_jsonb(extract(epoch from now())), false), updated_at = now()
  where id = p_job and status = 'running' and leases->p_task->>'lease' = p_lease
  returning * into r;
  if not found then return jsonb_build_object('ok', false); end if;
  return jsonb_build_object('ok', true, 'first_done_at', r.first_done_at);
end $$;

create or replace function public.job_release(p_job uuid, p_task text, p_lease text) returns void
language sql security definer set search_path = public as $$
  update public.ai_jobs set leases = leases - p_task, updated_at = now() where id = p_job and leases->p_task->>'lease' = p_lease;
$$;

-- record one picture without overwriting the others
create or replace function public.job_set_image(p_job uuid, p_id text, p_value jsonb) returns void
language sql security definer set search_path = public as $$
  update public.ai_jobs set images = jsonb_set(images, array[p_id], p_value, true), updated_at = now() where id = p_job;
$$;

revoke all on function public.job_advance(uuid, text[], text), public.job_claim(uuid, text, text, int), public.job_touch(uuid, text, text),
  public.job_release(uuid, text, text), public.job_set_image(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.job_advance(uuid, text[], text), public.job_claim(uuid, text, text, int), public.job_touch(uuid, text, text),
  public.job_release(uuid, text, text), public.job_set_image(uuid, text, jsonb) to service_role;

-- A watchdog: every 30 seconds, if a build has been quiet for a while (its server step was stopped),
-- wake the AI function so it carries on from where the build stopped. It asks nothing when all is quiet.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
select cron.unschedule('ai-jobs-watch') where exists (select 1 from cron.job where jobname = 'ai-jobs-watch');
select cron.schedule('ai-jobs-watch', '30 seconds', $$
  select net.http_post(
    url := 'https://wkyytywpibqkhyysfrfy.supabase.co/functions/v1/ai',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{"action": "job-watch"}'::jsonb,
    timeout_milliseconds := 20000)
  where exists (select 1 from public.ai_jobs where status = 'running' and updated_at < now() - interval '50 seconds');
$$);
