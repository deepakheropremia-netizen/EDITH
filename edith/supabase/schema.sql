-- Run this once in Supabase: Dashboard > SQL Editor > New query > paste > Run.
create table if not exists public.lessons (
  name       text primary key,
  title      text not null,
  saved      text,
  sources    jsonb not null default '[]'::jsonb,
  content    text not null,
  updated_at timestamptz not null default now()
);

-- Lock the table: with RLS on and no policies, the public anon key can read nothing.
-- Edith uses the secret service-role key on the server, which bypasses RLS.
alter table public.lessons enable row level security;
