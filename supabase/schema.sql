-- 내사꾸 전용 Supabase 스키마 (독립 서비스: My.M·모모모 매거진과 별도 프로젝트)
-- Supabase 대시보드 > SQL Editor에 붙여넣어 실행한다. 여러 번 실행해도 안전하다.
--
-- 설계 원칙 (My.M과 동일)
-- - 모든 테이블 RLS 활성화 + anon/authenticated 권한 회수 + 정책 없음.
--   브라우저에서 직접 접근할 수 없고, Vercel API(service_role)만 읽고 쓴다.
-- - 등록자 본인 확인은 owner_key 해시(sha256)로 한다. 원문 키는 저장하지 않는다.
--   초기 등록자 gyeji는 owner_key_hash가 비어 있어 API로 가로챌 수 없다.
-- - 스티커/갤러리 이미지는 data URL 또는 사이트 자산 경로를 image_url에 담는다.
--   (용량이 커지면 Supabase Storage로 옮기고 주소만 넣으면 된다.)

create extension if not exists pgcrypto;

-- 스티커 등록자 (스티커 등록 시 등록자 정보를 받는다)
create table if not exists public.registrants (
  id uuid primary key default gen_random_uuid(),
  name text not null unique check (char_length(name) between 1 and 40),
  intro text check (intro is null or char_length(intro) <= 80),
  instagram_id text check (instagram_id is null or instagram_id ~ '^[A-Za-z0-9._]{1,30}$'),
  avatar_url text check (avatar_url is null or char_length(avatar_url) <= 300000),
  owner_key_hash text,
  created_at timestamptz not null default now()
);

-- 스티커 (초기 My.M 70종 + 개인 등록 + 타이포 생성기)
create table if not exists public.stickers (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 60),
  image_url text not null check (char_length(image_url) <= 900000),
  registrant_id uuid not null references public.registrants(id) on delete cascade,
  is_public boolean not null default true,
  use_count integer not null default 0 check (use_count >= 0),
  is_initial boolean not null default false,
  source text not null default 'upload' check (source in ('initial','upload','typo')),
  typo_text text check (typo_text is null or char_length(typo_text) <= 60),
  created_at timestamptz not null default now()
);
create index if not exists stickers_public_use_idx
  on public.stickers (is_public, use_count desc);
create index if not exists stickers_registrant_idx
  on public.stickers (registrant_id, created_at desc);
-- 초기 스티커는 이름+이미지로 한 번만 들어간다 (스키마 재실행 안전)
create unique index if not exists stickers_initial_unique_idx
  on public.stickers (image_url) where is_initial;

-- 스티커 댓글 (아이콘별)
create table if not exists public.sticker_comments (
  id uuid primary key default gen_random_uuid(),
  sticker_id uuid not null references public.stickers(id) on delete cascade,
  author_name text not null check (char_length(author_name) between 1 and 40),
  author_instagram_id text check (author_instagram_id is null or author_instagram_id ~ '^[A-Za-z0-9._]{1,30}$'),
  body text not null check (char_length(body) between 1 and 300),
  created_at timestamptz not null default now()
);
create index if not exists sticker_comments_sticker_idx
  on public.sticker_comments (sticker_id, created_at asc);

-- 갤러리 완성 사진
create table if not exists public.gallery_posts (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 80),
  author_name text not null check (char_length(author_name) between 1 and 40),
  author_instagram_id text check (author_instagram_id is null or author_instagram_id ~ '^[A-Za-z0-9._]{1,30}$'),
  image_url text not null check (char_length(image_url) <= 1600000),
  layout_json jsonb not null default '{}'::jsonb,
  like_count integer not null default 0 check (like_count >= 0),
  created_at timestamptz not null default now()
);
create index if not exists gallery_posts_like_idx
  on public.gallery_posts (like_count desc, created_at desc);

-- 좋아요 (같은 방문자 중복 방지)
create table if not exists public.gallery_likes (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.gallery_posts(id) on delete cascade,
  visitor_key text not null check (char_length(visitor_key) between 16 and 128),
  created_at timestamptz not null default now(),
  unique (post_id, visitor_key)
);

