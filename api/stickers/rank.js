// GET /api/stickers/rank — 스티커 인기순위(사용횟수) + 등록자 인기순위
// 등록자 순위는 공개 스티커 use_count 합산 + 공개 스티커 개수.
'use strict';
const { supabaseConfig, supabaseRequest, sendJson, notConfigured, upstreamError,
  publicSticker, STICKER_SELECT } = require('../_lib');

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  const db = supabaseConfig();
  if (!db) return notConfigured(res);
  try {
    let { response, data } = await supabaseRequest(db,
      'stickers?is_public=eq.true&is_hidden=eq.false&select=' +
      encodeURIComponent(STICKER_SELECT) +
      '&order=use_count.desc,created_at.asc&limit=500', { method: 'GET' });
    if (!response.ok) { // 마이그레이션 전 DB 폴백
      ({ response, data } = await supabaseRequest(db,
        'stickers?is_public=eq.true&select=' + encodeURIComponent(STICKER_SELECT) +
        '&order=use_count.desc,created_at.asc&limit=500', { method: 'GET' }));
    }
    if (!response.ok || !Array.isArray(data)) return upstreamError(res, 'GET rank', response.status);
    const stickers = data.map(publicSticker);
    // 댓글 수 집계 (스티커별)
    const cm = await supabaseRequest(db,
      'sticker_comments?select=sticker_id&limit=5000', { method: 'GET' });
    if (cm.response.ok && Array.isArray(cm.data)) {
      const counts = new Map();
      cm.data.forEach((c) => counts.set(c.sticker_id, (counts.get(c.sticker_id) || 0) + 1));
      stickers.forEach((s) => { s.comment_count = counts.get(s.id) || 0; });
    }
    const owners = new Map();
    stickers.forEach((s) => {
      const o = owners.get(s.owner) ||
        { owner: s.owner, owner_instagram_id: s.owner_instagram_id || null, intro: s.intro || '', uses: 0, count: 0 };
      o.uses += s.use_count; o.count += 1;
      owners.set(s.owner, o);
    });
    const ownerRank = [...owners.values()]
      .sort((a, b) => b.uses - a.uses || b.count - a.count);
    return sendJson(res, 200, { ok: true, configured: true,
      sticker_rank: stickers.slice(0, 10), owner_rank: ownerRank },
      'public, s-maxage=15, stale-while-revalidate=120');
  } catch (e) {
    console.error('rank handler error:', e && e.message);
    return upstreamError(res, 'rank handler', 0);
  }
};
