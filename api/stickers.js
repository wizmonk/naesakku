// /api/stickers
// GET  : 공개 스티커 목록 (초기 70종 포함, 등록자 정보 함께). ?limit=
//        ?mine=1 + x-owner-name/x-owner-key 헤더면 내 스티커(비공개 포함)
// POST : 스티커 등록. {name, owner, intro?, instagram_id?, image_url(data URL), is_public,
//        source:'upload'|'typo', typo_text?, owner_key}
//        등록자 이름이 처음이면 owner_key를 해시로 저장하고, 이후 같은 이름은
//        같은 키가 있어야 등록·수정할 수 있다.
'use strict';
const { supabaseConfig, supabaseRequest, sendJson, notConfigured, upstreamError,
  rateLimited, parseBody, ownerKeyFrom, cleanText, cleanInstaId, validImage,
  getRegistrantByName, keyMatches, ensureRegistrant, publicSticker,
  STICKER_SELECT, STICKER_SELECT_THUMB } = require('./_lib');

const MAX_IMAGE_LENGTH = 900000;

async function handleGet(req, res, db) {
  const query = req.query || {};
  if (query.mine) {
    let rawName = String((req.headers && req.headers['x-owner-name']) || '');
    try { rawName = decodeURIComponent(rawName); } catch (_) { /* 그대로 사용 */ }
    const name = cleanText(rawName, 40);
    const ownerKey = ownerKeyFrom(req, null);
    if (!name || !ownerKey) return sendJson(res, 400, { ok: false, error: 'owner_required' });
    const found = await getRegistrantByName(db, name);
    if (found.error) return upstreamError(res, 'GET registrants', found.error);
    if (!found.registrant || !keyMatches(ownerKey, found.registrant.owner_key_hash)) {
      return sendJson(res, 403, { ok: false, error: 'owner_key_mismatch' });
    }
    let { response, data } = await supabaseRequest(db,
      'stickers?registrant_id=eq.' + found.registrant.id +
      '&select=' + encodeURIComponent(STICKER_SELECT_THUMB) +
      '&order=created_at.desc&limit=200', { method: 'GET' });
    if (!response.ok) { // 썸네일 컬럼 마이그레이션 전 폴백
      ({ response, data } = await supabaseRequest(db,
        'stickers?registrant_id=eq.' + found.registrant.id +
        '&select=' + encodeURIComponent(STICKER_SELECT) +
        '&order=created_at.desc&limit=200', { method: 'GET' }));
    }
    if (!response.ok || !Array.isArray(data)) return upstreamError(res, 'GET my stickers', response.status);
    data.forEach((s) => { if (s.thumbnail_url) s.image_url = null; });
    return sendJson(res, 200, { ok: true, configured: true, stickers: data.map(publicSticker) });
  }
  const limitRaw = Number.parseInt(query.limit, 10);
  const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(limitRaw, 300) : 200;
  let { response, data } = await supabaseRequest(db,
    'stickers?is_public=eq.true&is_hidden=eq.false&select=' +
    encodeURIComponent(STICKER_SELECT_THUMB) +
    '&order=is_initial.desc,created_at.asc&limit=' + limit, { method: 'GET' });
  if (!response.ok) { // 마이그레이션 전 DB 폴백 (썸네일·숨김 컬럼 없음)
    ({ response, data } = await supabaseRequest(db,
      'stickers?is_public=eq.true&select=' + encodeURIComponent(STICKER_SELECT) +
      '&order=is_initial.desc,created_at.asc&limit=' + limit, { method: 'GET' }));
  }
  if (!response.ok || !Array.isArray(data)) return upstreamError(res, 'GET stickers', response.status);
  // 썸네일이 있으면 목록에서 원본(data URL)을 빼 응답을 가볍게 한다.
  // 원본은 붙일 때 GET /api/stickers/:id 로 가져온다.
  data.forEach((s) => { if (s.thumbnail_url) s.image_url = null; });
  return sendJson(res, 200, { ok: true, configured: true, stickers: data.map(publicSticker) },
    'public, s-maxage=15, stale-while-revalidate=120');
}

