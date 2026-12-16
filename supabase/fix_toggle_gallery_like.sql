-- 좋아요 에러 수정 (2026-12-16)
-- 원인: toggle_gallery_like의 반환 변수 like_count와 gallery_posts.like_count
-- 컬럼명이 같아, 한정하지 않은 like_count 참조가
-- "column reference like_count is ambiguous" 오류를 일으켰다.
-- Supabase naesakku 프로젝트 SQL Editor에서 이 파일 전체를 실행하면 된다.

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

revoke all on function public.toggle_gallery_like(uuid, text) from public, anon, authenticated;
grant execute on function public.toggle_gallery_like(uuid, text) to service_role;
