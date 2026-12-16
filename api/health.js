// GET /api/health — 서버/DB 설정 상태 확인
'use strict';
const { supabaseConfig, supabaseRequest, sendJson } = require('./_lib');

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  const db = supabaseConfig();
  if (!db) return sendJson(res, 200, { ok: true, configured: false, db: 'not_configured' });
  try {
    const { response } = await supabaseRequest(db, 'stickers?select=id&limit=1', { method: 'GET' });
    return sendJson(res, 200, { ok: response.ok, configured: true,
      db: response.ok ? 'configured' : 'error' });
  } catch (_) {
    return sendJson(res, 200, { ok: false, configured: true, db: 'error' });
  }
};
