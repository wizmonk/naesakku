// /api/admin — 내사꾸 관리자 API (별도 페이지 admin.html 전용)
// 공개 화면에는 진입 링크가 없고, 모든 동작은 관리자 키 로그인 후
// 발급되는 서명 토큰(x-admin-token 헤더)으로 검증한다.
//
// 키 보관: Vercel 환경변수 ADMIN_TOKEN이 있으면 그 값을 쓰고,
// 없으면 DB naesakku_admin_keys의 scrypt 해시와 비교한다.
// 키가 아직 없으면 setup으로 최초 등록한다(배포 직후 바로 등록할 것).
//
// action: status, setup, login, stats, list, hide, update, delete,
//         clear-reports, bulk-stickers, health, error-logs, client-error,
//         thumbnail-backfill(옛 데이터 썸네일 소급 목록), set-thumbnail
'use strict';
const crypto = require('crypto');
const { env, supabaseConfig, supabaseRequest, sendJson, notConfigured,
  upstreamError, rateLimited, parseBody, cleanText, cleanInstaId, isUuid,
  validImage, hashPassword, verifyPassword, logError } = require('./_lib');

const TABLES = { stickers: 'stickers', gallery: 'gallery_posts', comments: 'sticker_comments' };
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

async function getAdminKeyRow(db) {
  const { response, data } = await supabaseRequest(db,
    'naesakku_admin_keys?select=id,key_hash&order=created_at.asc&limit=1',
    { method: 'GET' });
  if (!response.ok) return { missing: true };
  return { row: Array.isArray(data) ? data[0] || null : null };
}
function tokenSecret(envKey, row) { return envKey || (row && row.key_hash) || ''; }
function issueToken(secret) {
  const exp = Date.now() + TOKEN_TTL_MS;
  const sig = crypto.createHmac('sha256', secret).update(String(exp)).digest('hex');
  return exp + '.' + sig;
}
function verifyToken(token, secret) {
  if (!token || !secret) return false;
  const parts = String(token).split('.');
  if (parts.length !== 2) return false;
  const exp = Number(parts[0]);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const sig = crypto.createHmac('sha256', secret).update(parts[0]).digest('hex');
  const a = Buffer.from(sig), b = Buffer.from(parts[1]);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
async function requireAdmin(req, res, db) {
  const envKey = env('ADMIN_TOKEN');
  const { row } = envKey ? { row: null } : await getAdminKeyRow(db);
  const token = req.headers && req.headers['x-admin-token'];
  if (!verifyToken(token, tokenSecret(envKey, row))) {
    sendJson(res, 401, { ok: false, error: 'admin_login_required',
      message: '관리자 로그인이 필요해요.' });
    return false;
  }
  return true;
}

async function countRows(db, path) {
  const { response } = await supabaseRequest(db, path, {
    method: 'GET', headers: { Prefer: 'count=exact', Range: '0-0' },
  });
  if (!response.ok) return null;
  const range = response.headers.get('content-range') || '';
  const total = Number(range.split('/')[1]);
  return Number.isFinite(total) ? total : null;
}
async function fetchRows(db, path) {
  const { response, data } = await supabaseRequest(db, path, { method: 'GET' });
  return response.ok && Array.isArray(data) ? data : null;
}
function since(days) { return new Date(Date.now() - days * 864e5).toISOString(); }

async function handleStats(res, db) {
  const counts = {};
  const jobs = {
    stickers: 'stickers?select=id', stickers_public: 'stickers?select=id&is_public=eq.true',
    stickers_hidden: 'stickers?select=id&is_hidden=eq.true',
    stickers_initial: 'stickers?select=id&is_initial=eq.true',
    stickers_typo: 'stickers?select=id&source=eq.typo',
    gallery: 'gallery_posts?select=id',
    gallery_hidden: 'gallery_posts?select=id&is_hidden=eq.true',
    comments: 'sticker_comments?select=id',
    comments_hidden: 'sticker_comments?select=id&is_hidden=eq.true',
    registrants: 'registrants?select=id',
    reports: 'content_reports?select=id',
    sticker_uses: 'sticker_uses?select=id',
    errors_unresolved: 'naesakku_error_logs?select=id&is_resolved=eq.false',
  };
  await Promise.all(Object.entries(jobs).map(async ([k, p]) => { counts[k] = await countRows(db, p); }));
  const recent = {};
  for (const d of [7, 30]) {
    recent[d] = {};
    for (const [k, t] of [['stickers', 'stickers'], ['gallery', 'gallery_posts'], ['comments', 'sticker_comments']]) {
      recent[d][k] = await countRows(db, t + '?select=id&created_at=gte.' + since(d));
    }
  }
  const [likeRows, useRows, topStickers, topGallery, dailyStickers, dailyGallery, dailyComments] =
    await Promise.all([
      fetchRows(db, 'gallery_posts?select=like_count&limit=1000'),
      fetchRows(db, 'stickers?select=use_count,registrant_id,is_public,registrants(name)&limit=1000'),
      fetchRows(db, 'stickers?select=id,name,image_url,thumbnail_url,use_count,report_count,is_hidden,registrants(name)&order=use_count.desc&limit=10')
        .then((r) => r || fetchRows(db, 'stickers?select=id,name,image_url,use_count,report_count,is_hidden,registrants(name)&order=use_count.desc&limit=10')),
      fetchRows(db, 'gallery_posts?select=id,title,author_name,thumbnail_url,like_count,report_count,is_hidden&order=like_count.desc,created_at.desc&limit=10'),
      fetchRows(db, 'stickers?select=created_at&created_at=gte.' + since(14) + '&limit=1000'),
      fetchRows(db, 'gallery_posts?select=created_at&created_at=gte.' + since(14) + '&limit=1000'),
      fetchRows(db, 'sticker_comments?select=created_at&created_at=gte.' + since(14) + '&limit=1000'),
    ]);
  const owners = new Map();
  (useRows || []).forEach((s) => {
    if (!s.is_public) return;
    const name = (s.registrants && s.registrants.name) || '';
    owners.set(name, (owners.get(name) || 0) + (s.use_count || 0));
  });
  const dayKey = (iso) => String(iso).slice(0, 10);
  const daily = [];
  for (let i = 13; i >= 0; i--) {
    const d = dayKey(since(i));
    const n = (rows) => (rows || []).filter((r) => dayKey(r.created_at) === d).length;
    daily.push({ date: d, stickers: n(dailyStickers), gallery: n(dailyGallery), comments: n(dailyComments) });
  }
  return sendJson(res, 200, { ok: true, configured: true, counts, recent,
    likes_total: (likeRows || []).reduce((a, r) => a + (r.like_count || 0), 0),
    uses_total: (useRows || []).reduce((a, r) => a + (r.use_count || 0), 0),
    top_stickers: topStickers || [], top_gallery: topGallery || [],
    top_owners: [...owners.entries()].map(([name, uses]) => ({ name, uses }))
      .sort((a, b) => b.uses - a.uses).slice(0, 10),
    daily });
}

function listQuery(type, query) {
  const limitRaw = Number.parseInt(query.limit, 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 50;
  const offsetRaw = Number.parseInt(query.offset, 10);
  const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;
  const q = cleanText(query.q || '', 60);
  const filter = query.filter || 'all';
  const like = q ? '*' + q.replace(/[*(),]/g, '') + '*' : null;
  let path;
  if (type === 'stickers') {
    path = 'stickers?select=id,name,image_url,thumbnail_url,is_public,is_initial,source,use_count,' +
      'report_count,is_hidden,hidden_by_admin,hidden_reason,created_at,registrants(name,instagram_id)';
    if (filter === 'public') path += '&is_public=eq.true';
    if (filter === 'private') path += '&is_public=eq.false';
    if (filter === 'hidden') path += '&is_hidden=eq.true';
    if (filter === 'reported') path += '&report_count=gt.0';
    if (like) path += '&name=ilike.' + encodeURIComponent(like);
    path += '&order=' + (query.sort === 'uses' ? 'use_count.desc'
      : query.sort === 'reports' ? 'report_count.desc' : 'created_at.desc');
  } else if (type === 'gallery') {
    path = 'gallery_posts?select=id,title,author_name,author_instagram_id,thumbnail_url,' +
      'like_count,report_count,is_hidden,hidden_by_admin,hidden_reason,created_at';
    if (filter === 'hidden') path += '&is_hidden=eq.true';
    if (filter === 'reported') path += '&report_count=gt.0';
    if (like) path += '&or=(title.ilike.' + encodeURIComponent(like) +
      ',author_name.ilike.' + encodeURIComponent(like) + ')';
    path += '&order=' + (query.sort === 'likes' ? 'like_count.desc,created_at.desc'
      : query.sort === 'reports' ? 'report_count.desc' : 'created_at.desc');
  } else if (type === 'comments') {
    path = 'sticker_comments?select=id,author_name,author_instagram_id,body,report_count,' +
      'is_hidden,hidden_by_admin,hidden_reason,created_at,stickers(name)';
    if (filter === 'hidden') path += '&is_hidden=eq.true';
    if (filter === 'reported') path += '&report_count=gt.0';
    if (like) path += '&or=(body.ilike.' + encodeURIComponent(like) +
      ',author_name.ilike.' + encodeURIComponent(like) + ')';
    path += '&order=' + (query.sort === 'reports' ? 'report_count.desc' : 'created_at.desc');
  } else if (type === 'registrants') {
    path = 'registrants?select=id,name,intro,instagram_id,created_at';
    if (like) path += '&name=ilike.' + encodeURIComponent(like);
    path += '&order=created_at.desc';
  } else if (type === 'reports') {
    path = 'content_reports?select=id,target_type,target_id,created_at&order=created_at.desc';
  }
  return path + '&limit=' + limit + '&offset=' + offset;
}

async function handleList(req, res, db) {
  const type = (req.query && req.query.type) || '';
  if (!['stickers', 'gallery', 'comments', 'registrants', 'reports'].includes(type)) {
    return sendJson(res, 400, { ok: false, error: 'invalid_type' });
  }
  let rows = await fetchRows(db, listQuery(type, req.query || {}));
  if (!rows && type === 'stickers') { // 썸네일 컬럼 마이그레이션 전 폴백
    rows = await fetchRows(db,
      listQuery(type, req.query || {}).replace('image_url,thumbnail_url,', 'image_url,'));
  }
  if (!rows) return upstreamError(res, 'admin list ' + type, 0);
  if (type === 'registrants') {
    const stickers = await fetchRows(db,
      'stickers?select=registrant_id,use_count,is_public&limit=1000') || [];
    rows.forEach((r) => {
      const mine = stickers.filter((s) => s.registrant_id === r.id);
      r.sticker_count = mine.length;
      r.uses_total = mine.filter((s) => s.is_public)
        .reduce((a, s) => a + (s.use_count || 0), 0);
    });
  }
  if (type === 'reports') {
    // 신고 대상을 종류별로 모아 한 줄씩 보여준다.
    const grouped = new Map();
    rows.forEach((r) => {
      const k = r.target_type + ':' + r.target_id;
      const g = grouped.get(k) || { target_type: r.target_type, target_id: r.target_id,
        report_count: 0, last_at: r.created_at };
      g.report_count++; grouped.set(k, g);
    });
    return sendJson(res, 200, { ok: true, configured: true,
      items: [...grouped.values()].sort((a, b) => b.report_count - a.report_count) });
  }
  return sendJson(res, 200, { ok: true, configured: true, items: rows });
}

async function patchRow(res, db, table, id, patch) {
  const { response, data } = await supabaseRequest(db, table + '?id=eq.' + id, {
    method: 'PATCH', headers: { Prefer: 'return=representation' },
    body: JSON.stringify(patch),
  });
  if (!response.ok) {
    return sendJson(res, 502, { ok: false, error: 'supabase_error',
      message: 'DB 수정에 실패했어요. supabase/admin.sql 실행 여부를 확인해 주세요.' });
  }
  if (!Array.isArray(data) || !data[0]) {
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  }
  return sendJson(res, 200, { ok: true, configured: true, item: data[0] });
}

async function handleBulk(req, res, db) {
  const body = parseBody(req);
  if (body === null) return sendJson(res, 400, { ok: false, error: 'invalid_json' });
  const owner = cleanText(body.owner, 40);
  const intro = body.intro ? cleanText(body.intro, 80) : null;
  const insta = body.instagram_id ? cleanInstaId(body.instagram_id) : null;
  const items = Array.isArray(body.items) ? body.items.slice(0, 20) : [];
  if (!owner || !items.length) {
    return sendJson(res, 400, { ok: false, error: 'owner_items_required',
      message: '등록자 이름과 스티커 이미지가 필요해요.' });
  }
  // 등록자 확보: 없으면 만들고(owner_key 없음 = API로 가로챌 수 없음), 있으면 그대로 쓴다.
  let reg = await fetchRows(db, 'registrants?name=eq.' + encodeURIComponent(owner) +
    '&select=id,name&limit=1');
  if (!reg) return upstreamError(res, 'admin bulk registrant', 0);
  if (!reg[0]) {
    const ins = await supabaseRequest(db, 'registrants', {
      method: 'POST', headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ name: owner, intro, instagram_id: insta }),
    });
    if (!ins.response.ok || !Array.isArray(ins.data) || !ins.data[0]) {
      return upstreamError(res, 'admin bulk registrant insert', ins.response.status);
    }
    reg = ins.data;
  }
  const rows = [], failed = [];
  items.forEach((it, i) => {
    const name = cleanText(it && it.name, 60);
    if (!name || !validImage(it && it.image_url, 900000) ||
        !String(it.image_url).startsWith('data:image/')) {
      failed.push({ index: i, name: name || '', error: 'invalid_image_or_name' });
      return;
    }
    const row = { name, image_url: it.image_url, registrant_id: reg[0].id,
      is_public: body.is_public !== false, source: 'upload' };
    if (validImage(it.thumbnail_url, 400000) &&
        String(it.thumbnail_url).startsWith('data:image/')) {
      row.thumbnail_url = it.thumbnail_url;
    }
    rows.push(row);
  });
  let inserted = [];
  if (rows.length) {
    let { response, data } = await supabaseRequest(db, 'stickers', {
      method: 'POST', headers: { Prefer: 'return=representation' },
      body: JSON.stringify(rows),
    });
    if (!response.ok && rows.some((r) => r.thumbnail_url)) { // 마이그레이션 전 폴백
      rows.forEach((r) => delete r.thumbnail_url);
      ({ response, data } = await supabaseRequest(db, 'stickers', {
        method: 'POST', headers: { Prefer: 'return=representation' },
        body: JSON.stringify(rows),
      }));
    }
    if (!response.ok) return upstreamError(res, 'admin bulk insert', response.status);
    inserted = Array.isArray(data) ? data.map((r) => ({ id: r.id, name: r.name })) : [];
  }
  return sendJson(res, 201, { ok: true, configured: true,
    inserted: inserted.length, items: inserted, failed });
}

