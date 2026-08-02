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

-- ###########################################################################
-- v0.3 — user preferences, wallpaper presets, event provenance
-- ###########################################################################

-- ---------------------------------------------------------------------------
-- user_preferences — everything on the Settings page that isn't about how the
-- overlay *renders*. Kept separate from overlay_settings on purpose: that table
-- is read by the macOS agent and the iOS Shortcut on every poll, and it has no
-- business shipping the user's voice choice to a wallpaper compositor.
-- ---------------------------------------------------------------------------
create table if not exists public.user_preferences (
  user_id              uuid primary key references public.users (id) on delete cascade,
  -- 'browser' means "don't call ElevenLabs, use the client's own synthesiser"
  voice_id             text not null default 'rachel'
                       check (voice_id in ('rachel', 'adam', 'bella', 'browser')),
  speak_replies        boolean not null default true,
  wake_word            boolean not null default false,
  auto_apply_wallpaper boolean not null default true,
  notify_on_failure    boolean not null default false,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

drop trigger if exists user_preferences_touch on public.user_preferences;
create trigger user_preferences_touch before update on public.user_preferences
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- devices — identity for upsert. A client heartbeat shouldn't create a new row
-- every time it starts; (user, kind, name) is stable enough to be the key.
-- ---------------------------------------------------------------------------
create unique index if not exists devices_user_identity_idx
  on public.devices (user_id, kind, name);

-- ---------------------------------------------------------------------------
-- wallpapers — bundled presets alongside uploads.
--
-- A preset has no bytes in Storage: `preview` holds a CSS background value the
-- web app renders directly, and the native clients generate the same gradient.
-- That lets a brand-new account have a working wallpaper before it has uploaded
-- anything, so storage_path can no longer be required.
-- ---------------------------------------------------------------------------
alter table public.wallpapers
  add column if not exists preview text,
  add column if not exists kind text not null default 'upload';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'wallpapers_kind_check'
  ) then
    alter table public.wallpapers
      add constraint wallpapers_kind_check check (kind in ('preset', 'upload'));
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'wallpapers_has_source_check'
  ) then
    -- Every row must be renderable by *something*.
    alter table public.wallpapers
      add constraint wallpapers_has_source_check
      check (storage_path is not null or preview is not null);
  end if;
end
$$;

alter table public.wallpapers alter column storage_path drop not null;

-- ---------------------------------------------------------------------------
-- Provenance on tasks.
--
-- The history view says *where* something happened ("completed on iPhone",
-- "added by voice"). The trigger used to read that from a `kian.source` GUC,
-- which only works over a direct Postgres connection — the API talks to
-- Supabase over PostgREST, where every statement is its own transaction and a
-- `set local` has nowhere to live. So the writer stamps the row instead, and
-- the trigger reads the stamp.
-- ---------------------------------------------------------------------------
alter table public.tasks
  add column if not exists origin_source text not null default 'api',
  add column if not exists origin_device_id uuid references public.devices (id) on delete set null;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'tasks_origin_source_check'
  ) then
    alter table public.tasks
      add constraint tasks_origin_source_check
      check (origin_source in ('api', 'web', 'macos', 'ios', 'shortcuts', 'voice'));
  end if;
end
$$;

create or replace function public.record_task_event()
returns trigger
language plpgsql
as $$
declare
  -- Row stamp first, then the GUC (still honoured for direct psql/agent
  -- connections), then a safe default.
  src text;
  dev uuid;
  act text;
begin
  if (tg_op = 'DELETE') then
    -- Deleting a user cascades: Postgres removes the users row first, then the
    -- tasks that reference it. Writing a history row here would violate
    -- task_events_user_id_fkey — and that history is on its way out anyway.
    if not exists (select 1 from public.users where id = old.user_id) then
      return old;
    end if;

    src := coalesce(old.origin_source, nullif(current_setting('kian.source', true), ''), 'api');
    dev := old.origin_device_id;
    -- task_id is deliberately null: this fires AFTER the row is gone, so
    -- referencing old.id would violate the foreign key. title_snapshot is what
    -- carries the deleted task into history anyway.
    insert into public.task_events (user_id, task_id, action, title_snapshot, source, device_id)
    values (old.user_id, null, 'deleted', old.title, src, dev);
    return old;
  end if;

  src := coalesce(new.origin_source, nullif(current_setting('kian.source', true), ''), 'api');
  dev := new.origin_device_id;

  if (tg_op = 'INSERT') then
    insert into public.task_events (user_id, task_id, action, title_snapshot, source, device_id)
    values (new.user_id, new.id, 'created', new.title, src, dev);
    return new;
  end if;

  -- Completion changes are the interesting signal; title edits come next.
  if (new.completed is distinct from old.completed) then
    act := case when new.completed then 'completed' else 'reopened' end;
  elsif (new.title is distinct from old.title) then
    act := 'updated';
  else
    -- Reordering fires constantly during drag, and a bare provenance restamp
    -- isn't history either.
    return new;
  end if;

  insert into public.task_events (user_id, task_id, action, title_snapshot, source, device_id, detail)
  values (
    new.user_id, new.id, act, new.title, src, dev,
    case when act = 'updated'
         then jsonb_build_object('from', old.title, 'to', new.title)
         else '{}'::jsonb end
  );
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- Seed the built-in wallpaper presets for a user. Idempotent — safe to call on
-- every first read of the library.
-- ---------------------------------------------------------------------------
create or replace function public.kian_seed_wallpapers(p_user_id uuid)
returns void
language plpgsql
as $$
declare
  n integer;
