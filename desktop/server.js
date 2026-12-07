#!/usr/bin/env node
/**
 * 聚水潭库存 · 桌面网页版 / PWA 服务端
 *
 * 职责：
 *   1. 静态托管 public/
 *   2. POST /gw         —— 同源反代 erp321（浏览器拿不到跨域 Cookie，必须过这一层）
 *   3. 服务端 Cookie 罐 —— 登录一次之后 cookie 存在服务器，/gw 自动注入，浏览器不用管
 *   4. www 会话自动续期 —— 复刻 api-core.js 的 ensureWwwSession 算法，定时保活
 *   5. /api/*           —— 会话状态、导入、立即续期、诊断日志
 *
 * 零依赖，Node 18+。
 */
'use strict';

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const util = require('node:util');

// ───────────────────────── 配置 ─────────────────────────
const PORT = Number(process.env.PORT || 7867);
const BIND = process.env.BIND || '127.0.0.1';
const ROOT = process.env.ROOT || path.join(__dirname, 'public');
const DATA = process.env.DATA || path.join(__dirname, 'data');
const UP_TIMEOUT = Number(process.env.UP_TIMEOUT || 25000);
const RL_MAX = Number(process.env.RL_MAX || 600);
const GATE_KEY = process.env.GATE_KEY || '';
const KEEP_MS = Number(process.env.KEEP_MS || 6 * 60 * 1000);      // www 保活间隔
const APIPROBE_MS = Number(process.env.APIPROBE_MS || 30 * 60 * 1000); // 登录态探测间隔
const JAR_FILE = path.join(DATA, 'session.json');

const UA_MOBILE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

const ALLOW = ['erp321.com', 'jd.com'];
const WWW_HOME = 'https://www.erp321.com/';
const WWW_LOGIN = 'https://www.erp321.com/login.aspx';
const WWW_PURCHASE = 'https://www.erp321.com/app/scm/purchasein/purchasein.aspx';
const LOGIN_PATH_HINT = /WebLogin|SendVerification|VerificationV2/i;

// 逐跳头，不转发
const DROP_REQ = new Set([
  'host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length', 'accept-encoding',
]);
const DROP_RES = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length',
  'set-cookie', 'strict-transport-security', 'content-security-policy',
  'content-security-policy-report-only', 'x-frame-options',
]);

// ───────────────────────── 小工具 ─────────────────────────
function log(...a) {
  console.log(new Date().toISOString(), util.format(...a));
}

function cookieVal(cookie, key) {
  const s = String(cookie || '');
  for (const p of s.split(';')) {
    const i = p.indexOf('=');
    if (i < 0) continue;
    if (p.slice(0, i).trim() === key) return p.slice(i + 1).trim();
  }
  return '';
}

function cookieRemove(cookie, key) {
  return String(cookie || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((p) => {
      const i = p.indexOf('=');
      return !(i > 0 && p.slice(0, i).trim() === key);
    })
    .join('; ');
}

function cookieMerge(base, setCookies) {
  let out = String(base || '');
  for (const sc of setCookies || []) {
    const first = String(sc).split(';')[0];
    const i = first.indexOf('=');
    if (i <= 0) continue;
    const k = first.slice(0, i).trim();
    const v = first.slice(i + 1).trim();
    if (!k) continue;
    const dead = /max-age\s*=\s*0\b/i.test(sc) || /expires\s*=\s*thu,?\s*01\s*jan\s*1970/i.test(sc);
    out = cookieRemove(out, k);
    if (dead) continue;
    if (v) out = out ? out + '; ' + k + '=' + v : k + '=' + v;
  }
  return out;
}

function cookieKeys(cookie) {
  return String(cookie || '')
    .split(';')
    .map((s) => s.split('=')[0].trim())
    .filter(Boolean);
}

function cookieIds(cookie) {
  return {
    uid: cookieVal(cookie, 'u_id'),
    coid: cookieVal(cookie, 'u_co_id'),
    cid: cookieVal(cookie, 'u_cid'),
  };
}

function cookieAccount(cookie) {
  const raw = cookieVal(cookie, 'u_name');
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch (e) {
    return raw;
  }
}

function hostAllowed(u) {
  let h;
  try {
    h = new URL(u).hostname.toLowerCase();
  } catch (e) {
    return false;
  }
  if (!/^https?:$/.test(new URL(u).protocol)) return false;
  return ALLOW.some((d) => h === d || h.endsWith('.' + d));
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  });
  res.end(body);
}

