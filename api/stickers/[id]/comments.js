// /api/stickers/:id/comments — 아이콘별 댓글
// GET: 목록 (오래된 순), POST: {author_name, body}
'use strict';
const { supabaseConfig, supabaseRequest, sendJson, notConfigured, upstreamError,
  rateLimited, parseBody, cleanText, isUuid } = require('../../_lib');

module.exports = async function handler(req, res) {
  const db = supabaseConfig();
  if (!db) return notConfigured(res);
  const id = req.query && req.query.id;
  if (!isUuid(id)) return sendJson(res, 400, { ok: false, error: 'invalid_id' });
  try {
    if (req.method === 'GET') {
      const { response, data } = await supabaseRequest(db,
        'sticker_comments?sticker_id=eq.' + id +
        '&select=id,author_name,body,created_at&order=created_at.asc&limit=200',
        { method: 'GET' });
      if (!response.ok || !Array.isArray(data)) {
        return upstreamError(res, 'GET comments', response.status);
      }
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
      const { response, data } = await supabaseRequest(db, 'sticker_comments', {
        method: 'POST', headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ sticker_id: id, author_name: author, body: text }),
      });
      if (!response.ok || !Array.isArray(data) || !data[0]) {
        return upstreamError(res, 'POST comment', response.status);
      }
      return sendJson(res, 201, { ok: true, configured: true, comment: data[0] });
    }
    return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  } catch (e) {
    console.error('comments handler error:', e && e.message);
    return upstreamError(res, 'comments handler', 0);
  }
};
