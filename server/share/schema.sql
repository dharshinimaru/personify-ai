-- Run once against the database in DATABASE_URL. Safe to run again.

create table if not exists installs (
  install_id uuid primary key,
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  version text not null,
  os text not null,
  os_major integer not null,
  node_major integer not null,
  agents jsonb not null,
  model text not null,
  days_since_install integer not null,
  consent_version integer not null,
  -- Rate limit: requests in the current hour.
  window_start timestamptz not null default now(),
  window_count integer not null default 0
);
create index if not exists installs_last_seen on installs (last_seen);

create table if not exists daily_numbers (
  install_id uuid not null references installs (install_id) on delete cascade,
  day date not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (install_id, day)
);
create index if not exists daily_numbers_day on daily_numbers (day);

create table if not exists examples (
  install_id uuid not null references installs (install_id) on delete cascade,
  example_id text not null,
  day date not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (install_id, example_id)
);
create index if not exists examples_install_day on examples (install_id, day);
create index if not exists examples_day on examples (day);

-- Ids that asked to be deleted, so a send already on its way can't put them back. Nothing else is kept.
create table if not exists deleted_installs (
  install_id uuid primary key,
  deleted_at timestamptz not null default now()
);

-- The second consent: may this install's own explanations be kept. Additive.
alter table installs add column if not exists text_consent boolean not null default false;

-- Their own short explanations, already scrubbed on their machine, apart from everything else.
create table if not exists example_words (
  install_id uuid not null references installs (install_id) on delete cascade,
  example_id text not null,
  reason text,
  condition text,
  updated_at timestamptz not null default now(),
  primary key (install_id, example_id)
);
