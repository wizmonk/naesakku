-- 내사꾸 스티커 썸네일 분리 (2026-12-16)
-- 목록·순위 응답에는 192px 썸네일만 보내고, 붙일 때 원본을 조회한다.
-- 옛 스티커·갤러리 글 썸네일은 관리자 페이지 오류 점검 탭의
-- '옛 데이터 썸네일 소급' 버튼으로 채운다. 여러 번 실행해도 안전하다.
alter table public.stickers add column if not exists thumbnail_url text;
alter table public.gallery_posts add column if not exists thumbnail_url text;
create index if not exists stickers_thumbnail_missing_idx
  on public.stickers (created_at) where thumbnail_url is null;
create index if not exists gallery_thumbnail_missing_idx
  on public.gallery_posts (created_at) where thumbnail_url is null;
