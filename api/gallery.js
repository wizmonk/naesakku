// /api/gallery
// GET  : 갤러리 목록. ?order=likes|recent (기본 likes), ?limit=
// POST : 완성 사진 등록. {title, author_name, author_instagram_id?, image_url(data URL jpeg),
//        layout, sticker_ids:[사용한 공개 스티커 id]} — 사용횟수도 함께 올린다.
'use strict';
const { supabaseConfig, supabaseRequest, sendJson, notConfigured, upstreamError,
  rateLimited, parseBody, cleanText, cleanInstaId, validImage, isUuid,
  ownerKeyFrom, hashOwnerKey, hashPassword } = require('./_lib');

const MAX_IMAGE_LENGTH = 1600000;
const MAX_LAYOUT_LENGTH = 60000;
const SELECT = 'id,title,author_name,author_instagram_id,image_url,thumbnail_url,like_count,created_at';
const SELECT_OLD = 'id,title,author_name,author_instagram_id,image_url,like_count,created_at';

async function handleGet(req, res, db) {
  const query = req.query || {};
  const order = query.order === 'recent' ? 'created_at.desc' : 'like_count.desc,created_at.desc';
  const limitRaw = Number.parseInt(query.limit, 10);
  const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(limitRaw, 120) : 60;
  // 신고로 숨겨진 글 제외 (마이그레이션 전이면 필터 없이 재시도)
  let { response, data } = await supabaseRequest(db,
    'gallery_posts?select=' + SELECT + '&is_hidden=eq.false&order=' +
    encodeURIComponent(order) + '&limit=' + limit, { method: 'GET' });
  if (!response.ok) { // 마이그레이션 전 DB 폴백 (썸네일 컬럼 없음)
    ({ response, data } = await supabaseRequest(db,
      'gallery_posts?select=' + SELECT_OLD + '&order=' + encodeURIComponent(order) +
      '&limit=' + limit, { method: 'GET' }));
  }
  if (response.ok && Array.isArray(data)) {
    // 썸네일이 있는 글은 목록에서 원본을 빼 응답을 가볍게 한다.
    // 원본은 GET /api/gallery/:id 로 크게보기 때 가져온다.
    data.forEach((g) => { if (g.thumbnail_url) g.image_url = null; });
  }
  if (!response.ok || !Array.isArray(data)) return upstreamError(res, 'GET gallery', response.status);
  // visitor_key가 오면 내 좋아요 여부를 함께 준다 (새로고침 후 상태 유지)
  const visitorKey = typeof query.visitor_key === 'string' ? query.visitor_key : '';
  if (/^[A-Za-z0-9_-]{16,128}$/.test(visitorKey) && data.length) {
    const ids = data.map((g) => g.id).join(',');
    const likes = await supabaseRequest(db,
      'gallery_likes?select=post_id&visitor_key=eq.' + encodeURIComponent(visitorKey) +
      '&post_id=in.(' + ids + ')', { method: 'GET' });
    const likedSet = new Set(likes.response.ok && Array.isArray(likes.data)
      ? likes.data.map((l) => l.post_id) : []);
    data.forEach((g) => { g.liked_by_me = likedSet.has(g.id); });
    return sendJson(res, 200, { ok: true, configured: true, posts: data }, 'private, no-store');
  }
  return sendJson(res, 200, { ok: true, configured: true, posts: data },
    'public, s-maxage=15, stale-while-revalidate=120');
}

