// GET /api/stickers/:id — 원본 이미지 조회 (공개 스티커, 또는 본인 비공개)
// PATCH /api/stickers/:id — 공개·비공개 전환, 이름 수정 (등록자 본인만)
// DELETE /api/stickers/:id — 삭제 (등록자 본인만, 초기 스티커는 불가)
// 본인 확인: x-owner-key 헤더가 등록자 해시와 맞아야 한다.
'use strict';
const { supabaseConfig, supabaseRequest, sendJson, notConfigured, upstreamError,
  parseBody, ownerKeyFrom, cleanText, isUuid, keyMatches,
  publicSticker, STICKER_SELECT } = require('../_lib');

async function loadOwned(req, res, db, id) {
  const { response, data } = await supabaseRequest(db,
    'stickers?id=eq.' + id + '&select=' + encodeURIComponent(
      STICKER_SELECT.replace('registrants(name,intro,instagram_id)',
        'registrants(name,intro,instagram_id,owner_key_hash)')) +
    '&limit=1', { method: 'GET' });
  if (!response.ok || !Array.isArray(data)) {
    upstreamError(res, 'GET sticker', response.status); return null;
  }
  const row = data[0];
  if (!row) { sendJson(res, 404, { ok: false, error: 'not_found' }); return null; }
  const ownerKey = ownerKeyFrom(req, parseBody(req));
  if (!keyMatches(ownerKey, row.registrants && row.registrants.owner_key_hash)) {
    sendJson(res, 403, { ok: false, error: 'owner_key_mismatch',
      message: '등록한 브라우저에서만 바꿀 수 있어요.' });
    return null;
  }
  return row;
}

module.exports = async function handler(req, res) {
  const db = supabaseConfig();
  if (!db) return notConfigured(res);
  const id = req.query && req.query.id;
  if (!isUuid(id)) return sendJson(res, 400, { ok: false, error: 'invalid_id' });
  try {
    if (req.method === 'GET') {
      // 목록은 썸네일만 보내므로 붙일 때 원본을 여기서 가져간다.
      let r = await supabaseRequest(db,
        'stickers?id=eq.' + id +
        '&select=id,name,image_url,thumbnail_url,is_public,is_hidden,registrants(owner_key_hash)&limit=1',
        { method: 'GET' });
      if (!r.response.ok) { // 마이그레이션 전 폴백
        r = await supabaseRequest(db,
          'stickers?id=eq.' + id +
          '&select=id,name,image_url,is_public,registrants(owner_key_hash)&limit=1',
          { method: 'GET' });
      }
      if (!r.response.ok || !Array.isArray(r.data)) {
        return upstreamError(res, 'GET sticker original', r.response.status);
      }
      const row = r.data[0];
      if (!row) return sendJson(res, 404, { ok: false, error: 'not_found' });
      const isPublic = row.is_public && !row.is_hidden;
      if (!isPublic) {
        const ownerKey = ownerKeyFrom(req, null);
        if (!keyMatches(ownerKey, row.registrants && row.registrants.owner_key_hash)) {
          return sendJson(res, 403, { ok: false, error: 'owner_key_mismatch',
            message: '등록한 브라우저에서만 볼 수 있어요.' });
        }
      }
      return sendJson(res, 200, { ok: true, configured: true,
        sticker: { id: row.id, name: row.name, image_url: row.image_url,
          thumbnail_url: row.thumbnail_url || null } },
        isPublic ? 'public, s-maxage=3600, stale-while-revalidate=86400' : 'private, no-store');
    }
    if (req.method === 'PATCH') {
      const row = await loadOwned(req, res, db, id);
      if (!row) return;
      const body = parseBody(req);
      const patch = {};
      if (typeof body.is_public === 'boolean') patch.is_public = body.is_public;
      if (body.name !== undefined) {
        const name = cleanText(body.name, 60);
        if (!name) return sendJson(res, 400, { ok: false, error: 'invalid_name' });
        patch.name = name;
      }
      if (!Object.keys(patch).length) {
        return sendJson(res, 400, { ok: false, error: 'nothing_to_update' });
      }
      const { response, data } = await supabaseRequest(db, 'stickers?id=eq.' + id, {
        method: 'PATCH', headers: { Prefer: 'return=representation' },
        body: JSON.stringify(patch),
      });
      if (!response.ok || !Array.isArray(data) || !data[0]) {
        return upstreamError(res, 'PATCH sticker', response.status);
      }
      data[0].registrants = row.registrants;
      return sendJson(res, 200, { ok: true, configured: true, sticker: publicSticker(data[0]) });
    }
    if (req.method === 'DELETE') {
      const row = await loadOwned(req, res, db, id);
      if (!row) return;
      if (row.is_initial) {
        return sendJson(res, 403, { ok: false, error: 'initial_sticker',
          message: '초기 스티커는 삭제할 수 없어요.' });
      }
      const { response } = await supabaseRequest(db, 'stickers?id=eq.' + id,
        { method: 'DELETE' });
      if (!response.ok) return upstreamError(res, 'DELETE sticker', response.status);
      return sendJson(res, 200, { ok: true, configured: true, deleted: id });
    }
    return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  } catch (e) {
    console.error('sticker id handler error:', e && e.message);
    return upstreamError(res, 'sticker id handler', 0);
  }
};