function parseQuery(url) {
  const i = url.indexOf('?');
  const out = {};
  if (i < 0) return out;
  for (const kv of url.slice(i + 1).split('&')) {
    if (!kv) continue;
    const j = kv.indexOf('=');
    const k = decodeURIComponent(j < 0 ? kv : kv.slice(0, j));
    const v = j < 0 ? '' : decodeURIComponent(kv.slice(j + 1));
    out[k] = v;
  }
  return out;
}

function reqCookies(req) {
  const out = {};
  for (const p of String(req.headers.cookie || '').split(';')) {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  }
  return out;
}

// ───────────────────────── 会话罐 ─────────────────────────
const jar = {
  cookie: '',
  sso: '',
  coid: '',
  uid: '',
  account: '',
  loginAt: 0,
  wwwAt: 0,        // 最近一次确认 www 会话可用
  wwwOk: null,     // null=未探测
  keepAt: 0,       // 最近一次保活
  keepOk: null,
  renewCount: 0,
  apiOk: null,
  apiAt: 0,
  lastErr: '',
  log: [],
};

let jarDirty = false;

function jarLoad() {
  try {
    const raw = fs.readFileSync(JAR_FILE, 'utf8');
    const j = JSON.parse(raw);
    Object.assign(jar, j);
    if (!jar.log || !Array.isArray(jar.log)) jar.log = [];
    log('jar loaded, keys=%s len=%d', cookieKeys(jar.cookie).length, String(jar.cookie).length);
  } catch (e) {
    if (e.code !== 'ENOENT') log('jar load failed:', e.message);
  }
}

let jarSaveTimer = null;
function jarTouch() {
  jarDirty = true;
  if (jarSaveTimer) return;
  jarSaveTimer = setTimeout(() => {
    jarSaveTimer = null;
    jarSaveNow();
  }, 400);
}

function jarSaveNow() {
  if (!jarDirty) return;
  jarDirty = false;
  try {
    fs.mkdirSync(DATA, { recursive: true });
    const tmp = JAR_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(jar), { mode: 0o600 });
    fs.renameSync(tmp, JAR_FILE);
  } catch (e) {
    log('jar save failed:', e.message);
  }
}

function jarLog(entry) {
  jar.log.push(Object.assign({ t: Date.now() }, entry));
  if (jar.log.length > 80) jar.log.splice(0, jar.log.length - 80);
  jarTouch();
}

function jarUsable() {
  if (!jar.cookie) return false;
  return !!cookieIds(jar.cookie).coid;
}

// 结构完整 ≠ 上游还有效：apiOk === false 说明已被 erp321 判为未登录/过期
function jarValid() {
  return jarUsable() && jar.apiOk !== false;
}

// 判定上游响应是否在告诉我们「会话没了」
const DEAD_BODY = /用户未登录|未登录|登录已过期|登录失效|请重新登录|login\.aspx|SessionId.{0,12}(?:丢失|为空|无效)/i;
const DEAD_MSG = /未登录|登录.*(?:过期|失效)|重新登录|token.*(?:无效|过期|expired)|授权/i;

function looksDead(r, target) {
  try {
    if (/erp321\.com/i.test(target) && r.status === 200) {
      if (/purchasein\.aspx/i.test(target) && wwwPageState(r).notLogin) return 'www:notLogin';
      if (/\/webapi\/|\/erp\/|apiweb|api\.erp321/i.test(target)) {
        const txt = String(r.text || '');
        if (DEAD_BODY.test(txt)) return 'api:body';
        const j = JSON.parse(txt);
        const code = Number(j.code != null ? j.code : j.Code);
        if (code !== 0 && code !== 200 && !Number.isNaN(code)) {
          const msg = String(j.msg || j.message || j.error || '');
          if (DEAD_MSG.test(msg)) return 'api:code-' + code;
        }
      }
    }
    if (r.status === 302 && r.headers && /login/i.test(String(r.headers.location || ''))) return 'www:302-login';
  } catch (e) {
    /* 不是 JSON 或结构不符，忽略 */
  }
  return '';
}

let deadProbeAt = 0;
function markDead(why) {
  if (jar.apiOk === false && Date.now() - deadProbeAt < 60000) return;
  jar.apiOk = false;
  jar.apiAt = Date.now();
  jar.lastErr = '云端会话已失效（' + why + '），需要重新登录';
  jarLog({ kind: 'session-dead', why: why });
  if (Date.now() - deadProbeAt < 60000) return;
  deadProbeAt = Date.now();
  // 失效不一定是真过期，先尝试一次续期；仍失败就保持 apiOk=false 让前端回到登录页
  ensureWww(true)
    .then(() => verifyApiCookie())
    .then((v) => {
      if (v && v.ok) {
        jar.apiOk = true;
        jar.lastErr = '';
        jarLog({ kind: 'session-revived', via: 'auto' });
      }
    })
    .catch(() => {});
}

