// POST /api/gallery/:id/report — 갤러리 사진 신고 (3건 모이면 모두에게 숨김)
'use strict';
const { supabaseConfig, sendJson, notConfigured, rateLimited, parseBody,
  isUuid, handleReport } = require('../../_lib');

module.exports = async function handler(req, res) {
  const db = supabaseConfig();
  if (!db) return notConfigured(res);
  const id = req.query && req.query.id;
  if (!isUuid(id)) return sendJson(res, 400, { ok: false, error: 'invalid_id' });
  if (req.method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  }
  if (rateLimited(req, 'naesakku-report', 30, 10 * 60 * 1000)) {
    return sendJson(res, 429, { ok: false, error: 'rate_limited',
      message: '시도가 너무 많아요. 잠시 후 다시 해주세요.' });
  }
  const body = parseBody(req);
  return handleReport(db, res, 'gallery', id, 'gallery_posts',
    body && body.visitor_key);
};
