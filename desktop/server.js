'use strict';

/**
 * 聚水潭库存 · 桌面网页版 服务端
 *
 * 为什么需要服务端：
 *   浏览器不允许 JS 自己设置 Cookie 请求头，也不允许读取跨域响应的 Set-Cookie，
 *   而 erp321 的整套会话（u_sso_token / p_50 / u_json / ASP.NET_SessionId）全靠
 *   手动 Cookie 头传递。Capacitor 版靠原生 CapacitorHttp 绕过了这一层，
 *   纯浏览器没有这个特权，所以必须有一个同源代理把 Cookie 原样搬运。
 *
 * 设计要点：
 *   · 零依赖，只用 Node 标准库（服务器上是 Node 18）
 *   · 只做一件事：把 {u,m,h,b} 原样转发到 erp321，把 {s,h,b} 原样带回
 *   · 前端逻辑零改动：代理在 window.fetch 上打补丁，api-core.js 一行未改
 *   · 白名单域名，防止被当成任意 URL 的开放代理
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { URL } = require('url');

const ROOT = path.join(__dirname, 'public');
const PORT = parseInt(process.env.PORT || '7867', 10);
const BIND = process.env.BIND || '127.0.0.1';
const MAX_JSON = 8 * 1024 * 1024;
const UP_TIMEOUT = parseInt(process.env.UP_TIMEOUT || '25000', 10);

// 允许代理的目标域名（后缀匹配，含子域）
const ALLOW = ['erp321.com', 'jd.com'];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 48,
  keepAliveMsecs: 20000,
  timeout: 30000,
});

function hostAllowed(host) {
  const h = String(host || '').toLowerCase();
  if (!h) return false;
  for (let i = 0; i < ALLOW.length; i++) {
    const s = ALLOW[i];
    if (h === s || h.slice(-(s.length + 1)) === '.' + s) return true;
  }
  return false;
}

function sendJson(res, code, obj) {
  let buf;
  try {
    buf = Buffer.from(JSON.stringify(obj), 'utf8');
  } catch (e) {
    buf = Buffer.from(JSON.stringify({ e: 'serialize failed: ' + e.message }), 'utf8');
  }
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
  });
  res.end(buf);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) {
        reject(new Error('请求体过大'));
        try { req.destroy(); } catch (e) { /* ignore */ }
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function decodeBody(buf, enc) {
  const e = String(enc || '').toLowerCase();
  if (!e || e === 'identity') return buf;
  try {
    if (e.indexOf('br') >= 0) return zlib.brotliDecompressSync(buf);
    if (e.indexOf('gzip') >= 0) return zlib.gunzipSync(buf);
    if (e.indexOf('deflate') >= 0) return zlib.inflateSync(buf);
  } catch (err) {
    // 解压失败就当原始字节处理，至少不丢内容
  }
  return buf;
}

// 逐跳头 + 由 Node 自己重算的头，一律不透传
const DROP_REQ_HEADERS = [
  'host', 'connection', 'content-length', 'accept-encoding', 'transfer-encoding',
  'keep-alive', 'upgrade', 'proxy-authorization', 'te', 'trailer', 'proxy-connection',
];
const DROP_RES_HEADERS = [
  'content-encoding', 'content-length', 'transfer-encoding', 'connection',
  'keep-alive', 'proxy-connection',
];

function upstream(target, method, headers, bodyBuf) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(target);
    } catch (e) {
      reject(new Error('目标 URL 不合法'));
      return;
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      reject(new Error('只支持 http/https'));
      return;
    }
    if (!hostAllowed(u.hostname)) {
      reject(new Error('目标域名不在白名单：' + u.hostname));
      return;
    }

    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    const h = {};
    const src = headers || {};
    Object.keys(src).forEach((k) => {
      const lk = String(k).toLowerCase();
      if (DROP_REQ_HEADERS.indexOf(lk) >= 0) return;
      if (src[k] === undefined || src[k] === null) return;
      h[k] = String(src[k]);
    });
    h['Host'] = u.host;
    h['Accept-Encoding'] = 'gzip, deflate';
    if (bodyBuf && bodyBuf.length) h['Content-Length'] = String(bodyBuf.length);

    const opts = {
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search,
      method: (method || 'GET').toUpperCase(),
      headers: h,
      timeout: UP_TIMEOUT,
    };
    if (isHttps) opts.agent = httpsAgent;

    const req = mod.request(opts, (resp) => {
      const chunks = [];
      resp.on('data', (c) => chunks.push(c));
      resp.on('end', () => {
        const raw = Buffer.concat(chunks);
        const out = decodeBody(raw, resp.headers['content-encoding']);
        const rh = {};
        Object.keys(resp.headers).forEach((k) => {
          if (DROP_RES_HEADERS.indexOf(k) >= 0) return;
          const v = resp.headers[k];
          if (k === 'set-cookie') {
            rh[k] = Array.isArray(v) ? v.slice() : [v];
            return;
          }
          rh[k] = Array.isArray(v) ? v.join(', ') : v;
        });
        resolve({ status: resp.statusCode || 0, headers: rh, body: out });
      });
      resp.on('error', reject);
    });

    req.on('timeout', () => {
      req.destroy(new Error('上游超时（' + UP_TIMEOUT + 'ms）'));
    });
    req.on('error', reject);
    if (bodyBuf && bodyBuf.length) req.write(bodyBuf);
    req.end();
  });
}