function jarApplyCookie(cookie, why) {
  if (!cookie) return;
  const before = jar.cookie;
  jar.cookie = cookie;
  const ids = cookieIds(cookie);
  if (ids.coid) jar.coid = ids.coid;
  if (ids.uid) jar.uid = ids.uid;
  const acc = cookieAccount(cookie);
  if (acc) jar.account = acc;
  const sso = cookieVal(cookie, 'u_sso_token');
  if (sso) jar.sso = sso;
  if (before !== cookie) jarTouch();
  if (why) log('jar cookie updated (%s) keys=%s', why, cookieKeys(cookie).join(','));
}

// ───────────────────────── 上游请求 ─────────────────────────
const agent = new https.Agent({ keepAlive: true, maxSockets: 48, timeout: 30000 });

function upstream(method, url, headers, bodyBuf, timeout) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      reject(new Error('URL 非法'));
      return;
    }
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    const opt = {
      method,
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search,
      headers,
      timeout: timeout || UP_TIMEOUT,
    };
    if (isHttps) opt.agent = agent;

    const t0 = Date.now();
    const req = mod.request(opt, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => {
        let buf = Buffer.concat(chunks);
        const enc = String(r.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc === 'gzip') buf = zlib.gunzipSync(buf);
          else if (enc === 'deflate') buf = zlib.inflateSync(buf);
          else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
        } catch (e) {
          /* 保持原样 */
        }
        let setCookies = r.headers['set-cookie'] || [];
        if (!Array.isArray(setCookies)) setCookies = [setCookies];
        resolve({
          status: r.statusCode || 0,
          headers: r.headers,
          setCookies,
          text: buf.toString('utf8'),
          buf,
          url: u.href,
          ms: Date.now() - t0,
        });
      });
    });
    req.on('timeout', () => req.destroy(new Error('上游超时')));
    req.on('error', reject);
    if (bodyBuf && bodyBuf.length) req.write(bodyBuf);
    req.end();
  });
}

// ───────────────────────── www 会话探测 / 重建 ─────────────────────────
function wwwPageState(r) {
  const body = String(r.text || '');
  const loc = String((r.headers && r.headers.location) || '');
  const notLogin = /用户未登录|异常描述|login\.aspx/i.test(body + ' ' + loc);
  const empty = body.replace(/\s+/g, '').length < 80;
  return {
    ok: Number(r.status) === 200 && !loc && !notLogin && !empty,
    status: Number(r.status),
    loc,
    notLogin,
    empty,
    len: body.length,
    head: body.replace(/\s+/g, ' ').slice(0, 80),
  };
}

async function fetchWww(url, cookie, referer) {
  const sso = jar.sso || cookieVal(cookie, 'u_sso_token') || '';
  const h = {
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'zh-CN,zh;q=0.9',
    'user-agent': UA_MOBILE,
    cookie: cookie || '',
    referer: referer || WWW_LOGIN,
    origin: 'https://www.erp321.com',
  };
  if (sso) h.u_sso_token = sso;
  const r = await upstream('GET', url, h, null, 15000);
  return { resp: r, cookie: cookieMerge(cookie, r.setCookies), state: wwwPageState(r) };
}

let wwwEnsurePromise = null;

