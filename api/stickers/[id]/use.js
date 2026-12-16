// POST /api/stickers/:id/use — 사용횟수 1 증가 (갤러리 등록·JPG 다운로드 시)
// 공개 스티커만 집계한다. RPC increment_sticker_use가 원자적으로 올린다.
'use strict';
const { supabaseConfig, supabaseRequest, sendJson, notConfigured, upstreamError,
  rateLimited, isUuid } = require('../../_lib');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  const db = supabaseConfig();
  if (!db) return notConfigured(res);
  const id = req.query && req.query.id;
  if (!isUuid(id)) return sendJson(res, 400, { ok: false, error: 'invalid_id' });
  if (rateLimited(req, 'naesakku-sticker-use', 120, 10 * 60 * 1000)) {
    return sendJson(res, 429, { ok: false, error: 'rate_limited' });
  }
  try {
    const { response, data } = await supabaseRequest(db, 'rpc/increment_sticker_use', {
      method: 'POST', body: JSON.stringify({ p_sticker_id: id }),
    });
    if (!response.ok) return upstreamError(res, 'rpc increment_sticker_use', response.status);
    const useCount = typeof data === 'number' ? data : null;
    if (useCount === null) return sendJson(res, 404, { ok: false, error: 'not_found_or_private' });
    return sendJson(res, 200, { ok: true, configured: true, id, use_count: useCount });
  } catch (e) {
    console.error('sticker use handler error:', e && e.message);
    return upstreamError(res, 'sticker use handler', 0);
  }
};