async function handleHealth(res, db) {
  const tables = ['stickers', 'gallery_posts', 'sticker_comments', 'registrants',
    'content_reports', 'naesakku_admin_keys', 'naesakku_error_logs'];
  const checks = await Promise.all(tables.map(async (t) => {
    const started = Date.now();
    const count = await countRows(db, t + '?select=id');
    return { table: t, ok: count !== null, rows: count, ms: Date.now() - started };
  }));
  return sendJson(res, 200, { ok: true, configured: true, checks,
    settings: { supabase_url: !!env('SUPABASE_URL'),
      supabase_service_role_key: !!env('SUPABASE_SERVICE_ROLE_KEY'),
      admin_token_env: !!env('ADMIN_TOKEN') },
    server_time: new Date().toISOString() });
}

module.exports = async function handler(req, res) {
  const db = supabaseConfig();
  if (!db) return notConfigured(res);
  const action = (req.query && req.query.action) || '';
  try {
    if (action === 'client-error' && req.method === 'POST') {
      if (rateLimited(req, 'naesakku-client-error', 30, 10 * 60 * 1000)) {
        return sendJson(res, 429, { ok: false, error: 'rate_limited' });
      }
      const body = parseBody(req) || {};
      logError(db, 'client', cleanText(body.path, 300) || '/',
        cleanText(body.message, 1000) || 'client error', null,
        cleanText(body.detail, 2000));
      return sendJson(res, 200, { ok: true, configured: true });
    }
    if (action === 'status' && req.method === 'GET') {
      const envKey = env('ADMIN_TOKEN');
      const { row, missing } = envKey ? { row: null } : await getAdminKeyRow(db);
      return sendJson(res, 200, { ok: true, configured: true,
        key_registered: !!envKey || !!row, env_key: !!envKey,
        sql_needed: !!missing && !envKey });
    }
    if ((action === 'setup' || action === 'login') && req.method === 'POST') {
      if (rateLimited(req, 'naesakku-admin-login', 20, 10 * 60 * 1000)) {
        return sendJson(res, 429, { ok: false, error: 'rate_limited',
          message: '시도가 너무 많아요. 잠시 후 다시 해주세요.' });
      }
      const body = parseBody(req) || {};
      const key = typeof body.key === 'string' ? body.key : '';
      const envKey = env('ADMIN_TOKEN');
      if (action === 'setup') {
        if (envKey) return sendJson(res, 400, { ok: false, error: 'env_key_in_use',
          message: '환경변수 ADMIN_TOKEN을 쓰는 중이라 등록이 필요 없어요.' });
        const { row, missing } = await getAdminKeyRow(db);
        if (missing) return sendJson(res, 502, { ok: false, error: 'sql_needed',
          message: 'supabase/admin.sql을 먼저 실행해 주세요.' });
        if (row) return sendJson(res, 409, { ok: false, error: 'already_registered',
          message: '이미 관리자 키가 등록돼 있어요.' });
        if (key.length < 8 || key.length > 128) {
          return sendJson(res, 400, { ok: false, error: 'weak_key',
            message: '관리자 키는 8자 이상으로 정해 주세요.' });
        }
        const ins = await supabaseRequest(db, 'naesakku_admin_keys', {
          method: 'POST', headers: { Prefer: 'return=representation' },
          body: JSON.stringify({ key_hash: hashPassword(key) }),
        });
        if (!ins.response.ok || !Array.isArray(ins.data) || !ins.data[0]) {
          return upstreamError(res, 'admin setup', ins.response.status);
        }
        return sendJson(res, 201, { ok: true, configured: true,
          token: issueToken(ins.data[0].key_hash) });
      }
      // login
      if (envKey) {
        const a = Buffer.from(key), b = Buffer.from(envKey);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          return sendJson(res, 403, { ok: false, error: 'wrong_key',
            message: '관리자 키가 맞지 않아요.' });
        }
        return sendJson(res, 200, { ok: true, configured: true, token: issueToken(envKey) });
      }
      const { row, missing } = await getAdminKeyRow(db);
      if (missing) return sendJson(res, 502, { ok: false, error: 'sql_needed',
        message: 'supabase/admin.sql을 먼저 실행해 주세요.' });
      if (!row) return sendJson(res, 409, { ok: false, error: 'not_registered',
        message: '아직 관리자 키가 없어요. 먼저 등록해 주세요.' });
      if (!verifyPassword(key, row.key_hash)) {
        return sendJson(res, 403, { ok: false, error: 'wrong_key',
          message: '관리자 키가 맞지 않아요.' });
      }
      return sendJson(res, 200, { ok: true, configured: true, token: issueToken(row.key_hash) });
    }

    if (!(await requireAdmin(req, res, db))) return;
    if (action === 'stats' && req.method === 'GET') return await handleStats(res, db);
    if (action === 'list' && req.method === 'GET') return await handleList(req, res, db);
    if (action === 'health' && req.method === 'GET') return await handleHealth(res, db);
    if (action === 'bulk-stickers' && req.method === 'POST') return await handleBulk(req, res, db);
    if (action === 'thumbnail-backfill' && req.method === 'GET') {
      // 썸네일이 없는 옛 스티커·갤러리 글의 원본을 조금씩 준다.
      // 관리자 화면이 브라우저에서 썸네일을 만들어 set-thumbnail로 돌려준다.
      const type = (req.query && req.query.type) || '';
      const table = { stickers: 'stickers', gallery: 'gallery_posts' }[type];
      if (!table) return sendJson(res, 400, { ok: false, error: 'invalid_type' });
      const rows = await fetchRows(db, table +
        '?select=id,image_url&thumbnail_url=is.null&image_url=like.data%3Aimage%25' +
        '&order=created_at.asc&limit=10');
      if (!rows) return sendJson(res, 502, { ok: false, error: 'sql_needed',
        message: 'supabase/thumbnails.sql을 먼저 실행해 주세요.' });
      const remaining = await countRows(db, table +
        '?select=id&thumbnail_url=is.null&image_url=like.data%3Aimage%25');
      return sendJson(res, 200, { ok: true, configured: true, items: rows, remaining });
    }
    if (action === 'set-thumbnail' && req.method === 'POST') {
      const body = parseBody(req) || {};
      const table = { stickers: 'stickers', gallery: 'gallery_posts' }[body.type];
      if (!table || !isUuid(body.id) ||
          !validImage(body.thumbnail_url, 400000) ||
          !String(body.thumbnail_url).startsWith('data:image/')) {
        return sendJson(res, 400, { ok: false, error: 'invalid_thumbnail' });
      }
      return await patchRow(res, db, table, body.id,
        { thumbnail_url: body.thumbnail_url });
    }
    if (action === 'error-logs' && req.method === 'GET') {
      const rows = await fetchRows(db,
        'naesakku_error_logs?select=id,source,path,message,status,detail,is_resolved,created_at' +
        '&order=created_at.desc&limit=100');
      if (!rows) return sendJson(res, 502, { ok: false, error: 'sql_needed',
        message: 'supabase/admin.sql을 먼저 실행해 주세요.' });
      return sendJson(res, 200, { ok: true, configured: true, items: rows });
    }
    if (action === 'error-logs' && req.method === 'POST') {
      const body = parseBody(req) || {};
      if (body.clear) {
        const del = await supabaseRequest(db, 'naesakku_error_logs?id=not.is.null',
          { method: 'DELETE' });
        if (!del.response.ok) return upstreamError(res, 'admin error clear', del.response.status);
        return sendJson(res, 200, { ok: true, configured: true, cleared: true });
      }
      if (!isUuid(body.id)) return sendJson(res, 400, { ok: false, error: 'invalid_id' });
      return await patchRow(res, db, 'naesakku_error_logs', body.id,
        { is_resolved: body.resolved !== false });
    }
    const body = parseBody(req) || {};
    const table = TABLES[body.type];
    if (action === 'hide' && req.method === 'POST') {
      if (!table || !isUuid(body.id)) return sendJson(res, 400, { ok: false, error: 'invalid_target' });
      const hidden = body.hidden !== false;
      return await patchRow(res, db, table, body.id, hidden
        ? { is_hidden: true, hidden_by_admin: true,
            hidden_reason: cleanText(body.reason, 200), hidden_at: new Date().toISOString() }
        : { is_hidden: false, hidden_by_admin: false, hidden_reason: null, hidden_at: null });
    }
    if (action === 'update' && req.method === 'POST') {
      if (!table || !isUuid(body.id)) return sendJson(res, 400, { ok: false, error: 'invalid_target' });
      const patch = {};
      if (body.type === 'stickers') {
        if (body.name != null) patch.name = cleanText(body.name, 60);
        if (body.is_public != null) patch.is_public = !!body.is_public;
      }
      if (body.type === 'gallery' && body.title != null) patch.title = cleanText(body.title, 80);
      if (!Object.keys(patch).length || Object.values(patch).some((v) => v === null)) {
        return sendJson(res, 400, { ok: false, error: 'nothing_to_update' });
      }
      return await patchRow(res, db, table, body.id, patch);
    }
    if (action === 'delete' && req.method === 'POST') {
      if (!table || !isUuid(body.id)) return sendJson(res, 400, { ok: false, error: 'invalid_target' });
      const del = await supabaseRequest(db, table + '?id=eq.' + body.id, { method: 'DELETE' });
      if (!del.response.ok) return upstreamError(res, 'admin delete', del.response.status);
      return sendJson(res, 200, { ok: true, configured: true, deleted: true });
    }
    if (action === 'clear-reports' && req.method === 'POST') {
      const targetType = { stickers: 'sticker', gallery: 'gallery', comments: 'comment' }[body.type];
      if (!table || !targetType || !isUuid(body.id)) {
        return sendJson(res, 400, { ok: false, error: 'invalid_target' });
      }
      await supabaseRequest(db, 'content_reports?target_type=eq.' + targetType +
        '&target_id=eq.' + body.id, { method: 'DELETE' });
      return await patchRow(res, db, table, body.id,
        { report_count: 0, is_hidden: false, hidden_by_admin: false,
          hidden_reason: null, hidden_at: null });
    }
    return sendJson(res, 400, { ok: false, error: 'invalid_action' });
  } catch (e) {
    console.error('admin handler error:', e && e.message);
    logError(db, 'server', '/api/admin?action=' + action, e && e.message, 500, null);
    return upstreamError(res, 'admin handler', 0);
  }
};