async function ensureWww(force, skipProbe) {
  if (!jarUsable()) return { ok: false, reason: 'no-session' };
  if (!force && !skipProbe && jar.wwwAt && Date.now() - jar.wwwAt < 2 * 60 * 1000) {
    return { ok: jar.wwwOk !== false, cached: true };
  }
  if (wwwEnsurePromise) return wwwEnsurePromise;

  wwwEnsurePromise = (async () => {
    const started = Date.now();
    let current = String(jar.cookie || '');
    let probe = null;

    if (!skipProbe) {
      try {
        const p = await fetchWww(WWW_PURCHASE, current, WWW_HOME);
        current = p.cookie;
        probe = p.state;
        if (p.state.ok) {
          jarApplyCookie(current, 'probe-ok');
          jar.wwwAt = Date.now();
          jar.wwwOk = true;
          jar.keepAt = Date.now();
          jar.keepOk = true;
          jar.lastErr = '';
          jarLog({ kind: 'www', mode: 'probe', ok: true, status: p.state.status, ms: Date.now() - started });
          return { ok: true, mode: 'probe', cookie: current };
        }
      } catch (e) {
        probe = { err: String(e.message || e).slice(0, 140) };
      }
    } else {
      probe = { skipped: true };
    }

    // 重建：先清掉失效的 ASP.NET_SessionId，再从首页走 SSO 落地
    let merged = cookieRemove(current, 'ASP.NET_SessionId');
    const a = {};
    try {
      let page = await fetchWww(WWW_HOME, merged, WWW_LOGIN);
      merged = page.cookie;
      a.home = { state: page.state, setKeys: page.resp.setCookies.map((x) => String(x).split('=')[0]) };
      let loc = String(page.resp.headers.location || '');
      let hops = 0;
      while (loc && hops < 2) {
        hops += 1;
        const abs = /^https?:\/\//i.test(loc)
          ? loc
          : 'https://www.erp321.com' + (loc.charAt(0) === '/' ? '' : '/') + loc;
        const hop = await fetchWww(abs, merged, page.resp.url || WWW_HOME);
        merged = hop.cookie;
        a['hop' + hops] = { url: String(abs).slice(0, 100), state: hop.state };
        page = hop;
        loc = String(hop.resp.headers.location || '');
      }
    } catch (e) {
      a.err = String(e.message || e).slice(0, 140);
    }

    let b = { ok: false };
    try {
      let page = await fetchWww(WWW_PURCHASE, merged, WWW_HOME);
      merged = page.cookie;
      b = { state: page.state, ok: page.state.ok };
      // 有些实例先发新 SessionId，再要第二次握手
      if (!page.state.ok && cookieVal(page.cookie, 'ASP.NET_SessionId')) {
        const again = await fetchWww(WWW_PURCHASE, merged, WWW_HOME);
        merged = again.cookie;
        b.retry = { state: again.state, ok: again.state.ok };
        b.ok = again.state.ok;
      }
    } catch (e) {
      b.err = String(e.message || e).slice(0, 140);
    }

    const ok = !!b.ok;
    jar.keepAt = Date.now();
    jar.keepOk = ok;
    if (ok) {
      jarApplyCookie(merged, 'renew-ok');
      jar.wwwAt = Date.now();
      jar.wwwOk = true;
      jar.renewCount += 1;
      jar.lastErr = '';
    } else {
      jar.wwwOk = false;
      jar.lastErr = a.err || b.err || '入库会话重建失败，需要重新登录';
      jarApplyCookie(merged, 'renew-fail');
    }
    jarLog({
      kind: 'www',
      mode: 'rebuild',
      ok,
      probe,
      a,
      b,
      ms: Date.now() - started,
      changed: merged !== String(jar.cookie || ''),
    });
    return { ok, mode: 'rebuild', cookie: merged, probe, a, b };
  })();

  try {
    return await wwwEnsurePromise;
  } finally {
    wwwEnsurePromise = null;
  }
}

// 登录态（api 域）探测：复刻 verifyErpCookie
async function verifyApiCookie() {
  if (!jarUsable()) return { ok: false, reason: 'no-session' };
  const ids = cookieIds(jar.cookie);
  const coid = ids.coid;
  const url =
    'https://apiweb.erp321.com/webapi/ItemApi/ItemSku/GetPageListV2?__from=web_component' +
    '&owner_co_id=' + encodeURIComponent(coid) + '&authorize_co_id=' + encodeURIComponent(coid);
  const payload = {
    ip: '',
    uid: ids.uid || coid,
    coid,
    page: { currentPage: 1, pageSize: 1, pageAction: 1 },
    data: { sku_type: 1, queryFlds: ['sku_id'], orderBy: '', enabled: '1', c_id: '', name: '', i_id: '', remark: '', sku_id: '' },
  };
  const h = {
    accept: 'application/json',
    'content-type': 'application/json; charset=utf-8',
    'u_sso_token': jar.sso || cookieVal(jar.cookie, 'u_sso_token') || '',
    referer: 'https://src.erp321.com/',
    origin: 'https://src.erp321.com',
    'user-agent': UA_MOBILE,
    cookie: jar.cookie,
    'gwfp': 'jst-quicksync-tool',
  };
  try {
    const r = await upstream('POST', url, h, Buffer.from(JSON.stringify(payload), 'utf8'), 20000);
    jarApplyCookie(cookieMerge(jar.cookie, r.setCookies), 'probe-api');
    jar.apiAt = Date.now();
    if (r.status === 401 || r.status === 403 || /token失效|登录失效|未登录|请登录|无效/.test(r.text)) {
      jar.apiOk = false;
      jar.lastErr = '登录态无效或已过期';
      jarLog({ kind: 'api', ok: false, status: r.status, why: 'not-login' });
      return { ok: false, error: '登录态无效或已过期' };
    }
    let j = null;
    try {
      j = JSON.parse(r.text);
    } catch (e) {
      j = null;
    }
    if (!j) {
      jar.apiOk = false;
      jarLog({ kind: 'api', ok: false, status: r.status, why: 'bad-json' });
      return { ok: false, error: '校验响应异常 HTTP ' + r.status };
    }
    const code = j.code !== undefined ? j.code : j.Code;
    const ok = code === 0 || code === 200 || code === '0';
    jar.apiOk = ok;
    if (!ok) jar.lastErr = String(j.msg || j.message || '业务码 ' + code);
    jarLog({ kind: 'api', ok, code, status: r.status, ms: r.ms });
    return { ok, code, msg: j.msg || '' };
  } catch (e) {
    jar.apiAt = Date.now();
    jar.apiOk = null;
    jarLog({ kind: 'api', ok: false, err: String(e.message || e).slice(0, 140) });
    return { ok: false, error: String(e.message || e) };
  }
}