async function handlePost(req, res, db) {
  if (rateLimited(req, 'naesakku-stickers-post', 30, 10 * 60 * 1000)) {
    return sendJson(res, 429, { ok: false, error: 'rate_limited',
      message: '시도가 너무 많아요. 잠시 후 다시 해주세요.' });
  }
  const body = parseBody(req);
  if (body === null) return sendJson(res, 400, { ok: false, error: 'invalid_json' });
  const name = cleanText(body.name, 60);
  const owner = cleanText(body.owner, 40);
  const intro = body.intro == null || body.intro === '' ? null : cleanText(body.intro, 80);
  const source = body.source === 'typo' ? 'typo' : 'upload';
  const typoText = source === 'typo' ? cleanText(body.typo_text || name, 60) : null;
  if (!name || !owner) return sendJson(res, 400, { ok: false, error: 'name_owner_required',
    message: '스티커 이름과 등록자 이름을 입력하세요.' });
  if (!validImage(body.image_url, MAX_IMAGE_LENGTH) ||
      !String(body.image_url).startsWith('data:image/')) {
    return sendJson(res, 400, { ok: false, error: 'invalid_image',
      message: '스티커 이미지가 없거나 너무 커요.' });
  }
  const ownerKey = ownerKeyFrom(req, body);
  if (!ownerKey) return sendJson(res, 400, { ok: false, error: 'owner_key_required' });

  const instagramId = body.instagram_id == null || body.instagram_id === ''
    ? null : cleanInstaId(body.instagram_id);
  if (body.instagram_id && !instagramId) {
    return sendJson(res, 400, { ok: false, error: 'invalid_instagram_id',
      message: '인스타 아이디를 확인해 주세요.' });
  }
  const ensured = await ensureRegistrant(db, owner, intro, ownerKey, instagramId);
  if (ensured.error) return upstreamError(res, 'ensure registrant', ensured.error);
  if (ensured.forbidden) return sendJson(res, 403, { ok: false, error: 'owner_key_mismatch',
    message: '이미 쓰이는 등록자 이름이에요. 등록했던 브라우저에서 하거나 다른 이름을 써 주세요.' });
  if (ensured.needKey) return sendJson(res, 400, { ok: false, error: 'owner_key_required' });

  const rowIn = { name, image_url: body.image_url, registrant_id: ensured.registrant.id,
    is_public: body.is_public !== false, source, typo_text: typoText };
  if (validImage(body.thumbnail_url, 400000) &&
      String(body.thumbnail_url).startsWith('data:image/')) {
    rowIn.thumbnail_url = body.thumbnail_url;
  }
  let { response, data } = await supabaseRequest(db, 'stickers', {
    method: 'POST', headers: { Prefer: 'return=representation' },
    body: JSON.stringify(rowIn),
  });
  if (!response.ok && rowIn.thumbnail_url) { // 썸네일 컬럼 마이그레이션 전 폴백
    delete rowIn.thumbnail_url;
    ({ response, data } = await supabaseRequest(db, 'stickers', {
      method: 'POST', headers: { Prefer: 'return=representation' },
      body: JSON.stringify(rowIn),
    }));
  }
  if (!response.ok || !Array.isArray(data) || !data[0]) {
    return upstreamError(res, 'POST stickers', response.status);
  }
  const row = data[0];
  row.registrants = { name: owner, instagram_id: ensured.registrant.instagram_id || instagramId, intro: ensured.registrant.intro || intro || '' };
  return sendJson(res, 201, { ok: true, configured: true, sticker: publicSticker(row) });
}

module.exports = async function handler(req, res) {
  const db = supabaseConfig();
  if (!db) return notConfigured(res);
  try {
    if (req.method === 'GET') return await handleGet(req, res, db);
    if (req.method === 'POST') return await handlePost(req, res, db);
    return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  } catch (e) {
    console.error('stickers handler error:', e && e.message);
    return upstreamError(res, 'stickers handler', 0);
  }
};
