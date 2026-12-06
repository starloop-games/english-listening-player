-- 在 Supabase 项目的 SQL Editor 中运行以下 SQL，一次建好两张表：
-- 1. listening_exams：按家庭口令（family_code）完全隔离存储各家专属题库
-- 2. listening_shares：用于生成 6 位短分享码，让朋友自由选择是否导入单套好卷

create table if not exists listening_exams (
  id text primary key,
  family_code text not null,
  title text not null,
  created_at bigint not null,
  source_type text,
  payload jsonb not null
);

create index if not exists idx_listening_exams_family_code
  on listening_exams (family_code, created_at desc);

create table if not exists listening_shares (
  code text primary key,
  title text not null,
  created_at bigint not null,
  payload jsonb not null
);

-- 如使用 Supabase Service Role Key（推荐，仅放 Cloudflare 后端环境变量），可开启 RLS 且不开放公开匿名读写：
alter table listening_exams enable row level security;
alter table listening_shares enable row level security;

-- 如果你选择填的是 Supabase Anon Key，可取消下面两行注释以允许读写：
-- create policy "exams_anon_access" on listening_exams for all using (true) with check (true);
-- create policy "shares_anon_access" on listening_shares for all using (true) with check (true);