// ───────────────────────── 定时任务 ─────────────────────────
let keepTimer = null;
let apiTimer = null;

function startTimers() {
  if (keepTimer) clearInterval(keepTimer);
  if (apiTimer) clearInterval(apiTimer);
  keepTimer = setInterval(() => {
    ensureWww(true).catch((e) => log('keepalive err', e.message));
  }, KEEP_MS);
  apiTimer = setInterval(() => {
    verifyApiCookie().catch(() => {});
  }, APIPROBE_MS);
  keepTimer.unref();
  apiTimer.unref();
  log('timers started: keepalive %ds, api-probe %ds', KEEP_MS / 1000, APIPROBE_MS / 1000);
}

// ───────────────────────── 限流 ─────────────────────────
const rl = new Map();
function rateLimited(ip) {
  const now = Date.now();
  let e = rl.get(ip);
  if (!e) {
    e = { n: 0, t: now };
    rl.set(ip, e);
  }
  if (now - e.t > 60000) {
    e.n = 0;
    e.t = now;
  }
  e.n += 1;
  if (rl.size > 4000) rl.clear();
  return e.n > RL_MAX;
}

// ───────────────────────── 访问口令门 ─────────────────────────
function gateOk(req, res, url) {
  if (!GATE_KEY) return true;
  const c = reqCookies(req);
  if (c.jst_gate === GATE_KEY) return true;
  const q = parseQuery(url);
  if (q.k === GATE_KEY) {
    res.setHeader('set-cookie', 'jst_gate=' + GATE_KEY + '; Path=/; Max-Age=15552000; SameSite=Lax');
    return true;
  }
  return false;
}

// ───────────────────────── 状态 ─────────────────────────
function stateView() {
  const ids = cookieIds(jar.cookie);
  return {
    loggedIn: jarValid(),
    hasCookie: jarUsable(),
    expired: jarUsable() && jar.apiOk === false,
    coid: jar.coid || ids.coid || '',
    uid: jar.uid || ids.uid || '',
    account: jar.account || '',
    loginAt: jar.loginAt || 0,
    cookieKeys: cookieKeys(jar.cookie),
    cookieLen: String(jar.cookie).length,
    wwwOk: jar.wwwOk,
    wwwAt: jar.wwwAt,
    keepAt: jar.keepAt,
    keepOk: jar.keepOk,
    renewCount: jar.renewCount,
    apiOk: jar.apiOk,
    apiAt: jar.apiAt,
    lastErr: jar.lastErr,
    serverTime: Date.now(),
  };
}

// ───────────────────────── 静态文件 ─────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