begin
  select count(*) into n from public.wallpapers where user_id = p_user_id;
  if n > 0 then return; end if;

  insert into public.wallpapers (user_id, label, kind, preview, width, height, dominant_hex, is_active)
  values
    (p_user_id, 'Nebula', 'preset',
     'radial-gradient(ellipse at 22% 18%, #3b1d6e 0%, transparent 55%), radial-gradient(ellipse at 78% 82%, #7c2d8f 0%, transparent 50%), linear-gradient(160deg, #100a20 0%, #05030b 60%, #1a0d2e 100%)',
     5120, 2880, '#3b1d6e', true),
    (p_user_id, 'Deep Field', 'preset',
     'radial-gradient(ellipse at 70% 30%, #1e3a5f 0%, transparent 55%), linear-gradient(200deg, #0b1220 0%, #05030b 70%)',
     5120, 2880, '#1e3a5f', false),
    (p_user_id, 'Ember', 'preset',
     'radial-gradient(ellipse at 30% 70%, #7c2d12 0%, transparent 55%), linear-gradient(140deg, #1a0b08 0%, #05030b 70%)',
     3840, 2160, '#7c2d12', false);
end;
$$;

-- ---------------------------------------------------------------------------
-- waitlist — the landing page signup form.
--
-- Unauthenticated writes, so it holds nothing but an email and where it came
-- from. Re-submitting the same address is a no-op, not a duplicate row (and
-- not an error the visitor has to see).
--
-- The uniqueness is on the bare column, not lower(email): PostgREST's upsert
-- resolves ON CONFLICT by column name and cannot target an expression index.
-- The API lowercases before writing, which makes the two equivalent.
-- ---------------------------------------------------------------------------
create table if not exists public.waitlist (
  id         uuid primary key default gen_random_uuid(),
  email      text not null,
  source     text not null default 'web',
  created_at timestamptz not null default now()
);

drop index if exists public.waitlist_email_idx;
create unique index if not exists waitlist_email_key on public.waitlist (email);

-- ###########################################################################
-- v0.4 — rendered wallpapers
--
-- Up to here a "wallpaper" was only ever a base image plus a description of how
-- the overlay *should* look. This section adds the artifact itself: the API
-- composites the overlay onto the base with sharp and stores the resulting PNG,
-- so a task added by voice from a phone produces a finished wallpaper without
-- any client being awake to draw it.
-- ###########################################################################

-- ---------------------------------------------------------------------------
-- wallpapers — uploads carry real bytes now, so keep what came in with them.
-- Presets still have no storage_path; the renderer synthesises their gradient.
-- ---------------------------------------------------------------------------
alter table public.wallpapers
  add column if not exists mime_type     text,
  add column if not exists bytes         integer,
  add column if not exists original_name text;

-- ---------------------------------------------------------------------------
-- wallpaper_renders — one row per composited PNG, newest first.
--
-- Distinct from wallpaper_applications on purpose: a render is something the
-- server produced, an application is a client reporting it actually set the
-- desktop. A render with no application means the image is waiting for a device
-- to come and collect it.
--
-- `trigger_event` is not called `trigger` because that's a reserved word in
-- Postgres and would need quoting at every call site.
-- ---------------------------------------------------------------------------
create table if not exists public.wallpaper_renders (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.users (id) on delete cascade,
  wallpaper_id  uuid references public.wallpapers (id) on delete set null,
  storage_path  text not null,
  width         integer not null,
  height        integer not null,
  bytes         integer,
  theme         text not null,
  position      text not null,
  task_count    integer not null default 0,
  done_count    integer not null default 0,
  revision      text not null,
  trigger_event text not null default 'manual',
  -- What the user would recognise: the title of the task that caused this.
  trigger_label text,
  source        text not null default 'api',
  device_id     uuid references public.devices (id) on delete set null,
  created_at    timestamptz not null default now()
);

create index if not exists wallpaper_renders_user_time_idx
  on public.wallpaper_renders (user_id, created_at desc);

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'wallpaper_renders_trigger_check'
  ) then
    alter table public.wallpaper_renders
      add constraint wallpaper_renders_trigger_check
      check (trigger_event in (
        'task.created', 'task.completed', 'task.reopened', 'task.updated',
        'task.deleted', 'settings.changed', 'wallpaper.changed', 'manual'
      ));
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- The calendar's wallpaper count now tracks renders rather than applications.
--
-- Applications only exist once a macOS or iOS client is running to report them,
-- so counting those left the column stuck at zero for every web-only user.
-- A render is the event that actually happened that day.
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
    select (created_at at time zone 'UTC')::date as day, count(*) as wallpaper_count
    from public.wallpaper_renders
    where user_id = p_user_id
      and created_at >= p_from::timestamptz
      and created_at <  (p_to + 1)::timestamptz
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

