// POST /api/gallery/:id/like — 좋아요 토글 {visitor_key}
// 같은 방문자(브라우저 키)는 한 번만. RPC toggle_gallery_like가 원자 처리.
'use strict';
const { supabaseConfig, supabaseRequest, sendJson, notConfigured, upstreamError,
  rateLimited, parseBody, isUuid } = require('../../_lib');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  const db = supabaseConfig();
  if (!db) return notConfigured(res);
  const id = req.query && req.query.id;
  if (!isUuid(id)) return sendJson(res, 400, { ok: false, error: 'invalid_id' });
  if (rateLimited(req, 'naesakku-like', 120, 10 * 60 * 1000)) {
    return sendJson(res, 429, { ok: false, error: 'rate_limited' });
  }
  const body = parseBody(req);
  const visitorKey = body && typeof body.visitor_key === 'string'
    ? body.visitor_key.trim() : '';
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(visitorKey)) {
    return sendJson(res, 400, { ok: false, error: 'invalid_visitor_key' });
  }
  try {
    const { response, data } = await supabaseRequest(db, 'rpc/toggle_gallery_like', {
      method: 'POST',
      body: JSON.stringify({ p_post_id: id, p_visitor_key: visitorKey }),
    });
    if (!response.ok) return upstreamError(res, 'rpc toggle_gallery_like', response.status);
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return sendJson(res, 404, { ok: false, error: 'not_found' });
    return sendJson(res, 200, { ok: true, configured: true, id,
      liked: !!row.liked, like_count: row.like_count });
  } catch (e) {
    console.error('like handler error:', e && e.message);
    return upstreamError(res, 'like handler', 0);
  }
};