// 动态 manifest：把口令编进 start_url / shortcuts，装到桌面后点开就能直接进
function serveManifest(res) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(ROOT, 'manifest.webmanifest'), 'utf8');
  } catch (e) {
    sendJson(res, 404, { error: 'manifest 缺失' });
    return;
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('manifest 不是合法 JSON');
    return;
  }
  if (GATE_KEY) {
    const q = '?k=' + encodeURIComponent(GATE_KEY);
    const withKey = (u) => {
      const s = String(u || './');
      if (s.indexOf('k=') >= 0) return s;
      return s + (s.indexOf('?') >= 0 ? '&' : '?') + 'k=' + encodeURIComponent(GATE_KEY);
    };
    obj.start_url = withKey(obj.start_url || './');
    if (Array.isArray(obj.shortcuts)) {
      obj.shortcuts.forEach((s) => {
        if (s && s.url) s.url = withKey(s.url);
      });
    }
    void q;
  }
  const out = JSON.stringify(obj, null, 2);
  res.writeHead(200, {
    'content-type': 'application/manifest+json; charset=utf-8',
    'content-length': Buffer.byteLength(out),
    'cache-control': 'no-cache, must-revalidate',
  });
  res.end(out);
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const abs = path.normalize(path.join(ROOT, rel));
  if (!abs.startsWith(path.normalize(ROOT + path.sep))) {
    res.writeHead(403);
    res.end('403');
    return;
  }
  fs.stat(abs, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found: ' + rel);
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    const isHtml = ext === '.html';
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': st.size,
      'cache-control': isHtml ? 'no-cache, no-store, must-revalidate' : 'public, max-age=300',
      'x-content-type-options': 'nosniff',
    });
    fs.createReadStream(abs).pipe(res);
  });
}

// ───────────────────────── 主服务 ─────────────────────────
const server = http.createServer(async (req, res) => {
  const url = req.url || '/';
  const pathname = url.split('?')[0];
  const ip = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.socket.remoteAddress || '')
    .split(',')[0]
    .trim();

  try {
    if (pathname === '/healthz') {
      sendJson(res, 200, {
        ok: true,
        up: Math.round(process.uptime()),
        node: process.version,
        loggedIn: jarUsable(),
        gate: !!GATE_KEY,
      });
      return;
    }

    if (pathname.startsWith('/api/')) {
      if (!gateOk(req, res, url)) {
        sendJson(res, 401, { ok: false, error: '需要访问口令：在网址后面加 ?k=口令' });
        return;
      }
      await handleApi(req, res, pathname, url);
      return;
    }

    if (pathname === '/gw') {
      if (!gateOk(req, res, url)) {
        sendJson(res, 403, { e: '需要访问口令' });
        return;
      }
      if (rateLimited(ip)) {
        sendJson(res, 429, { e: '请求过于频繁，请稍后再试' });
        return;
      }
      await handleGw(req, res);
      return;
    }

    if (!gateOk(req, res, url)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(
        '<!doctype html><meta charset="utf-8">' +
          '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
          '<meta name="apple-mobile-web-app-capable" content="yes">' +
          '<title>需要访问口令</title>' +
          '<body style="font:16px/1.6 -apple-system,BlinkMacSystemFont,\'PingFang SC\',sans-serif;padding:40px 24px;color:#1c1c1e;background:#F2F2F7;margin:0">' +
          '<div style="max-width:420px;margin:0 auto">' +
          '<h3 style="font-weight:600;margin:0 0 8px">需要访问口令</h3>' +
          '<p style="color:#6e6e73;margin:0 0 20px">输入一次即可，这台设备会记住 180 天。</p>' +
          '<form id="f" style="display:flex;gap:10px">' +
          '<input id="k" name="k" placeholder="访问口令" autocomplete="off" autocapitalize="off" spellcheck="false" ' +
          'style="flex:1;min-width:0;font-size:17px;padding:12px 14px;border:0;border-radius:12px;background:#fff;outline:none;box-shadow:0 0 0 1px rgba(60,60,67,.13)">' +
          '<button type="submit" style="flex:none;font:600 17px/1 -apple-system;padding:0 22px;border:0;border-radius:12px;background:#FF9500;color:#fff;cursor:pointer">进入</button>' +
          '</form>' +
          '<p style="color:#8e8e93;font-size:13px;margin:16px 0 0">也可以在网址后面直接加 <code>?k=口令</code>，例如 <code>/jst/?k=XXXX</code>。</p>' +
          '</div>' +
          '<script>' +
          '(function(){var base=location.pathname.replace(/[^\\/]*$/,"");' +
          'function go(v){location.replace(base+"?k="+encodeURIComponent(v));}' +
          'var tried=/[?&]k=/.test(location.search||"");' +
          'if(!tried){var saved="";try{saved=localStorage.getItem("jstk.gate")||"";}catch(e){}' +
          'if(saved){go(saved);return;}}' +
          'document.getElementById("f").addEventListener("submit",function(e){' +
          'e.preventDefault();var v=(document.getElementById("k").value||"").trim();if(!v)return;go(v);});' +
          '})();' +
          '</script>' +
          '</body>'
      );
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end('405');
      return;
    }

    // 桌面/PWA 安装后打开的是 start_url，独立应用的 cookie 存储与浏览器分离，
    // 靠 jst_gate cookie 放行不可靠 → 把口令直接编进 start_url 和快捷方式
    if (pathname === '/manifest.webmanifest') {
      serveManifest(res);
      return;
    }

    serveStatic(req, res, pathname);
  } catch (e) {
    log('handler error', e && e.stack ? e.stack : e);
    try {
      sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
    } catch (e2) {
      /* ignore */
    }
  }
});

