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
