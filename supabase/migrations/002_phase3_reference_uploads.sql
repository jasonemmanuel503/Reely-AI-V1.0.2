-- Reely AI — Phase 3 Reference Uploads Migration
-- Run this migration in your Supabase SQL Editor if Phase 1 was already applied.

alter table public.uploads drop constraint if exists uploads_kind_check;
alter table public.uploads add constraint uploads_kind_check
  check (kind in ('image', 'audio', 'voice', 'reference'));

alter table public.uploads
  add column if not exists reference_brief jsonb;

update storage.buckets
  set file_size_limit = 52428800
  where id = 'user-uploads';