// ───────────────────────── /gw ─────────────────────────
async function handleGw(req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { e: '只接受 POST' });
    return;
  }
  let payload;
  try {
    const buf = await readBody(req);
    payload = JSON.parse(buf.toString('utf8') || '{}');
  } catch (e) {
    sendJson(res, 400, { e: '请求体不是合法 JSON' });
    return;
  }
  const target = String(payload.u || '');
  if (!hostAllowed(target)) {
    sendJson(res, 403, { e: '目标域名不在白名单：' + target });
    return;
  }
  const method = String(payload.m || 'GET').toUpperCase();
  const srcH = payload.h && typeof payload.h === 'object' ? payload.h : {};
  const bodyStr = payload.b == null ? '' : String(payload.b);

  const h = {};
  for (const k of Object.keys(srcH)) {
    const lk = k.toLowerCase();
    if (DROP_REQ.has(lk)) continue;
    const v = srcH[k];
    if (v == null) continue;
    h[lk] = String(v);
  }
  if (!h['user-agent']) h['user-agent'] = UA_MOBILE;

  // ★ 服务端会话优先：用 jar 覆盖浏览器带来的 cookie 与 u_sso_token
  const isLoginCall = LOGIN_PATH_HINT.test(target);
  if (!isLoginCall && !srcH['x-jst-nocookie'] && jarUsable()) {
    h.cookie = jar.cookie;
    const sso = jar.sso || cookieVal(jar.cookie, 'u_sso_token');
    if (sso) h.u_sso_token = sso;
  }

  const bodyBuf = bodyStr ? Buffer.from(bodyStr, 'utf8') : null;
  if (bodyBuf) h['content-length'] = String(bodyBuf.length);

  let r;
  try {
    r = await upstream(method, target, h, bodyBuf, UP_TIMEOUT);
  } catch (e) {
    sendJson(res, 200, { e: '上游请求失败：' + String((e && e.message) || e), u: target });
    return;
  }

  // 吸收 Set-Cookie 进 jar
  if (r.setCookies && r.setCookies.length) {
    const before = jar.cookie;
    jarApplyCookie(cookieMerge(jar.cookie, r.setCookies), 'gw:' + new URL(target).hostname);
    if (before !== jar.cookie && /erp321\.com/i.test(target)) {
      // 只有登录成功才会一次性塞进 u_sso_token
      if (!jar.loginAt && cookieVal(jar.cookie, 'u_sso_token')) jar.loginAt = Date.now();
    }
  }
  if (/purchasein\.aspx/i.test(target) && r.status === 200 && !r.headers.location) {
    const st = wwwPageState(r);
    if (st.ok) {
      jar.wwwAt = Date.now();
      jar.wwwOk = true;
    }
  }

  // 会话失效探测：任意一次真实请求发现「未登录/过期」，立刻把状态翻成 expired
  if (!isLoginCall && !srcH['x-jst-nocookie'] && jarUsable()) {
    const dead = looksDead(r, target);
    if (dead) markDead(dead);
    else if (jar.apiOk === false && /\/webapi\/|\/erp\/|apiweb|api\.erp321/i.test(target) && r.status === 200) {
      // 之前判过期，这次业务成功 → 自动恢复
      try {
        const j = JSON.parse(String(r.text || ''));
        const code = Number(j.code != null ? j.code : j.Code);
        if (code === 0 || code === 200) {
          jar.apiOk = true;
          jar.apiAt = Date.now();
          jar.lastErr = '';
          jarLog({ kind: 'session-revived', via: 'gw' });
        }
      } catch (e) {
        /* ignore */
      }
    }
  }

  const outH = {};
  for (const k of Object.keys(r.headers)) {
    if (DROP_RES.has(k.toLowerCase())) continue;
    const v = r.headers[k];
    outH[k] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  sendJson(res, 200, {
    s: r.status,
    h: outH,
    b: r.text,
    n: r.buf.length,
    ms: r.ms,
    jar: jarUsable() ? { coid: jar.coid, keys: cookieKeys(jar.cookie).length } : null,
  });
}