-- ---------------------------------------------------------------------------
-- The overlay prints today's date, so the renderer needs to know whose "today"
-- it is. Without this every wallpaper rendered after 18:30 IST would show
-- yesterday. The web client reports the browser's IANA zone on first load.
-- ---------------------------------------------------------------------------
alter table public.user_preferences
  add column if not exists timezone text not null default 'UTC';

-- ###########################################################################
-- v0.5 — agent conversations
--
-- Kian's replies used to be regex output with no state. Now that a model
-- produces them, the turn history has to survive the request: continuity
-- within a session, and something to replay when the user comes back.
-- ###########################################################################

create table if not exists public.conversations (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references public.users (id) on delete cascade,
  title      text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists conversations_user_time_idx
  on public.conversations (user_id, updated_at desc);

-- ---------------------------------------------------------------------------
-- agent_messages — one row per turn, in the shape the Messages API wants.
--
-- `content` holds the full content-block array rather than a flattened string,
-- because tool_use and tool_result blocks have to round-trip verbatim: replay
-- an assistant turn without its tool_use block and the following tool_result
-- has nothing to attach to, and the API rejects the request.
--
-- `text` is the same turn flattened for display. Denormalised on purpose — the
-- history UI shouldn't have to understand content blocks to render a bubble.
--
-- Tool results are sent back with role 'user', which is why the check allows
-- only the two API roles rather than a separate 'tool' one.
-- ---------------------------------------------------------------------------
create table if not exists public.agent_messages (
  id              bigserial primary key,
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  user_id         uuid not null references public.users (id) on delete cascade,
  role            text not null check (role in ('user', 'assistant')),
  content         jsonb not null,
  text            text,
  created_at      timestamptz not null default now()
);

-- The loop reads the newest N of one conversation, ordered by id.
create index if not exists agent_messages_conversation_idx
  on public.agent_messages (conversation_id, id desc);

drop trigger if exists conversations_touch on public.conversations;
create trigger conversations_touch before update on public.conversations
  for each row execute function public.touch_updated_at();

-- ###########################################################################
-- v0.6 — the list belongs to a day, and the day belongs to the user
--
-- Two related bugs. First, tasks had no notion of which day they were on, so
-- GET /v1/tasks returned every task the account had ever created and the list
-- never rolled over — a task added on the 2nd was still sitting on the list on
-- the 3rd, alongside everything already ticked off.
--
-- Second, days were bucketed in UTC. For a user in IST that meant "today" only
-- flipped at 05:30 local, so for five and a half hours every morning the app
-- and the wallpaper both disagreed with the calendar on the wall.
--
-- A task now carries the local calendar day it sits on. The API rolls anything
-- still open forward onto today the first time a new day is read; completed
-- rows stay behind on the day they were finished, which is what makes a past
-- day a record rather than a rolling backlog.
-- ###########################################################################

alter table public.tasks
  add column if not exists list_day date;

-- Existing rows belong to the day they were created. UTC is the only bucketing
-- the old data ever had, so it is also the only honest backfill.
update public.tasks
   set list_day = (created_at at time zone 'UTC')::date
 where list_day is null;

-- A safety net only. Every write path sets list_day explicitly from the user's
-- own zone; this default just stops a stray insert from violating NOT NULL.
alter table public.tasks
  alter column list_day set default (now() at time zone 'UTC')::date;

alter table public.tasks
  alter column list_day set not null;

create index if not exists tasks_day_idx
  on public.tasks (user_id, list_day, position);

-- ---------------------------------------------------------------------------
-- The calendar rollup buckets in the user's zone rather than UTC.
--
-- Dropped rather than replaced: adding a parameter creates a second function
-- instead of replacing the first, and the two would then be ambiguous for any
-- three-argument call.
-- ---------------------------------------------------------------------------
drop function if exists public.kian_daily_activity(uuid, date, date);

create or replace function public.kian_daily_activity(
  p_user_id  uuid,
  p_from     date,
  p_to       date,
  p_timezone text default 'UTC'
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
  -- Range predicates on the raw timestamptz keep the btree usable; only the
  -- grouping expression pays for the zone conversion.
  ev as (
    select
      (occurred_at at time zone p_timezone)::date as day,
      count(*) filter (where action = 'created')   as created_count,
      count(*) filter (where action = 'completed') as completed_count,
      count(*) filter (where action = 'deleted')   as deleted_count
    from public.task_events
    where user_id = p_user_id
      and occurred_at >= (p_from::timestamp at time zone p_timezone)
      and occurred_at <  ((p_to + 1)::timestamp at time zone p_timezone)
    group by 1
  ),
  wp as (
    select (created_at at time zone p_timezone)::date as day, count(*) as wallpaper_count
    from public.wallpaper_renders
    where user_id = p_user_id
      and created_at >= (p_from::timestamp at time zone p_timezone)
      and created_at <  ((p_to + 1)::timestamp at time zone p_timezone)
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