// ── 简易限流：防止代理被当成免费加速器猛刷，把出口 IP 打进 erp321 风控 ──
const RL_WINDOW = 60 * 1000;
const RL_MAX = parseInt(process.env.RL_MAX || '300', 10);
const rlMap = new Map();

function rateLimited(req) {
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    || (req.socket && req.socket.remoteAddress) || 'unknown';
  const now = Date.now();
  let rec = rlMap.get(ip);
  if (!rec || now - rec.ts > RL_WINDOW) {
    rec = { ts: now, n: 0 };
    rlMap.set(ip, rec);
  }
  rec.n += 1;
  if (rlMap.size > 4096) {
    // 防止 Map 无限增长
    rlMap.forEach((v, k) => { if (now - v.ts > RL_WINDOW) rlMap.delete(k); });
  }
  return rec.n > RL_MAX;
}

async function handleGw(req, res) {
  const t0 = Date.now();
  if (rateLimited(req)) {
    sendJson(res, 429, { e: '请求过于频繁，请稍候（每分钟上限 ' + RL_MAX + ' 次）' });
    return;
  }
  let payload;
  try {
    const buf = await readBody(req, MAX_JSON);
    payload = JSON.parse(buf.toString('utf8') || '{}');
  } catch (e) {
    sendJson(res, 400, { e: '请求解析失败：' + e.message });
    return;
  }

  const target = payload.u;
  const method = String(payload.m || 'GET').toUpperCase();
  const headers = payload.h || {};
  const bodyStr = typeof payload.b === 'string' ? payload.b : '';
  const bodyBuf = bodyStr ? Buffer.from(bodyStr, 'utf8') : null;

  try {
    const r = await upstream(target, method, headers, bodyBuf);
    sendJson(res, 200, {
      s: r.status,
      h: r.headers,
      b: r.body.toString('utf8'),
      n: r.body.length,
      ms: Date.now() - t0,
    });
  } catch (e) {
    const msg = String((e && e.message) || e);
    console.log('[gw] ' + method + ' ' + target + ' → ' + msg);
    sendJson(res, 200, { e: msg, ms: Date.now() - t0 });
  }
}

function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch (e) {
    rel = pathname;
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  const abs = path.join(ROOT, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (abs !== ROOT && abs.indexOf(ROOT + path.sep) !== 0) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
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
    const type = MIME[ext] || 'application/octet-stream';
    const isHtml = ext === '.html';
    res.writeHead(200, {
      'content-type': type,
      'content-length': st.size,
      'cache-control': isHtml ? 'no-cache, no-store, must-revalidate' : 'public, max-age=300',
      'x-content-type-options': 'nosniff',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(abs);
    stream.on('error', () => { try { res.destroy(); } catch (e) { /* ignore */ } });
    stream.pipe(res);
  });
}

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch (e) {
    pathname = '/';
  }

  if (pathname === '/healthz') {
    sendJson(res, 200, { ok: true, up: Math.round(process.uptime()), node: process.version });
    return;
  }
  if (pathname === '/gw' || pathname === '/gw/') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { e: '只接受 POST' });
      return;
    }
    handleGw(req, res);
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('405');
    return;
  }
  serveStatic(req, res, pathname);
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 70000;

server.listen(PORT, BIND, () => {
  console.log('jst-web listening on http://' + BIND + ':' + PORT + '  root=' + ROOT);
});

process.on('uncaughtException', (e) => {
  console.log('[uncaught] ' + ((e && e.stack) || e));
});
process.on('unhandledRejection', (e) => {
  console.log('[unhandled] ' + ((e && e.stack) || e));
});