async function handlePost(req, res, db) {
  if (rateLimited(req, 'naesakku-gallery-post', 20, 10 * 60 * 1000)) {
    return sendJson(res, 429, { ok: false, error: 'rate_limited',
      message: '시도가 너무 많아요. 잠시 후 다시 해주세요.' });
  }
  const body = parseBody(req);
  if (body === null) return sendJson(res, 400, { ok: false, error: 'invalid_json' });
  const title = cleanText(body.title, 80) || '내가 꾸민 사진';
  const author = cleanText(body.author_name, 40);
  if (!author) return sendJson(res, 400, { ok: false, error: 'author_required',
    message: '등록자 이름을 입력하세요.' });
  if (!validImage(body.image_url, MAX_IMAGE_LENGTH) ||
      !String(body.image_url).startsWith('data:image/')) {
    return sendJson(res, 400, { ok: false, error: 'invalid_image',
      message: '완성 사진 이미지가 없거나 너무 커요.' });
  }
  const authorInsta = body.author_instagram_id == null || body.author_instagram_id === ''
    ? null : cleanInstaId(body.author_instagram_id);
  if (body.author_instagram_id && !authorInsta) {
    return sendJson(res, 400, { ok: false, error: 'invalid_instagram_id',
      message: '인스타 아이디를 확인해 주세요.' });
  }
  let layout = body.layout && typeof body.layout === 'object' ? body.layout : {};
  if (JSON.stringify(layout).length > MAX_LAYOUT_LENGTH) layout = {};
  const stickerIds = Array.isArray(body.sticker_ids)
    ? [...new Set(body.sticker_ids.filter(isUuid))].slice(0, 40) : [];

  const ownerKey = ownerKeyFrom(req, body);
  const deletePassword = typeof body.delete_password === 'string'
    ? body.delete_password : '';
  if (deletePassword && (deletePassword.length < 4 || deletePassword.length > 64)) {
    return sendJson(res, 400, { ok: false, error: 'invalid_delete_password',
      message: '삭제 비밀번호는 4자 이상으로 입력하세요.' });
  }
  const row = { title, author_name: author, author_instagram_id: authorInsta,
    image_url: body.image_url, layout_json: layout };
  if (validImage(body.thumbnail_url, 400000) &&
      String(body.thumbnail_url).startsWith('data:image/')) {
    row.thumbnail_url = body.thumbnail_url;
  }
  if (ownerKey) row.owner_key_hash = hashOwnerKey(ownerKey);
  if (deletePassword) row.delete_password_hash = hashPassword(deletePassword);
  let { response, data } = await supabaseRequest(db, 'gallery_posts', {
    method: 'POST', headers: { Prefer: 'return=representation' },
    body: JSON.stringify(row),
  });
  let passwordSaved = !!row.delete_password_hash;
  if (!response.ok && (row.owner_key_hash || row.delete_password_hash)) {
    // 마이그레이션 전 DB 폴백: 해시 컬럼 없이 등록 (비밀번호는 저장되지 않음)
    delete row.owner_key_hash; delete row.delete_password_hash;
    delete row.thumbnail_url;
    passwordSaved = false;
    ({ response, data } = await supabaseRequest(db, 'gallery_posts', {
      method: 'POST', headers: { Prefer: 'return=representation' },
      body: JSON.stringify(row),
    }));
  }
  if (!response.ok || !Array.isArray(data) || !data[0]) {
    return upstreamError(res, 'POST gallery', response.status);
  }
  const post = data[0];
  // 사용한 공개 스티커 사용횟수 증가 + 사용 기록 (실패해도 등록은 유지)
  let usesRecorded = 0;
  for (const sid of stickerIds) {
    const r = await supabaseRequest(db, 'rpc/increment_sticker_use', {
      method: 'POST', body: JSON.stringify({ p_sticker_id: sid, p_post_id: post.id }),
    });
    if (r.response.ok && typeof r.data === 'number') usesRecorded++;
  }
  return sendJson(res, 201, { ok: true, configured: true,
    post: { id: post.id, title: post.title, author_name: post.author_name,
      author_instagram_id: post.author_instagram_id || null,
      image_url: post.image_url, like_count: post.like_count,
      created_at: post.created_at },
    sticker_uses_recorded: usesRecorded, password_saved: passwordSaved });
}

module.exports = async function handler(req, res) {
  const db = supabaseConfig();
  if (!db) return notConfigured(res);
  try {
    if (req.method === 'GET') return await handleGet(req, res, db);
    if (req.method === 'POST') return await handlePost(req, res, db);
    return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  } catch (e) {
    console.error('gallery handler error:', e && e.message);
    return upstreamError(res, 'gallery handler', 0);
  }
};
