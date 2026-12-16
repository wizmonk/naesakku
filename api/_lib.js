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
    // 관리자 오류 점검용 로그 (실패해도 원래 응답에 영향 없음, 재귀 방지)
    if (!String(path).startsWith('naesakku_error_logs')) {
      logError(config, 'server', String(path).split('?')[0],
        (info.message || 'Supabase request failed'), response.status,
        info.code ? 'code=' + info.code : null);
    }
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
// 갤러리 삭제 비밀번호: scrypt + 무작위 소금으로 해시해 저장한다.
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return 'scrypt:' + salt + ':' + hash;
}
function verifyPassword(password, stored) {
  if (!password || !stored) return false;
  const parts = String(stored).split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const hash = crypto.scryptSync(String(password), parts[1], 32);
  const expected = Buffer.from(parts[2], 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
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
    thumbnail_url: row.thumbnail_url || null,
    owner: reg.name || '', owner_instagram_id: reg.instagram_id || null, intro: reg.intro || '',
    is_public: !!row.is_public, use_count: row.use_count || 0,
    is_initial: !!row.is_initial, source: row.source || 'upload',
    typo_text: row.typo_text || null, created_at: row.created_at,
  };
}
const STICKER_SELECT =
  'id,name,image_url,is_public,use_count,is_initial,source,typo_text,created_at,' +
  'registrant_id,registrants(name,intro,instagram_id)';
// 썸네일 컬럼이 있는 DB용. 목록에서는 썸네일이 있으면 원본을 빼고 보낸다.
const STICKER_SELECT_THUMB =
  'id,name,image_url,thumbnail_url,is_public,use_count,is_initial,source,typo_text,created_at,' +
  'registrant_id,registrants(name,intro,instagram_id)';

// 신고 접수: content_reports에 방문자당 1회 기록하고, 신고가 3건 모이면
// 대상(gallery_posts/stickers/sticker_comments)을 is_hidden으로 숨긴다.
// 마이그레이션 전(테이블 없음)이면 stored:false로 응답해 화면 숨김만 동작한다.
async function handleReport(db, res, targetType, targetId, table, visitorKey) {
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(String(visitorKey || ''))) {
    return sendJson(res, 400, { ok: false, error: 'invalid_visitor_key' });
  }
  const ins = await supabaseRequest(db, 'content_reports', {
    method: 'POST', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ target_type: targetType, target_id: targetId,
      visitor_key: visitorKey }),
  });
  if (!ins.response.ok && ins.response.status !== 409) {
    return sendJson(res, 200, { ok: true, configured: true, reported: true, stored: false });
  }
  const cnt = await supabaseRequest(db,
    'content_reports?select=id&target_type=eq.' + targetType +
    '&target_id=eq.' + targetId, { method: 'GET' });
  const count = cnt.response.ok && Array.isArray(cnt.data) ? cnt.data.length : 1;
  await supabaseRequest(db, table + '?id=eq.' + targetId, {
    method: 'PATCH',
    body: JSON.stringify({ report_count: count, is_hidden: count >= 3 }),
  });
  return sendJson(res, 200, { ok: true, configured: true, reported: true,
    stored: true, report_count: count, hidden: count >= 3 });
}

// 오류 로그 기록: 관리자 페이지 오류 점검 탭에서 본다.
// 테이블이 없으면(마이그레이션 전) 조용히 무시한다.
function logError(config, source, path, message, status, detail) {
  try {
    const headers = { apikey: config.key, 'Content-Type': 'application/json' };
    if (!/^sb_(secret|publishable)_/.test(config.key)) {
      headers.Authorization = 'Bearer ' + config.key;
    }
    fetch(config.url + '/rest/v1/naesakku_error_logs', {
      method: 'POST', headers, signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ source: source === 'client' ? 'client' : 'server',
        path: path ? String(path).slice(0, 300) : null,
        message: String(message || 'error').slice(0, 1000),
        status: Number.isFinite(status) ? status : null,
        detail: detail ? String(detail).slice(0, 2000) : null }),
    }).catch(() => {});
  } catch (_) { /* 무시 */ }
}

module.exports = {
  env, supabaseConfig, sendJson, supabaseRequest, supabaseErrorInfo,
  upstreamError, notConfigured, rateLimited, parseBody,
  hashOwnerKey, ownerKeyFrom, keyMatches, hashPassword, verifyPassword, cleanText, cleanInstaId, isUuid, validImage,
  getRegistrantByName, ensureRegistrant, publicSticker, STICKER_SELECT,
  STICKER_SELECT_THUMB, handleReport, logError,
};
