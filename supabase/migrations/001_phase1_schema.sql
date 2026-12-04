-- Reely AI — Phase 1 Supabase Persistence Migration
-- Run this migration in your Supabase SQL Editor or via `supabase db push`.
-- All access is server-side via the service-role key; RLS is enabled on every table
-- with no anon/authenticated policies (deny by default).

create extension if not exists pgcrypto;

-- 1. Flow sessions (upgrade-return context for CreateWizard & Studio actions)
create table if not exists public.flow_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  kind text not null check (kind in ('create_wizard', 'studio_action', 'draft')),
  route text not null,
  step integer not null default 1,
  payload jsonb not null default '{}'::jsonb,
  reason text,
  status text not null default 'pending' check (status in ('pending', 'resumed', 'expired', 'cancelled')),
  payment_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '2 hours')
);

create index if not exists idx_flow_sessions_user_status
  on public.flow_sessions (user_id, status, created_at desc);

alter table public.flow_sessions enable row level security;

-- 2. Autosaved wizard drafts (one active draft per user, synced across devices)
create table if not exists public.wizard_drafts (
  id uuid primary key default gen_random_uuid(),
  user_id text not null unique,
  step integer not null default 1,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_wizard_drafts_user
  on public.wizard_drafts (user_id);

alter table public.wizard_drafts enable row level security;

-- 3. User uploads (direct-to-Storage signed uploads with magic-byte + duration verification)
create table if not exists public.uploads (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  kind text not null check (kind in ('image', 'audio', 'voice', 'reference')),
  filename text not null,
  mime text not null,
  size bigint not null default 0,
  storage_bucket text not null default 'user-uploads',
  storage_path text not null,
  duration_s integer,
  rights_confirmed boolean not null default true,
  status text not null default 'pending' check (status in ('pending', 'ready', 'failed')),
  reference_brief jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_uploads_user_created
  on public.uploads (user_id, created_at desc);

alter table public.uploads enable row level security;

-- 4. Music tracks (curated library tracks + user-uploaded audio tracks)
create table if not exists public.music_tracks (
  id text primary key,
  title text not null,
  mood_tags jsonb not null default '[]'::jsonb,
  niche_tags jsonb not null default '[]'::jsonb,
  bpm integer not null default 90,
  duration_s integer not null default 30,
  storage_bucket text not null default 'music-library',
  storage_path text not null,
  source text not null check (source in ('library', 'user')),
  user_id text,
  license_note text not null default '',
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create index if not exists idx_music_tracks_source_active
  on public.music_tracks (source, active, user_id);

alter table public.music_tracks enable row level security;

-- 5. Client error log (error boundaries & upload/export failures)
create table if not exists public.client_errors (
  id uuid primary key default gen_random_uuid(),
  user_id text,
  route text not null,
  message text not null,
  stack text,
  user_agent text,
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_client_errors_created
  on public.client_errors (created_at desc);

alter table public.client_errors enable row level security;

-- 6. Prompt-hash cache for generated scene & character media (quota discipline)
create table if not exists public.generated_media_cache (
  prompt_hash text primary key,
  kind text not null check (kind in ('scene_image', 'character_portrait')),
  storage_bucket text not null default 'generated-media',
  storage_path text not null,
  mime text not null default 'image/png',
  created_at timestamptz not null default now()
);

alter table public.generated_media_cache enable row level security;

-- 7. Supabase Storage buckets (private; accessed via server-generated signed URLs)
insert into storage.buckets (id, name, public, file_size_limit)
values
  ('voice-previews', 'voice-previews', false, 10485760),
  ('music-library', 'music-library', false, 26214400),
  ('user-uploads', 'user-uploads', false, 52428800),
  ('generated-media', 'generated-media', false, 26214400)
on conflict (id) do nothing;
