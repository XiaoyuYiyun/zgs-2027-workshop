create table if not exists workshop_state (
  id integer primary key,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists app_kv (
  key text primary key,
  value text not null
);

create table if not exists unlock_attempts (
  id bigserial primary key,
  ip_hash text not null,
  attempted_at timestamptz not null default now()
);

create index if not exists unlock_attempts_ip_time
  on unlock_attempts (ip_hash, attempted_at);
