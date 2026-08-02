-- Kian — Supabase schema (v0.1)
-- Run this in the Supabase SQL Editor, or via `supabase db push`.
--
-- Note: Kian uses its OWN JWT auth layer (see src/services/auth.service.ts),
-- not Supabase Auth. Supabase is used purely as the Postgres host. The API
-- connects with the service-role key, so RLS is bypassed and all access
-- control happens in the API layer.

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------------------
-- users
-- ---------------------------------------------------------------------------
create table if not exists public.users (
  id            uuid primary key default gen_random_uuid(),
  email         text not null unique,
  password_hash text not null,
  display_name  text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create index if not exists users_email_idx on public.users (lower(email));

-- ---------------------------------------------------------------------------
-- refresh_tokens — rotating refresh tokens, stored hashed
-- ---------------------------------------------------------------------------
create table if not exists public.refresh_tokens (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references public.users (id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists refresh_tokens_user_idx on public.refresh_tokens (user_id);

-- ---------------------------------------------------------------------------
-- tasks — the things that end up on the wallpaper
-- ---------------------------------------------------------------------------
create table if not exists public.tasks (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.users (id) on delete cascade,
  title        text not null,
  notes        text,
  completed    boolean not null default false,
  completed_at timestamptz,
  position     integer not null default 0,
  due_date     date,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index if not exists tasks_user_idx on public.tasks (user_id, completed, position);
create index if not exists tasks_due_idx on public.tasks (user_id, due_date);

-- ---------------------------------------------------------------------------
-- overlay_settings — one row per user; drives the wallpaper engine
-- ---------------------------------------------------------------------------
create table if not exists public.overlay_settings (
  user_id      uuid primary key references public.users (id) on delete cascade,
  theme        text not null default 'minimal',
  position     text not null default 'top-right',
  show_progress boolean not null default true,
  show_date     boolean not null default true,
  show_quote    boolean not null default false,
  max_tasks     integer not null default 7,
  updated_at    timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- event_logs — application + client activity trail
-- ---------------------------------------------------------------------------
create table if not exists public.event_logs (
  id         bigserial primary key,
  user_id    uuid references public.users (id) on delete set null,
  level      text not null default 'info',
  event      text not null,
  source     text not null default 'api',
  message    text,
  context    jsonb not null default '{}'::jsonb,
  request_id text,
  created_at timestamptz not null default now()
);

create index if not exists event_logs_user_time_idx on public.event_logs (user_id, created_at desc);
create index if not exists event_logs_event_idx on public.event_logs (event, created_at desc);
create index if not exists event_logs_level_idx on public.event_logs (level, created_at desc);

-- ---------------------------------------------------------------------------
-- updated_at maintenance
-- ---------------------------------------------------------------------------
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists users_touch on public.users;
create trigger users_touch before update on public.users
  for each row execute function public.touch_updated_at();

drop trigger if exists tasks_touch on public.tasks;
create trigger tasks_touch before update on public.tasks
  for each row execute function public.touch_updated_at();

drop trigger if exists overlay_settings_touch on public.overlay_settings;
create trigger overlay_settings_touch before update on public.overlay_settings
  for each row execute function public.touch_updated_at();

-- ###########################################################################
-- v0.2 — history, wallpapers, devices
-- ###########################################################################

-- ---------------------------------------------------------------------------
-- devices — registered Kian clients, so history can say *where* something
-- happened ("completed on iPhone", "wallpaper set on MacBook Pro")
-- ---------------------------------------------------------------------------
create table if not exists public.devices (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.users (id) on delete cascade,
  kind        text not null check (kind in ('macos', 'ios', 'web', 'shortcuts')),
  name        text not null,
  model       text,
  last_seen_at timestamptz,
  created_at  timestamptz not null default now()
);

create index if not exists devices_user_idx on public.devices (user_id, kind);

-- ---------------------------------------------------------------------------
-- task_events — the durable trail behind the history/calendar view
--
-- `title_snapshot` is deliberate: it records the title as it was at the moment
-- of the event, so a deleted task still renders correctly in history instead of
-- collapsing to a dangling reference.
-- ---------------------------------------------------------------------------
create table if not exists public.task_events (
  id             bigserial primary key,
  user_id        uuid not null references public.users (id) on delete cascade,
  -- nulled rather than cascaded, so history survives the task being deleted
  task_id        uuid references public.tasks (id) on delete set null,
  action         text not null check (
                   action in ('created', 'completed', 'reopened', 'updated', 'deleted', 'reordered')
                 ),
  title_snapshot text not null,
  source         text not null default 'api'
                 check (source in ('api', 'web', 'macos', 'ios', 'shortcuts', 'voice')),
  device_id      uuid references public.devices (id) on delete set null,
  detail         jsonb not null default '{}'::jsonb,
  occurred_at    timestamptz not null default now()
);

-- A day is just a range on occurred_at, so this btree serves both the timeline
-- and the calendar rollup. (An index on occurred_at::date is impossible here:
-- the cast depends on the TimeZone setting and so isn't IMMUTABLE.)
create index if not exists task_events_user_time_idx
  on public.task_events (user_id, occurred_at desc);
create index if not exists task_events_task_idx on public.task_events (task_id);

-- ---------------------------------------------------------------------------
-- Record task mutations automatically.
--
-- Doing this in triggers rather than the API layer means the trail is complete
-- no matter which client wrote the row — a macOS agent or a Shortcut that
-- forgets to log can't leave a hole in the user's history.
--
-- `kian.source` is an optional per-transaction GUC. Callers that know their
-- origin can `set local kian.source = 'ios'`; everything else defaults to 'api'.
-- ---------------------------------------------------------------------------
create or replace function public.record_task_event()
returns trigger
language plpgsql
as $$
declare
  src text := coalesce(nullif(current_setting('kian.source', true), ''), 'api');
  act text;
begin
  if (tg_op = 'INSERT') then
    insert into public.task_events (user_id, task_id, action, title_snapshot, source)
    values (new.user_id, new.id, 'created', new.title, src);
    return new;

  elsif (tg_op = 'DELETE') then
    -- task_id is deliberately null: this fires AFTER the row is gone, so
    -- referencing old.id would violate the foreign key. title_snapshot is what
    -- carries the deleted task into history anyway.
    insert into public.task_events (user_id, task_id, action, title_snapshot, source)
    values (old.user_id, null, 'deleted', old.title, src);
    return old;

  else
    -- Completion changes are the interesting signal; title edits come next.
    if (new.completed is distinct from old.completed) then
      act := case when new.completed then 'completed' else 'reopened' end;
    elsif (new.title is distinct from old.title) then
      act := 'updated';
    elsif (new.position is distinct from old.position) then
      -- Reordering fires constantly during drag; not worth a history row.
      return new;
    else
      return new;
    end if;

    insert into public.task_events (user_id, task_id, action, title_snapshot, source, detail)
    values (
      new.user_id, new.id, act, new.title, src,
      case when act = 'updated'
           then jsonb_build_object('from', old.title, 'to', new.title)
           else '{}'::jsonb end
    );
    return new;
  end if;
end;
$$;

drop trigger if exists tasks_record_event on public.tasks;
create trigger tasks_record_event
  after insert or update or delete on public.tasks
  for each row execute function public.record_task_event();

-- ---------------------------------------------------------------------------
-- wallpapers — the user's base images. Bytes live in Supabase Storage; this
-- table holds the metadata and which one is currently active.
-- ---------------------------------------------------------------------------
create table if not exists public.wallpapers (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.users (id) on delete cascade,
  label        text,
  storage_path text not null,
  width        integer,
  height       integer,
  dominant_hex text,
  is_active    boolean not null default false,
  created_at   timestamptz not null default now()
);

create index if not exists wallpapers_user_idx on public.wallpapers (user_id, created_at desc);

-- At most one active wallpaper per user, enforced by the database rather than
-- by hoping every write path remembers to clear the previous one.
create unique index if not exists wallpapers_one_active_idx
  on public.wallpapers (user_id) where is_active;

-- ---------------------------------------------------------------------------
-- wallpaper_applications — every time a composited wallpaper actually landed
-- on a device. This is the other half of the history view.
-- ---------------------------------------------------------------------------
create table if not exists public.wallpaper_applications (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references public.users (id) on delete cascade,
  wallpaper_id     uuid references public.wallpapers (id) on delete set null,
  device_id        uuid references public.devices (id) on delete set null,
  theme            text not null,
  overlay_revision text not null,
  status           text not null default 'applied'
                   check (status in ('applied', 'failed', 'skipped')),
  error            text,
  applied_at       timestamptz not null default now()
);

create index if not exists wallpaper_apps_user_time_idx
  on public.wallpaper_applications (user_id, applied_at desc);

-- ---------------------------------------------------------------------------
-- Daily rollup for the calendar. Returns one row per day in range, including
-- days with no activity, so the client can render a continuous grid without
-- filling gaps itself.
-- ---------------------------------------------------------------------------
create or replace function public.kian_daily_activity(
  p_user_id uuid,
  p_from    date,
  p_to      date
)
returns table (
  day              date,
  created_count    integer,
  completed_count  integer,
  deleted_count    integer,
  wallpaper_count  integer
)
language sql
stable
as $$
  with days as (
    select generate_series(p_from, p_to, interval '1 day')::date as day
  ),
  -- Range predicates rather than a cast on the column, so the
  -- (user_id, occurred_at) btree is usable. Days are bucketed in UTC.
  ev as (
    select
      (occurred_at at time zone 'UTC')::date as day,
      count(*) filter (where action = 'created')   as created_count,
      count(*) filter (where action = 'completed') as completed_count,
      count(*) filter (where action = 'deleted')   as deleted_count
    from public.task_events
    where user_id = p_user_id
      and occurred_at >= p_from::timestamptz
      and occurred_at <  (p_to + 1)::timestamptz
    group by 1
  ),
  wp as (
    select (applied_at at time zone 'UTC')::date as day, count(*) as wallpaper_count
    from public.wallpaper_applications
    where user_id = p_user_id
      and status = 'applied'
      and applied_at >= p_from::timestamptz
      and applied_at <  (p_to + 1)::timestamptz
    group by 1
  )
  select
    d.day,
    coalesce(ev.created_count, 0)::integer,
    coalesce(ev.completed_count, 0)::integer,
    coalesce(ev.deleted_count, 0)::integer,
    coalesce(wp.wallpaper_count, 0)::integer
  from days d
  left join ev on ev.day = d.day
  left join wp on wp.day = d.day
  order by d.day;
$$;
