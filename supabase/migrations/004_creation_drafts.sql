-- Reely AI — Phase 6 Multi-Draft Persistence Migration
-- Creates public.creation_drafts and idempotently migrates existing wizard_drafts rows.

create table if not exists public.creation_drafts (
  id text primary key,
  user_id text not null,
  kind text not null check (kind in ('reel', 'video', 'avatar', 'ugc')),
  step integer not null default 1,
  payload_json jsonb not null default '{}'::jsonb,
  title text not null default 'Untitled reel',
  thumbnail_url text,
  status text not null default 'active' check (status in ('active', 'converted')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_creation_drafts_user_status_updated
  on public.creation_drafts (user_id, status, updated_at desc);

create index if not exists idx_creation_drafts_status_updated
  on public.creation_drafts (status, updated_at);

alter table public.creation_drafts enable row level security;

-- Idempotent one-time copy of legacy single wizard_drafts rows into creation_drafts
insert into public.creation_drafts (
  id,
  user_id,
  kind,
  step,
  payload_json,
  title,
  thumbnail_url,
  status,
  created_at,
  updated_at
)
select
  'legacy-wizard-' || w.user_id,
  w.user_id,
  'reel',
  greatest(1, least(5, coalesce(w.step, 1))),
  coalesce(w.payload, '{}'::jsonb),
  coalesce(
    nullif(
      trim(
        coalesce(
          w.payload->>'topic',
          w.payload->>'title',
          ''
        )
      ),
      ''
    ),
    'Untitled reel'
  ),
  null,
  'active',
  w.created_at,
  w.updated_at
from public.wizard_drafts w
on conflict (id) do nothing;
