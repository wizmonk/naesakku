// /api/gallery/:id — 내 갤러리 사진 삭제
// DELETE + x-owner-key 헤더: 등록 때 저장한 owner_key 해시가 맞아야 삭제된다.
'use strict';
const { supabaseConfig, supabaseRequest, sendJson, notConfigured, upstreamError,
  rateLimited, parseBody, isUuid, ownerKeyFrom, keyMatches,
  verifyPassword } = require('../_lib');

module.exports = async function handler(req, res) {
  const db = supabaseConfig();
  if (!db) return notConfigured(res);
  const id = req.query && req.query.id;
  if (!isUuid(id)) return sendJson(res, 400, { ok: false, error: 'invalid_id' });
  if (req.method === 'GET') {
    // 크게보기용 원본 조회 (목록은 썸네일만 받는다)
    try {
      let found = await supabaseRequest(db,
        'gallery_posts?id=eq.' + id +
        '&select=id,title,author_name,author_instagram_id,image_url,thumbnail_url,like_count,created_at&limit=1',
        { method: 'GET' });
      if (!found.response.ok) {
        found = await supabaseRequest(db,
          'gallery_posts?id=eq.' + id +
          '&select=id,title,author_name,author_instagram_id,image_url,like_count,created_at&limit=1',
          { method: 'GET' });
      }
      if (!found.response.ok || !Array.isArray(found.data)) {
        return upstreamError(res, 'GET gallery post', found.response.status);
      }
      if (!found.data[0]) {
        return sendJson(res, 404, { ok: false, error: 'not_found',
          message: '사진을 찾을 수 없어요.' });
      }
      return sendJson(res, 200, { ok: true, configured: true, post: found.data[0] },
        'public, s-maxage=30, stale-while-revalidate=120');
    } catch (e) {
      console.error('gallery get handler error:', e && e.message);
      return upstreamError(res, 'gallery get handler', 0);
    }
  }
  if (req.method !== 'DELETE') {
    return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  }
  if (rateLimited(req, 'naesakku-gallery-delete', 20, 10 * 60 * 1000)) {
    return sendJson(res, 429, { ok: false, error: 'rate_limited',
      message: '시도가 너무 많아요. 잠시 후 다시 해주세요.' });
  }
  try {
    const body = parseBody(req) || {};
    const ownerKey = ownerKeyFrom(req, body);
    let found = await supabaseRequest(db,
      'gallery_posts?id=eq.' + id +
      '&select=id,owner_key_hash,delete_password_hash&limit=1', { method: 'GET' });
    if (!found.response.ok) { // 마이그레이션 전 DB 폴백
      found = await supabaseRequest(db,
        'gallery_posts?id=eq.' + id + '&select=id,owner_key_hash&limit=1',
        { method: 'GET' });
    }
    if (!found.response.ok || !Array.isArray(found.data)) {
      return upstreamError(res, 'GET gallery for delete', found.response.status);
    }
    if (!found.data[0]) {
      return sendJson(res, 404, { ok: false, error: 'not_found',
        message: '사진을 찾을 수 없어요.' });
    }
    const post = found.data[0];
    const passwordOk = post.delete_password_hash
      ? verifyPassword(body.delete_password, post.delete_password_hash)
      : false;
    // 비밀번호가 정해진 글은 비밀번호로, 옛 글은 등록 브라우저 키로 삭제한다.
    const allowed = post.delete_password_hash
      ? passwordOk
      : keyMatches(ownerKey, post.owner_key_hash);
    if (!allowed) {
      return sendJson(res, 403, { ok: false, error: 'password_mismatch',
        message: post.delete_password_hash
          ? '삭제 비밀번호가 맞지 않아요.'
          : '등록했던 브라우저에서만 삭제할 수 있어요.' });
    }
    const del = await supabaseRequest(db, 'gallery_posts?id=eq.' + id,
      { method: 'DELETE' });
    if (!del.response.ok) return upstreamError(res, 'DELETE gallery', del.response.status);
    return sendJson(res, 200, { ok: true, configured: true, deleted: true });
  } catch (e) {
    console.error('gallery delete handler error:', e && e.message);
    return upstreamError(res, 'gallery delete handler', 0);
  }
};
