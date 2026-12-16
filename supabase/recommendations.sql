-- 내사꾸 권장사항 마이그레이션 (2026-12-16)
-- 내 갤러리 삭제·댓글 삭제(본인 키 해시), 신고 수집·자동 숨김(3건).
-- Supabase 대시보드 > SQL Editor에서 실행한다. 여러 번 실행해도 안전하다.
-- API는 이 SQL 실행 전에도 폴백으로 동작하지만, 삭제·신고 숨김은 실행 후부터 된다.

alter table public.gallery_posts add column if not exists owner_key_hash text;
alter table public.gallery_posts add column if not exists is_hidden boolean not null default false;
alter table public.gallery_posts add column if not exists report_count integer not null default 0;

alter table public.stickers add column if not exists is_hidden boolean not null default false;
alter table public.stickers add column if not exists report_count integer not null default 0;

alter table public.sticker_comments add column if not exists owner_key_hash text;
alter table public.sticker_comments add column if not exists is_hidden boolean not null default false;
alter table public.sticker_comments add column if not exists report_count integer not null default 0;

create table if not exists public.content_reports (
  id uuid primary key default gen_random_uuid(),
  target_type text not null check (target_type in ('gallery','sticker','comment')),
  target_id uuid not null,
  visitor_key text not null check (char_length(visitor_key) between 16 and 128),
  created_at timestamptz not null default now(),
  unique (target_type, target_id, visitor_key)
);
create index if not exists content_reports_target_idx
  on public.content_reports (target_type, target_id);

alter table public.content_reports enable row level security;
revoke all on public.content_reports from anon, authenticated;
grant all on public.content_reports to service_role;

alter table public.gallery_posts add column if not exists delete_password_hash text;

alter table public.gallery_posts add column if not exists thumbnail_url text;
