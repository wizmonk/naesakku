-- 내사꾸 관리자 페이지 마이그레이션 (2026-12-16)
-- 관리자 키, 오류 로그, 관리자 가림 표시 컬럼.
-- Supabase 대시보드 > SQL Editor에서 실행한다. 여러 번 실행해도 안전하다.
-- 모모모 매거진과 같은 Supabase 프로젝트를 쓰므로 새 테이블에는
-- naesakku_ 접두사를 붙인다 (테이블명 규칙: <서비스>_<용도>).

-- 관리자 키 (scrypt 해시만 저장, 원문은 저장하지 않는다)
create table if not exists public.naesakku_admin_keys (
  id uuid primary key default gen_random_uuid(),
  key_hash text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 오류 로그 (서버 API 실패 + 공개 화면 자바스크립트 오류)
create table if not exists public.naesakku_error_logs (
  id uuid primary key default gen_random_uuid(),
  source text not null default 'server' check (source in ('server','client')),
  path text check (path is null or char_length(path) <= 300),
  message text not null check (char_length(message) between 1 and 1000),
  status integer,
  detail text check (detail is null or char_length(detail) <= 2000),
  is_resolved boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists naesakku_error_logs_created_idx
  on public.naesakku_error_logs (created_at desc);

-- 관리자 가림: 신고 자동 숨김(is_hidden)과 구분한다.
-- 관리자 가림 댓글은 공개 화면에 "관리자에 의해 가려진 글입니다"로 남는다.
alter table public.stickers add column if not exists hidden_by_admin boolean not null default false;
alter table public.stickers add column if not exists hidden_reason text;
alter table public.stickers add column if not exists hidden_at timestamptz;

alter table public.gallery_posts add column if not exists hidden_by_admin boolean not null default false;
alter table public.gallery_posts add column if not exists hidden_reason text;
alter table public.gallery_posts add column if not exists hidden_at timestamptz;

alter table public.sticker_comments add column if not exists hidden_by_admin boolean not null default false;
alter table public.sticker_comments add column if not exists hidden_reason text;
alter table public.sticker_comments add column if not exists hidden_at timestamptz;

alter table public.naesakku_admin_keys enable row level security;
alter table public.naesakku_error_logs enable row level security;
revoke all on public.naesakku_admin_keys from anon, authenticated;
revoke all on public.naesakku_error_logs from anon, authenticated;
grant all on public.naesakku_admin_keys to service_role;
grant all on public.naesakku_error_logs to service_role;