// ───────────────────────── /api/* ─────────────────────────
async function handleApi(req, res, pathname, url) {
  if (pathname === '/api/state' && req.method === 'GET') {
    sendJson(res, 200, Object.assign({ ok: true }, stateView()));
    return;
  }

  if (pathname === '/api/log' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, log: jar.log.slice(-60).reverse(), state: stateView() });
    return;
  }

  // 导入浏览器里已经登录好的 cookie
  if (pathname === '/api/session' && req.method === 'POST') {
    let p;
    try {
      p = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    } catch (e) {
      sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
      return;
    }
    const cookie = String(p.cookie || '').trim();
    if (!cookie) {
      sendJson(res, 400, { ok: false, error: '缺少 cookie' });
      return;
    }
    const ids = cookieIds(cookie);
    if (!ids.coid) {
      sendJson(res, 400, { ok: false, error: 'Cookie 里缺少 u_co_id' });
      return;
    }
    jar.cookie = cookie;
    jar.coid = ids.coid;
    jar.uid = ids.uid || '';
    jar.account = cookieAccount(cookie) || jar.account;
    jar.sso = String(p.sso || '').trim() || cookieVal(cookie, 'u_sso_token') || jar.sso;
    if (jar.sso && !cookieVal(cookie, 'u_sso_token')) {
      // api-core 把 u_sso_token 单独存在 jstk.sso:tok 里，cookie 里可能没有，补进去
      jar.cookie = cookieMerge(cookie, ['u_sso_token=' + jar.sso]);
    }
    jar.loginAt = Date.now();
    jar.wwwAt = 0;
    jar.wwwOk = null;
    jar.keepOk = null;
    jar.apiOk = null;
    jar.renewCount = 0;
    jar.lastErr = '';
    jarTouch();
    jarSaveNow();
    jarLog({ kind: 'import', ok: true, coid: jar.coid, keys: cookieKeys(cookie).length });
    const w = await ensureWww(true).catch((e) => ({ ok: false, error: e.message }));
    const v = await verifyApiCookie().catch(() => ({ ok: false }));
    jarSaveNow();
    sendJson(res, 200, { ok: true, state: stateView(), www: { ok: !!w.ok }, api: { ok: !!v.ok } });
    return;
  }

  if (pathname === '/api/session' && req.method === 'DELETE') {
    jar.cookie = '';
    jar.sso = '';
    jar.coid = '';
    jar.uid = '';
    jar.account = '';
    jar.loginAt = 0;
    jar.wwwAt = 0;
    jar.wwwOk = null;
    jar.keepAt = 0;
    jar.keepOk = null;
    jar.apiOk = null;
    jar.apiAt = 0;
    jar.renewCount = 0;
    jar.lastErr = '';
    jar.log = [];
    jarTouch();
    jarSaveNow();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/renew' && req.method === 'POST') {
    const q = parseQuery(url);
    if (q.drop === 'www') {
      // 强制重建：先丢掉可能已经失效的 ASP.NET_SessionId，再走完整重建流程
      jar.cookie = cookieRemove(jar.cookie, 'ASP.NET_SessionId');
      jar.wwwAt = 0;
      jar.wwwOk = null;
      jarTouch();
      jarLog({ kind: 'force-rebuild', ok: true, keys: cookieKeys(jar.cookie).length });
    }
    const w = await ensureWww(true, q.rebuild === '1').catch((e) => ({ ok: false, error: e.message }));
    const v = await verifyApiCookie().catch((e) => ({ ok: false, error: e.message }));
    jarSaveNow();
    sendJson(res, 200, { ok: !!w.ok, www: w, api: v, state: stateView() });
    return;
  }

  if (pathname === '/api/probe' && req.method === 'GET') {
    const v = await verifyApiCookie().catch((e) => ({ ok: false, error: e.message }));
    sendJson(res, 200, { ok: !!v.ok, api: v, state: stateView() });
    return;
  }

  sendJson(res, 404, { ok: false, error: 'unknown api' });
}

// ───────────────────────── 启动 ─────────────────────────
fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
jarLoad();
startTimers();
if (jarUsable()) {
  setTimeout(() => {
    ensureWww(true).catch(() => {});
  }, 1500);
}

server.listen(PORT, BIND, () => {
  log('jst-web v2 listening on http://%s:%d  root=%s  data=%s  gate=%s',
    BIND, PORT, ROOT, DATA, GATE_KEY ? 'on' : 'off');
});

process.on('uncaughtException', (e) => log('uncaught', e && e.stack ? e.stack : e));
process.on('unhandledRejection', (e) => log('unhandled', e && e.stack ? e.stack : e));
process.on('SIGTERM', () => {
  jarSaveNow();
  process.exit(0);
});
process.on('SIGINT', () => {
  jarSaveNow();
  process.exit(0);
});