-- 스티커 사용 기록 (인기순위 집계 근거)
create table if not exists public.sticker_uses (
  id uuid primary key default gen_random_uuid(),
  sticker_id uuid not null references public.stickers(id) on delete cascade,
  post_id uuid references public.gallery_posts(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists sticker_uses_sticker_idx
  on public.sticker_uses (sticker_id, created_at desc);

-- 공개 스티커 사용횟수 원자 증가. 비공개/없으면 null 반환.
create or replace function public.increment_sticker_use(
  p_sticker_id uuid, p_post_id uuid default null)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare v_count integer;
begin
  update public.stickers
     set use_count = use_count + 1
   where id = p_sticker_id and is_public
  returning use_count into v_count;
  if v_count is null then return null; end if;
  insert into public.sticker_uses (sticker_id, post_id)
  values (p_sticker_id, p_post_id);
  return v_count;
end;
$$;

-- 좋아요 토글 원자 처리. 없는 글이면 행 없음.
create or replace function public.toggle_gallery_like(
  p_post_id uuid, p_visitor_key text)
returns table (liked boolean, like_count integer)
language plpgsql
security definer
set search_path = public
as $$
declare v_deleted integer; v_like_count integer;
begin
  if not exists (select 1 from public.gallery_posts where id = p_post_id) then
    return;
  end if;
  delete from public.gallery_likes
   where post_id = p_post_id and visitor_key = p_visitor_key;
  get diagnostics v_deleted = row_count;
  -- 주의: 반환 변수 like_count와 컬럼명이 같아, 컬럼은 반드시 테이블명으로
  -- 한정하고 결과는 v_like_count에 받아야 한다. 한정하지 않으면
  -- "column reference like_count is ambiguous" 오류로 좋아요가 실패한다.
  if v_deleted > 0 then
    update public.gallery_posts
       set like_count = greatest(gallery_posts.like_count - 1, 0)
     where id = p_post_id
    returning gallery_posts.like_count into v_like_count;
    liked := false;
  else
    insert into public.gallery_likes (post_id, visitor_key)
    values (p_post_id, p_visitor_key)
    on conflict (post_id, visitor_key) do nothing;
    update public.gallery_posts
       set like_count = gallery_posts.like_count + 1
     where id = p_post_id
    returning gallery_posts.like_count into v_like_count;
    liked := true;
  end if;
  like_count := v_like_count;
  return next;
end;
$$;

-- 초기 등록자 gyeji + My.M 스티커 70종
insert into public.registrants (name, intro, instagram_id)
values ('gyeji', 'My.M 미니미 등록자', 'gyeji06')
on conflict (name) do nothing;

insert into public.stickers (name, image_url, registrant_id, is_public, is_initial, source)
values
  ('미니미 레드 1', 'assets/mini/red-1.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 그레이 1', 'assets/mini/gray-1.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 레드 2', 'assets/mini/red-2.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 그레이 2', 'assets/mini/gray-2.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 레드 3', 'assets/mini/red-3.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 그레이 3', 'assets/mini/gray-3.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 레드 4', 'assets/mini/red-4.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 그레이 4', 'assets/mini/gray-4.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 레드 5', 'assets/mini/red-5.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 그레이 5', 'assets/mini/gray-5.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 레드 6', 'assets/mini/red-6.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 그레이 6', 'assets/mini/gray-6.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 레드 7', 'assets/mini/red-7.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 그레이 7', 'assets/mini/gray-7.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 레드 8', 'assets/mini/red-8.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 그레이 8', 'assets/mini/gray-8.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 레드 9', 'assets/mini/red-9.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 그레이 9', 'assets/mini/gray-9.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 레드 10', 'assets/mini/red-10.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 그레이 10', 'assets/mini/gray-10.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini1-01', 'assets/mini/mini1-01.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini1-02', 'assets/mini/mini1-02.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini1-03', 'assets/mini/mini1-03.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini1-04', 'assets/mini/mini1-04.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini1-05', 'assets/mini/mini1-05.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini1-06', 'assets/mini/mini1-06.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini1-07', 'assets/mini/mini1-07.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini1-08', 'assets/mini/mini1-08.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini1-09', 'assets/mini/mini1-09.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini1-10', 'assets/mini/mini1-10.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini2-01', 'assets/mini/mini2-01.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini2-02', 'assets/mini/mini2-02.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini2-03', 'assets/mini/mini2-03.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini2-04', 'assets/mini/mini2-04.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini2-05', 'assets/mini/mini2-05.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini2-06', 'assets/mini/mini2-06.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini2-07', 'assets/mini/mini2-07.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini2-08', 'assets/mini/mini2-08.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini2-09', 'assets/mini/mini2-09.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini2-10', 'assets/mini/mini2-10.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini3-01', 'assets/mini/mini3-01.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini3-02', 'assets/mini/mini3-02.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini3-03', 'assets/mini/mini3-03.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini3-04', 'assets/mini/mini3-04.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini3-05', 'assets/mini/mini3-05.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini3-06', 'assets/mini/mini3-06.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini3-07', 'assets/mini/mini3-07.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini3-08', 'assets/mini/mini3-08.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini3-09', 'assets/mini/mini3-09.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini3-10', 'assets/mini/mini3-10.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini4-01', 'assets/mini/mini4-01.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini4-02', 'assets/mini/mini4-02.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini4-03', 'assets/mini/mini4-03.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini4-04', 'assets/mini/mini4-04.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini4-05', 'assets/mini/mini4-05.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini4-06', 'assets/mini/mini4-06.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini4-07', 'assets/mini/mini4-07.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini4-08', 'assets/mini/mini4-08.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini4-09', 'assets/mini/mini4-09.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini4-10', 'assets/mini/mini4-10.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini5-01', 'assets/mini/mini5-01.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini5-02', 'assets/mini/mini5-02.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini5-03', 'assets/mini/mini5-03.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini5-04', 'assets/mini/mini5-04.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini5-05', 'assets/mini/mini5-05.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini5-06', 'assets/mini/mini5-06.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini5-07', 'assets/mini/mini5-07.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini5-08', 'assets/mini/mini5-08.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini5-09', 'assets/mini/mini5-09.png', (select id from public.registrants where name='gyeji'), true, true, 'initial'),
  ('미니미 mini5-10', 'assets/mini/mini5-10.png', (select id from public.registrants where name='gyeji'), true, true, 'initial')
on conflict (image_url) where is_initial do nothing;

alter table public.registrants add column if not exists instagram_id text;
alter table public.gallery_posts add column if not exists author_instagram_id text;
update public.registrants set instagram_id = 'gyeji06'
 where name = 'gyeji' and instagram_id is null;

alter table public.registrants enable row level security;
alter table public.stickers enable row level security;
alter table public.sticker_comments enable row level security;
alter table public.gallery_posts enable row level security;
alter table public.gallery_likes enable row level security;
alter table public.sticker_uses enable row level security;

revoke all on public.registrants from anon, authenticated;
revoke all on public.stickers from anon, authenticated;
revoke all on public.sticker_comments from anon, authenticated;
revoke all on public.gallery_posts from anon, authenticated;
revoke all on public.gallery_likes from anon, authenticated;
revoke all on public.sticker_uses from anon, authenticated;
-- 정책을 만들지 않는다: service_role(API)만 접근한다.
grant all on public.registrants to service_role;
grant all on public.stickers to service_role;
grant all on public.sticker_comments to service_role;
grant all on public.gallery_posts to service_role;
grant all on public.gallery_likes to service_role;
grant all on public.sticker_uses to service_role;

revoke all on function public.increment_sticker_use(uuid, uuid) from public, anon, authenticated;
revoke all on function public.toggle_gallery_like(uuid, text) from public, anon, authenticated;
grant execute on function public.increment_sticker_use(uuid, uuid) to service_role;
grant execute on function public.toggle_gallery_like(uuid, text) to service_role;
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
alter table public.stickers add column if not exists thumbnail_url text;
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
