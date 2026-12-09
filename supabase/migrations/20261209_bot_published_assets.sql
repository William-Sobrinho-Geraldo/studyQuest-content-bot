-- StudyQuest content bot: durable tracking of already-published assets.
--
-- This replaces the ephemeral `*_used.*` rename (lost on Render Free sleep) with a
-- Supabase-backed source of truth. Access is restricted to the `service_role`
-- (RLS is enabled with no policies, so the public `anon` role has no access).
--
-- Applied via Supabase Management API (database/query) on 2026-12-09.

create table if not exists public.bot_published_assets (
  id uuid primary key default gen_random_uuid(),
  content_type text not null check (content_type in ('post', 'story', 'reel')),
  asset_name text not null,
  cycle integer not null default 1,
  slot text,
  instagram_media_id text,
  used_at timestamptz not null default now(),
  constraint bot_published_assets_unique unique (content_type, cycle, asset_name)
);

create table if not exists public.bot_asset_cycles (
  content_type text primary key check (content_type in ('post', 'story', 'reel')),
  current_cycle integer not null default 1
);

-- Atomically bump the active cycle for a content type (used by the stories reset).
create or replace function public.bot_increment_cycle(p_content_type text)
returns integer
language sql
as $$
  insert into public.bot_asset_cycles (content_type, current_cycle)
  values (p_content_type, 1)
  on conflict (content_type)
  do update set current_cycle = bot_asset_cycles.current_cycle + 1
  returning current_cycle;
$$;

alter table public.bot_published_assets enable row level security;
alter table public.bot_asset_cycles enable row level security;

-- Seed cycle 1.
insert into public.bot_asset_cycles (content_type, current_cycle)
values
  ('post', 1),
  ('story', 1),
  ('reel', 1)
on conflict (content_type) do nothing;

-- posts: only 1.png is already used, so the next post starts from 2.png.
-- stories: intentionally left clean (no seeds) so every eligible story asset is
-- available in the current cycle.
insert into public.bot_published_assets (content_type, asset_name, cycle, slot)
values
  ('post', '1.png', 1, 'manual-seed')
on conflict (content_type, cycle, asset_name) do nothing;
