// GET /api/stickers/rank — 스티커 인기순위(사용횟수) + 등록자 인기순위
// 등록자 순위는 공개 스티커 use_count 합산 + 공개 스티커 개수.
// 응답 속도: 집계용 조회에서는 image_url(data URL)을 빼고, 상위 10종의
// 이미지만 따로 가져온다. 댓글 수 집계는 병렬로 조회한다.
'use strict';
const { supabaseConfig, supabaseRequest, sendJson, notConfigured, upstreamError,
  publicSticker } = require('../_lib');

const LIGHT_SELECT =
  'id,name,is_public,use_count,is_initial,source,typo_text,created_at,' +
  'registrant_id,registrants(name,intro,instagram_id)';

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  const db = supabaseConfig();
  if (!db) return notConfigured(res);
  try {
    const [main, cm] = await Promise.all([
      (async () => {
        let r = await supabaseRequest(db,
          'stickers?is_public=eq.true&is_hidden=eq.false&select=' +
          encodeURIComponent(LIGHT_SELECT) +
          '&order=use_count.desc,created_at.asc&limit=500', { method: 'GET' });
        if (!r.response.ok) { // 마이그레이션 전 DB 폴백
          r = await supabaseRequest(db,
            'stickers?is_public=eq.true&select=' + encodeURIComponent(LIGHT_SELECT) +
            '&order=use_count.desc,created_at.asc&limit=500', { method: 'GET' });
        }
        return r;
      })(),
      supabaseRequest(db, 'sticker_comments?select=sticker_id&limit=5000', { method: 'GET' }),
    ]);
    const { response, data } = main;
    if (!response.ok || !Array.isArray(data)) return upstreamError(res, 'GET rank', response.status);
    const stickers = data.map(publicSticker);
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
    const top = stickers.slice(0, 10);
    if (top.length) { // 상위 10종 이미지만 조회
      const ids = top.map((s) => s.id).join(',');
      let img = await supabaseRequest(db,
        'stickers?id=in.(' + ids + ')&select=id,image_url,thumbnail_url', { method: 'GET' });
      if (!img.response.ok) { // 썸네일 컬럼 마이그레이션 전 폴백
        img = await supabaseRequest(db,
          'stickers?id=in.(' + ids + ')&select=id,image_url', { method: 'GET' });
      }
      if (img.response.ok && Array.isArray(img.data)) {
        const byId = new Map(img.data.map((r) => [r.id, r]));
        top.forEach((s) => { const r = byId.get(s.id) || {};
          s.thumbnail_url = r.thumbnail_url || null;
          s.image_url = r.thumbnail_url || r.image_url || null; });
      }
    }
    return sendJson(res, 200, { ok: true, configured: true,
      sticker_rank: top, owner_rank: ownerRank },
      'public, s-maxage=15, stale-while-revalidate=120');
  } catch (e) {
    console.error('rank handler error:', e && e.message);
    return upstreamError(res, 'rank handler', 0);
  }
};
