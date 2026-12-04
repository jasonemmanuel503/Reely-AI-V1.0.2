-- Phase UGC-0: Add commercial ad-safety and ad mood columns to public.music_tracks
-- Idempotent migration: safe to run multiple times in Supabase SQL Editor.

alter table public.music_tracks
  add column if not exists ad_safe boolean not null default false,
  add column if not exists ad_moods jsonb not null default '[]'::jsonb;

create index if not exists idx_music_tracks_ad_safe_active
  on public.music_tracks (ad_safe, active, source);
