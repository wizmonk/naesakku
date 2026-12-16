// 내사꾸 공용 서버 라이브러리 (Vercel Serverless, CommonJS)
// 비밀값은 전부 Vercel 환경변수로만 받는다. 코드/저장소에 넣지 않는다.
// - SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY : 내사꾸 전용 Supabase 프로젝트
'use strict';
const crypto = require('crypto');

function env(name) { return (process.env[name] || '').trim(); }

function supabaseConfig() {
  const url = env('SUPABASE_URL').replace(/^["']|["']$/g, '')
    .replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
  const key = env('SUPABASE_SERVICE_ROLE_KEY').replace(/^["']|["']$/g, '');
  if (!url || !key) return null;
  try { new URL(url); } catch (_) { return null; }
  return { url, key };
}

function sendJson(res, status, payload, cacheControl) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cacheControl || 'no-store');
  return res.status(status).json(payload);
}

async function supabaseRequest(config, path, options) {
  const opts = Object.assign({ signal: AbortSignal.timeout(10000) }, options || {});
  // 새 Supabase API 키(sb_secret_…)는 JWT가 아니라 Bearer로 보내면 401이 난다.
  // apikey 헤더만 쓰고, 옛 service_role JWT(eyJ…)는 Bearer도 함께 보낸다. (My.M과 동일)
  const headers = { apikey: config.key, 'Content-Type': 'application/json' };
  if (!/^sb_(secret|publishable)_/.test(config.key)) {
    headers.Authorization = 'Bearer ' + config.key;
  }
  opts.headers = Object.assign(headers, (options && options.headers) || {});
  const response = await fetch(config.url + '/rest/v1/' + path, opts);
  const text = await response.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch (_) { data = null; } }
  if (!response.ok) {
    const info = supabaseErrorInfo(data);
    console.error('Supabase request failed:', opts.method || 'GET',
      String(path).split('?')[0], 'status', response.status,
      'code', info.code, 'message', info.message, 'hint', info.hint);
  }
  return { response, data };
}

function supabaseErrorInfo(data) {
  const clean = (v) => (v == null ? null : String(v).slice(0, 300));
  if (!data || typeof data !== 'object') return { code: null, message: null, hint: null };
  return { code: clean(data.code), message: clean(data.message), hint: clean(data.hint) };
}

function upstreamError(res, context, status) {
  console.error('Supabase request failed:', context, 'status', status);
  return sendJson(res, 502, { ok: false, configured: true, error: 'supabase_error',
    message: 'DB 요청에 실패했습니다. 잠시 후 다시 시도해 주세요.' });
}

function notConfigured(res) {
  return sendJson(res, 503, { ok: false, configured: false, error: 'not_configured',
    message: '서버가 아직 설정되지 않았습니다. README의 환경변수 설정을 마친 뒤 다시 시도해 주세요.' });
}

const buckets = new Map();
function rateLimited(req, bucket, limit, windowMs) {
  const ip = String((req.headers && (req.headers['x-forwarded-for'] || '')) || 'unknown')
    .split(',')[0].trim();
  const key = bucket + ':' + ip;
  const now = Date.now();
  const hits = (buckets.get(key) || []).filter((t) => now - t < windowMs);
  hits.push(now);
  buckets.set(key, hits);
  if (buckets.size > 5000) buckets.clear();
  return hits.length > limit;
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try { const p = JSON.parse(req.body); return p && typeof p === 'object' ? p : {}; }
    catch (_) { return null; }
  }
  return {};
}

/* 등록자 본인 확인: 로그인 없이 이름 + 브라우저에 보관한 owner_key로 확인한다.
   DB에는 키 원문이 아니라 sha256 해시만 저장한다. */
function hashOwnerKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}
function ownerKeyFrom(req, body) {
  const h = req.headers && req.headers['x-owner-key'];
  const v = h || (body && body.owner_key) || '';
  const s = String(v).trim();
  return /^[A-Za-z0-9_-]{16,128}$/.test(s) ? s : null;
}
function keyMatches(ownerKey, storedHash) {
  if (!ownerKey || !storedHash) return false;
  const a = Buffer.from(hashOwnerKey(ownerKey));
  const b = Buffer.from(String(storedHash));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function cleanInstaId(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().replace(/^@/, '');
  return /^[A-Za-z0-9._]{1,30}$/.test(s) ? s : null;
}
function cleanText(v, max) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  return s && s.length <= max ? s : null;
}
function isUuid(v) {
  return typeof v === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}
// 스티커/갤러리 이미지: data URL 또는 같은 사이트 자산 경로만 허용한다.
function validImage(v, maxLen) {
  if (typeof v !== 'string' || !v || v.length > maxLen) return false;
  if (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(v)) return true;
  return /^assets\/[A-Za-z0-9._/-]+$/.test(v) && !v.includes('..');
}

async function getRegistrantByName(db, name) {
  const { response, data } = await supabaseRequest(db,
    'registrants?name=eq.' + encodeURIComponent(name) +
    '&select=id,name,intro,owner_key_hash&limit=1', { method: 'GET' });
  if (!response.ok || !Array.isArray(data)) return { error: response.status };
  return { registrant: data[0] || null };
}

// 등록자 확보: 없으면 만들고, 있으면 owner_key가 맞아야 한다.
// 초기 등록자(gyeji)는 owner_key_hash가 없어 API로 가로챌 수 없다.
async function ensureRegistrant(db, name, intro, ownerKey, instagramId) {
  const found = await getRegistrantByName(db, name);
  if (found.error) return found;
  if (found.registrant) {
    if (!keyMatches(ownerKey, found.registrant.owner_key_hash)) {
      return { forbidden: true };
    }
    if (instagramId && instagramId !== found.registrant.instagram_id) {
      await supabaseRequest(db, 'registrants?id=eq.' + found.registrant.id, {
        method: 'PATCH', body: JSON.stringify({ instagram_id: instagramId }),
      });
      found.registrant.instagram_id = instagramId;
    }
    return { registrant: found.registrant };
  }
  if (!ownerKey) return { needKey: true };
  const { response, data } = await supabaseRequest(db, 'registrants', {
    method: 'POST', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ name, intro: intro || null, instagram_id: instagramId || null, owner_key_hash: hashOwnerKey(ownerKey) }),
  });
  if (response.status === 409) { // 동시 등록 경합 -> 다시 조회해 키 확인
    const again = await getRegistrantByName(db, name);
    if (again.error) return again;
    if (again.registrant && keyMatches(ownerKey, again.registrant.owner_key_hash)) {
      return { registrant: again.registrant };
    }
    return { forbidden: true };
  }
  if (!response.ok || !Array.isArray(data) || !data[0]) return { error: response.status };
  return { registrant: data[0] };
}

function publicSticker(row) {
  const reg = row.registrants || {};
  return {
    id: row.id, name: row.name, image_url: row.image_url,
    owner: reg.name || '', owner_instagram_id: reg.instagram_id || null, intro: reg.intro || '',
    is_public: !!row.is_public, use_count: row.use_count || 0,
    is_initial: !!row.is_initial, source: row.source || 'upload',
    typo_text: row.typo_text || null, created_at: row.created_at,
  };
}
const STICKER_SELECT =
  'id,name,image_url,is_public,use_count,is_initial,source,typo_text,created_at,' +
  'registrant_id,registrants(name,intro,instagram_id)';

module.exports = {
  env, supabaseConfig, sendJson, supabaseRequest, supabaseErrorInfo,
  upstreamError, notConfigured, rateLimited, parseBody,
  hashOwnerKey, ownerKeyFrom, keyMatches, cleanText, cleanInstaId, isUuid, validImage,
  getRegistrantByName, ensureRegistrant, publicSticker, STICKER_SELECT,
};
