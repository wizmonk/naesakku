// /api/stickers/:id/comments — 아이콘별 댓글
// GET: 목록 (오래된 순), POST: {author_name, body}
'use strict';
const { supabaseConfig, supabaseRequest, sendJson, notConfigured, upstreamError,
  rateLimited, parseBody, cleanText, cleanInstaId, isUuid,
  ownerKeyFrom, hashOwnerKey, keyMatches } = require('../../_lib');

module.exports = async function handler(req, res) {
  const db = supabaseConfig();
  if (!db) return notConfigured(res);
  const id = req.query && req.query.id;
  if (!isUuid(id)) return sendJson(res, 400, { ok: false, error: 'invalid_id' });
  try {
    if (req.method === 'GET') {
      let { response, data } = await supabaseRequest(db,
        'sticker_comments?sticker_id=eq.' + id +
        '&select=id,author_name,author_instagram_id,body,created_at,is_hidden,hidden_by_admin' +
        '&order=created_at.asc&limit=200', { method: 'GET' });
      if (!response.ok) { // 마이그레이션 전 DB 폴백
        ({ response, data } = await supabaseRequest(db,
          'sticker_comments?sticker_id=eq.' + id +
          '&select=id,author_name,author_instagram_id,body,created_at' +
          '&order=created_at.asc&limit=200', { method: 'GET' }));
      }
      if (!response.ok || !Array.isArray(data)) {
        return upstreamError(res, 'GET comments', response.status);
      }
      // 관리자 가림 댓글은 안내 문구로 남기고, 신고 자동 숨김은 목록에서 뺀다.
      data = data.filter((c) => !c.is_hidden || c.hidden_by_admin)
        .map((c) => c.hidden_by_admin
          ? { id: c.id, author_name: c.author_name, author_instagram_id: null,
              body: '관리자에 의해 가려진 글입니다', created_at: c.created_at,
              is_hidden: true, hidden_by_admin: true }
          : c);
      return sendJson(res, 200, { ok: true, configured: true, comments: data },
        'public, s-maxage=10, stale-while-revalidate=60');
    }
    if (req.method === 'POST') {
      if (rateLimited(req, 'naesakku-comments-post', 30, 10 * 60 * 1000)) {
        return sendJson(res, 429, { ok: false, error: 'rate_limited',
          message: '시도가 너무 많아요. 잠시 후 다시 해주세요.' });
      }
      const body = parseBody(req);
      if (body === null) return sendJson(res, 400, { ok: false, error: 'invalid_json' });
      const author = cleanText(body.author_name, 40) || '익명';
      const text = cleanText(body.body, 300);
      if (!text) return sendJson(res, 400, { ok: false, error: 'body_required',
        message: '댓글 내용을 입력하세요.' });
      // 공개 스티커에만 댓글을 단다.
      const found = await supabaseRequest(db,
        'stickers?id=eq.' + id + '&is_public=eq.true&select=id&limit=1', { method: 'GET' });
      if (!found.response.ok || !Array.isArray(found.data)) {
        return upstreamError(res, 'GET sticker for comment', found.response.status);
      }
      if (!found.data[0]) return sendJson(res, 404, { ok: false, error: 'not_found_or_private' });
      const insta = body.author_instagram_id
        ? cleanInstaId(body.author_instagram_id) : null;
      const ownerKey = ownerKeyFrom(req, body);
      const row = { sticker_id: id, author_name: author,
        author_instagram_id: insta, body: text };
      if (ownerKey) row.owner_key_hash = hashOwnerKey(ownerKey);
      let { response, data } = await supabaseRequest(db, 'sticker_comments', {
        method: 'POST', headers: { Prefer: 'return=representation' },
        body: JSON.stringify(row),
      });
      if (!response.ok && row.owner_key_hash) { // 마이그레이션 전 DB 폴백
        delete row.owner_key_hash;
        ({ response, data } = await supabaseRequest(db, 'sticker_comments', {
          method: 'POST', headers: { Prefer: 'return=representation' },
          body: JSON.stringify(row),
        }));
      }
      if (!response.ok || !Array.isArray(data) || !data[0]) {
        return upstreamError(res, 'POST comment', response.status);
      }
      return sendJson(res, 201, { ok: true, configured: true, comment: data[0] });
    }
    if (req.method === 'DELETE') {
      // 내 댓글 삭제: 등록 때 쓴 owner_key 해시가 맞아야 한다.
      const body = parseBody(req);
      const commentId = body && body.comment_id;
      if (!isUuid(commentId)) {
        return sendJson(res, 400, { ok: false, error: 'invalid_comment_id' });
      }
      const ownerKey = ownerKeyFrom(req, body);
      const found = await supabaseRequest(db,
        'sticker_comments?id=eq.' + commentId + '&sticker_id=eq.' + id +
        '&select=id,owner_key_hash&limit=1', { method: 'GET' });
      if (!found.response.ok || !Array.isArray(found.data)) {
        return upstreamError(res, 'GET comment for delete', found.response.status);
      }
      if (!found.data[0]) {
        return sendJson(res, 404, { ok: false, error: 'not_found',
          message: '댓글을 찾을 수 없어요.' });
      }
      if (!keyMatches(ownerKey, found.data[0].owner_key_hash)) {
        return sendJson(res, 403, { ok: false, error: 'owner_key_mismatch',
          message: '댓글을 쓴 브라우저에서만 삭제할 수 있어요.' });
      }
      const del = await supabaseRequest(db,
        'sticker_comments?id=eq.' + commentId, { method: 'DELETE' });
      if (!del.response.ok) {
        return upstreamError(res, 'DELETE comment', del.response.status);
      }
      return sendJson(res, 200, { ok: true, configured: true, deleted: true });
    }
    return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  } catch (e) {
    console.error('comments handler error:', e && e.message);
    return upstreamError(res, 'comments handler', 0);
  }
};
