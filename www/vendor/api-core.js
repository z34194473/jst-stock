// ============================================================
// 聚水潭库存 App · 本地 API 内核（api-core.js）
// 由 Netlify Function 版 api.js 1:1 移植：
//   · 删除 @netlify/blobs 依赖 → 改用 window.LocalStore
//   · 删除 exports.handler 薄壳 → 直接把 dispatch 挂到 window.JstApi
//   · 删除全团队共用登录态 / 访问口令门禁 / 设备令牌（单机版不需要）
//   · 所有 erp321 调用保持原样（WebView 内不触发同源策略，直连可用）
// 生成方式：见 参考/build-core.md（由 api-src.js 自动转换），请勿手工大改
// ============================================================
(function () {
  'use strict';

// ===== BEGIN api-core (generated from api-src.js) =====

// ---------- 本地存储层（替代 Netlify Blobs） ----------
function store() { return window.LocalStore; }
async function kvGet(k) {
  try { const v = store().get(k); return v == null ? null : String(v); } catch (e) { return null; }
}
async function kvPut(k, v) {
  try { store().set(k, String(v)); } catch (e) { /* ignore */ }
}
async function kvDel(k) {
  try { store().del(k); } catch (e) { /* ignore */ }
}

// ---------- Web Crypto ----------
const wc = globalThis.crypto;
function randHex(bytes) {
  const b = new Uint8Array(bytes);
  wc.getRandomValues(b);
  return Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
}
function makeToken() { return randHex(16); }
function ttl() { return Date.now() + 30 * 24 * 3600 * 1000; }

// ---------- 传输层 ----------
const UA_MOBILE = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36';
const UA_PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';

// ★ App 版适配：老 WebView 可能没有 AbortSignal.timeout / getSetCookie，做降级
function makeSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  const ctl = new AbortController();
  setTimeout(function () { try { ctl.abort(); } catch (e) { /* ignore */ } }, ms);
  return ctl.signal;
}

// ★★ 2026-09-15 第十三轮：**这里以前是整条链路最大的坑，必须读懂再改。**
//
//   真机实证（Node 直连 9/9 全成功，App 里全失败）：
//   `apiweb.erp321.com`（搜索接口）与 `www.erp321.com`（采购）的 CORS 白名单是
//   **精确匹配**，只认 `https://src.erp321.com` / `https://apiweb.erp321.com` 自己人。
//   App 的页面跑在 `https://localhost`（Capacitor 的 androidScheme），
//   fetch 的 `Origin: https://localhost` 不在白名单 → 预检不返回 ACAO →
//   浏览器层直接掐断，请求**根本没发出去** → 表现为 `Failed to fetch`。
//   只有 `api.erp321.com` 恰好白名单了 `https://localhost`，所以它"能通"。
//
//   → 结论：在 WebView 里怎么改 cookie / body / 请求头都是白改，
//     因为请求压根出不了门。必须让请求走**原生网络栈**（绕过同源策略）。
//   → 解法：capacitor.config.json 打开 `plugins.CapacitorHttp.enabled`，
//     @capacitor/core 会把 `window.fetch` 替换成走原生 HTTP 的实现
//     （Origin 概念不再存在，服务端只看到原生请求）。
//
//   所以这里的取值顺序必须是「**已被打补丁的 window.fetch 优先**」：
//   只要 Capacitor 的补丁生效，`w.fetch` 就是原生版，直接用它。
function netFetch() {
  const w = (typeof window !== 'undefined' && window) || null;
  // Capacitor 打过补丁后，window.fetch 会带 CapacitorHttp 的标记；
  // 未打补丁时它就是个普通 WebView fetch —— 两种情况都直接用，不必区分。
  if (w && typeof w.fetch === 'function') return w.fetch;
  if (typeof fetch === 'function') return fetch;
  throw new Error('当前环境不支持 fetch');
}

// ★ 诊断用：当前 fetch 是不是走原生栈（Capacitor 打补丁后会挂上 named 函数）
function fetchMode() {
  try {
    const w = (typeof window !== 'undefined' && window) || null;
    const f = (w && w.fetch) || (typeof fetch === 'function' ? fetch : null);
    if (!f) return 'none';
    const s = String(f);
    if (/capacitor/i.test(s) || f.name === 'capacitorFetch') return 'native-capacitor';
    return 'webview';
  } catch (e) { return 'unknown'; }
}

// ★ u_sso_token 会话令牌池。
//   erp321 的登录响应里**不含** u_sso_token —— 它是后续业务请求自己 Set-Cookie 下发的
//   （老版网页把 document.cookie 里的它放进请求头）。App 里 WebView 不会自动带 cookie，
//   所以这里统一吸收：任何一次 httpReq 看到 Set-Cookie 带 u_sso_token，就落盘，
//   之后所有业务请求自动带上。这是"登录能查"链路的最后一环。
const SSO_KEY = 'sso:tok';
async function ssoLoad() {
  try { return (await kvGet(SSO_KEY)) || ''; } catch (e) { return ''; }
}
async function ssoSave(v) {
  if (!v) return;
  try { await kvPut(SSO_KEY, String(v)); } catch (e) { /* ignore */ }
}
async function ssoClear() {
  try { await kvDel(SSO_KEY); } catch (e) { /* ignore */ }
}

// ★★ 2026-09-15 第八轮（决定性修复）：**会话 cookie 池**（不只是令牌）。
//
//   这是 `{"code":-1,"msg":"未登录"}` 的真因 —— 服务端明明看到了 cookie 却判未登录。
//
//   证据链（都来自用户真机日志）：
//     · 业务请求带着 306 字符、9 个键的 cookie（含 u_sso_token），服务端回 `未登录`；
//     · 而老网页版/线上 PWA 能通，它的会话 cookie 是 **1014 字节**。
//   差的不是长度本身，是**缺项**。早先逆向 erp321 时就实测记录过一条铁律：
//     **「鉴权核心是 u_sso_token：删它（+ p_50 + u_json）= token 失效」**
//   —— 即 `u_sso_token` 必须**连同 `p_50`、`u_json` 一起**才有效。
//   而我们的 cookie 里恰恰**没有 p_50 / u_json**。
//
//   它们从哪来？erp321 在后续响应里用 Set-Cookie 陆续下发。但老代码的 httpReq
//   **只挑 u_sso_token 存、其余全丢** —— 于是这些必需项永远进不了会话 cookie。
//
//   修复：把"令牌池"升级成"cookie 池"——凡是服务端 Set-Cookie 下发的会话类 cookie
//   一律吸收、按 key 去重合并、落盘；发业务请求时整份带上。
//   这样无论 erp321 把鉴权项拆成几个 cookie，我们都能自己攒齐。
const JAR_KEY = 'cookie:jar';
// ★ 只吸收"会话/鉴权类"前缀，绝不把 WAF 的 acw_tc、统计埋点等噪音混进来。
const JAR_ABSORB_RE = /^(u_|isLogin$|p_50$|u_json$|ASP\.NET_SessionId$)/;
async function jarLoad() {
  try { return JSON.parse((await kvGet(JAR_KEY)) || '{}') || {}; } catch (e) { return {}; }
}
async function jarSave(obj) {
  try { await kvPut(JAR_KEY, JSON.stringify(obj || {})); } catch (e) { /* ignore */ }
}
async function jarClear() {
  try { await kvDel(JAR_KEY); } catch (e) { /* ignore */ }
}
// 把 Set-Cookie 里所有会话类键并进池子；返回本次新增的键名（供诊断用）
async function jarAbsorb(setCookies) {
  const added = [];
  try {
    const jar = await jarLoad();
    String(setCookies || '').split(';').forEach((kv) => {
      const i = kv.indexOf('=');
      if (i <= 0) return;
      const k = kv.slice(0, i).trim();
      const v = kv.slice(i + 1).trim();
      if (!k || !v) return;
      if (!JAR_ABSORB_RE.test(k)) return;
      if (jar[k] === v) return;
      jar[k] = v;
      added.push(k);
    });
    if (added.length) await jarSave(jar);
  } catch (e) { /* ignore */ }
  return added;
}
// 把池子里的 cookie 合并进一份 cookie 串。
// overwrite=true 时用池里的新值覆盖旧值，供服务端轮换
// ASP.NET_SessionId / u_sso_token / p_50 / u_json 时使用。
function jarMergeInto(cookieStr, jar, overwrite) {
  let out = String(cookieStr || '');
  const have = {};
  out.split(';').forEach((kv) => { const i = kv.indexOf('='); if (i > 0) have[kv.slice(0, i).trim()] = true; });
  Object.keys(jar || {}).forEach((k) => {
    const v = jar[k];
    if (v === undefined || v === null || String(v) === '') return;
    if (have[k]) {
      if (overwrite) out = replaceCookieKey(out, k, String(v));
      return;
    }
    out += (out && !/;\s*$/.test(out) ? '; ' : '') + k + '=' + String(v);
    have[k] = true;
  });
  return out;
}

// 合并服务端本次响应直接下发的 Set-Cookie。httpReqOnce 已经去掉了
// Path/Expires/HttpOnly 等属性，这里只处理 key=value。
function mergeSetCookies(cookieStr, setCookies, overwrite) {
  let out = String(cookieStr || '');
  String(setCookies || '').split(';').forEach((kv) => {
    const i = kv.indexOf('=');
    if (i <= 0) return;
    const k = kv.slice(0, i).trim();
    const v = kv.slice(i + 1).trim();
    if (!k || !v) return;
    const exists = new RegExp('(?:^|;\\s*)' + k + '=').test(out);
    if (exists && !overwrite) return;
    out = replaceCookieKey(out, k, v);
  });
  return out;
}

function removeCookieKey(cookieStr, key) {
  return replaceCookieKey(cookieStr, key, '');
}

async function httpReq(method, url, headers, body, timeoutMs) {
  // ★★ 2026-09-15 第八轮：传输层失败**自动重试一次**（带退避）。
  //   真机日志显示：请求先是能通（200/40ms），随后**同一次搜索里 4 路并发全部**
  //   `Failed to fetch`，而且之后持续失败。这类"瞬间全断"多半是瞬态
  //   （连接池被掐 / 短时风控 / WebView 网络栈抖动），重试一次通常就恢复。
  //   重试仅针对 `isNetError`，且**鉴权错误绝不重试**（重试只会加重风控）。
  const attempts = 2;
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      return await httpReqOnce(method, url, headers, body, timeoutMs, i > 0);
    } catch (e) {
      lastErr = e;
      if (!(e && e.isNetError) || i === attempts - 1) throw e;
      // 退避：首次失败后停 600ms 再试，给连接池/网络栈一点恢复时间
      await new Promise((r) => setTimeout(r, 600));
    }
  }
  throw lastErr;
}

async function httpReqOnce(method, url, headers, body, timeoutMs, isRetry) {
  const signal = makeSignal(timeoutMs || 20000);
  // ★★ 请求流水：起表。每一次 outbound 请求都必须留下痕迹 ——
  //   这是"查询失败却什么都没记下"这个老大难的根治办法。
  const logId = nextReqId('http');
  const t0 = Date.now();
  const hasTok = !!getCookieVal((headers && headers.cookie) || '', 'u_sso_token')
    || !!(headers && headers.u_sso_token);
  // ★★ 传输层诊断字段：这一行能直接告诉我们「请求到底走没走出去」。
  //   第十三轮实证：WebView 的 CORS 会把请求掐死在浏览器层（Failed to fetch），
  //   而原生栈（CapacitorHttp）不受同源策略约束。所以 `mode` 是排查网络类失败的第一现场。
  await reqLogPush({
    id: logId, kind: 'transport-mode', method: method, url: shortUrl(url),
    mode: fetchMode(), ms: 0,
  });
  let resp;
  try {
    // ★★ 2026-09-15 第十三轮：**不能再传 `redirect: 'manual'`**。
    //   Capacitor 的原生 HTTP 补丁（CapacitorHttp）把 fetch 换成走原生栈的实现，
    //   而原生实现**不支持 `redirect` 选项**（部分版本会直接抛错，等于所有请求全挂）。
    //   我们的调用方都是业务 API，本来也不需要拦 302 去读 location，
    //   所以直接交给原生栈按默认策略处理重定向即可。
    // ★ 同理：原生实现可能忽略或不支持 AbortSignal。超时兜底改由外层
    //   settleByDeadline / 平台自身超时负责，这里的 signal 只当"有则尽力"。
    resp = await netFetch()(url, { method, headers, body, signal });
  } catch (e) {
    // ★★ 2026-09-15 第六轮：把"请求根本没发出去"和"服务端拒绝"分开。
    //   浏览器抛的 `Failed to fetch` / `NetworkError` / abort 属于**传输层**失败，
    //   语义上完全不是"登录态失效"，但在 App 里两者以前都只留一句干巴巴的英文。
    //   这里统一包装成中文 + 记录可判定信息，让上层与诊断能区分。
    const raw = String((e && e.message) || e);
    const aborted = /abort/i.test(raw) || (e && e.name === 'AbortError');
    // ★ 传输层失败同样要进流水：这是最需要看到现场的一类
    await reqLogPush({
      id: logId, kind: 'transport', method: method, url: shortUrl(url),
      ms: Date.now() - t0, timeout: timeoutMs || 20000,
      errType: aborted ? 'TIMEOUT' : 'NETWORK', err: raw.slice(0, 160),
      hasCookie: !!(headers && headers.cookie), hasTok: hasTok,
      retry: !!isRetry,
    });
    const err = new Error(
      aborted
        ? ('请求超时（' + Math.round((timeoutMs || 20000) / 1000) + 's 内无响应）')
        : (/failed to fetch|networkerror|load failed/i.test(raw) ? ('网络请求失败：' + raw) : raw)
    );
    err.isNetError = true;
    err.isTimeout = aborted;
    err.rawError = raw;
    throw err;
  }
  let text = '';
  try {
    text = await resp.text();
  } catch (e) {
    await reqLogPush({
      id: logId, kind: 'read-body', method: method, url: shortUrl(url),
      ms: Date.now() - t0, status: resp.status,
      err: String((e && e.message) || e).slice(0, 160),
    });
    throw e;
  }
  const h = {};
  ['location', 'content-type'].forEach((k) => { const v = resp.headers.get(k); if (v) h[k] = v; });
  let setCookies = '';
  try {
    if (typeof resp.headers.getSetCookie === 'function') {
      const gs = resp.headers.getSetCookie();
      if (gs && gs.length) setCookies = gs.map((x) => x.split(';')[0]).join('; ');
    }
    if (!setCookies) {
      const sc = resp.headers.get('set-cookie');
      if (sc) setCookies = sc.split(/,(?=[^;]+=)/).map((x) => x.split(';')[0]).join('; ');
    }
  } catch (e) { /* ignore */ }
  // ★ 顺手把响应里下发的 u_sso_token 收进令牌池（业务请求 -> 拿到令牌 -> 后续请求带上）
  let absorbed = false;
  try {
    const tok = getCookieVal(setCookies, 'u_sso_token');
    if (tok) { await ssoSave(tok); absorbed = true; }
  } catch (e) { /* ignore */ }
  // ★★ 2026-09-15 第八轮：除了令牌，**所有会话类 cookie 都要吸收**。
  //   `u_sso_token` 单独存在是**不够的** —— 必须连同 `p_50`、`u_json` 一起才被服务端认。
  //   老代码只挑一个键存，于是必需项永远攒不齐，业务请求一律被判「未登录」。
  let jarAdded = [];
  try { jarAdded = await jarAbsorb(setCookies); } catch (e) { /* ignore */ }
  // ★★ 请求流水：成功的请求也要记 —— 排查时最需要的恰恰是
  //   "到底发出去了什么、服务端回了什么"，而不是只看失败。
  await reqLogPush({
    id: logId, kind: 'done', method: method, url: shortUrl(url),
    ms: Date.now() - t0, status: resp.status,
    setCookieKeys: setCookies.split(';').map((x) => x.split('=')[0].trim()).filter(Boolean).join(','),
    absorbedTok: absorbed,
    jarAdded: jarAdded.join(','),
    // ★★ 2026-09-15 第十二轮：**把实际发出去的 cookie 键名与长度亮出来**。
    //   这一轮用 16 组活体实验锁定了「未登录」的充要条件：
    //     · api.erp321.com 家族 在 **cookie 里没有 u_sso_token** 时回 `{"act":0,"code":-1,"msg":"未登录"}`（~33ms）
    //     · apiweb.erp321.com（搜索） 同样情况却回 `"token失效"`（act:1）
    //   → 真机那两条 39ms/84ms 的「未登录」**必然是 api.erp321.com 的接口且 cookie 缺 token**。
    //   以前流水只记 URL 与响应，看不到"到底带了什么 cookie"，所以迟迟定位不到。
    //   这里记键名 + 总长度（不含值，安全），下次直接看 reqCookieKeys 里有没有 u_sso_token。
    reqCookieKeys: String((headers && headers.cookie) || '').split(';').map((kv) => kv.split('=')[0].trim()).filter(Boolean).join(','),
    reqCookieLen: String((headers && headers.cookie) || '').length,
    hasTokHeader: !!(headers && headers.u_sso_token),
    // ★ 只留开头一小段：够看清是 JSON 业务码还是登录页 HTML，又不至于淹没手机屏幕
    body: String(text).replace(/\s+/g, ' ').slice(0, 180),
    len: text.length,
  });
  // ★★ 第十四轮：入库（ASP.NET aspx）回包带的是 **自定义头**，必须单独捞出来。
  //   漏了这一步，`looksLikeLoginRedirect` 就永远读不到 `Location`/`Content-Type`，
  //   于是「服务端把你弹去登录页」这种最典型的失效形态**完全看不见** ——
  //   真机报的「入库接口响应异常（HTTP 200）」就可能是这一类。
  //   ⚠ 键名一律小写存放，读取方两端都做 toLowerCase。
  try {
    if (resp.headers && typeof resp.headers.forEach === 'function') {
      resp.headers.forEach((v, k) => { if (k) h[String(k).toLowerCase()] = v; });
    }
  } catch (e) { /* ignore */ }
  return { status: resp.status, text, headers: h, setCookies, logId: logId, jarAdded: jarAdded };
}

async function jstPost(url, opts, bodyObj, rawFormStr) {
  const payload = rawFormStr || JSON.stringify(bodyObj);
  const headers = {
    'accept': 'application/json',
    'content-type': rawFormStr ? 'application/x-www-form-urlencoded; charset=UTF-8' : 'application/json; charset=utf-8',
    'u_sso_token': (opts && opts.ssoToken) || (await ssoLoad()) || '',
    'gwfp': 'jst-quicksync-tool',
    'Referer': 'https://src.erp321.com/',
    'Origin': 'https://src.erp321.com',
    'user-agent': UA_MOBILE,
  };
  if (opts && opts.cookie) headers.cookie = opts.cookie;
  // ★ 2026-09-14：允许调用方收紧超时。
  // ★ App 版：本地直连无 10s 平台限制，但保留参数以便按需调优（默认 20s）
  try { return await httpReq('POST', url, headers, payload, (opts && opts.timeoutMs) || 20000); }
  catch (e) {
    // ★★ 2026-09-15：重新包装时**必须把标志位带过去**。
    //   以前这里写 `throw new Error('请求失败: ' + e.message)` —— 一句话把 isAuthError /
    //   isNetError / isTimeout 全丢了，上层再也分不清"该重登"还是"该查网络"。
    const msg = '请求失败: ' + String((e && e.message) || e);
    const err = new Error(msg);
    if (e && e.isAuthError) err.isAuthError = true;
    if (e && e.isNetError) err.isNetError = true;
    if (e && e.isTimeout) err.isTimeout = true;
    err.rawError = (e && e.rawError) || msg;
    throw err;
  }
}

async function jstGet(url, opts) {
  const headers = { 'user-agent': UA_MOBILE };
  if (opts && opts.cookie) headers.cookie = opts.cookie;
  try { return await httpReq('GET', url, headers, null, 15000); }
  catch (e) {
    // ★ 同 jstPost：重新包装必须保留标志位。
    const err = new Error('请求失败: ' + String((e && e.message) || e));
    if (e && e.isAuthError) err.isAuthError = true;
    if (e && e.isNetError) err.isNetError = true;
    if (e && e.isTimeout) err.isTimeout = true;
    err.rawError = (e && e.rawError) || '';
    throw err;
  }
}

// ★ 登录身份：完全照抄 2026-09-04 真实浏览器 HAR（pf.erp321.com.har 里那次登录成功的请求）。
//   成功组合 = Edge/Windows UA + body 里的 j_d_3=REAL_JD + 无 suffix 字段。
//   固定成一套自洽身份，发码/验证两步一致。
const LOGIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36 Edg/152.0.0.0';

function loginHeaders(extra) {
  const h = {
    'accept': 'application/json, text/plain, */*',
    'content-type': 'application/json;charset=UTF-8',
    'origin': 'https://pf.erp321.com',
    'referer': 'https://pf.erp321.com/',
    'user-agent': LOGIN_UA,
  };
  if (extra) Object.assign(h, extra);
  return h;
}

async function loginHttpPost(url, payload, extraHeaders) {
  return httpReq('POST', url, loginHeaders(extraHeaders), JSON.stringify(payload), 20000);
}

async function fetchDeviceFingerprint() {
  const r = await httpReq('GET', 'https://pf.erp321.com/login.aspx', { 'user-agent': UA_MOBILE }, null, 10000);
  const got = {};
  (r.setCookies || '').split(';').forEach((kv) => {
    const i = kv.indexOf('=');
    if (i > 0) got[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  });
  return { j_d_3: got.j_d_3 || '', v_d_144: got.v_d_144 || '', raw: r.setCookies || '' };
}

function getCookieVal(cookieStr, key) {
  const m = String(cookieStr || '').match(new RegExp('(?:^|;\\s*)' + key + '=([^;]*)'));
  return m ? m[1] : '';
}

function cookieAccountName(cookieStr) {
  const n = getCookieVal(cookieStr, 'u_name');
  try { return n ? decodeURIComponent(n) : ''; } catch (e) { return n || ''; }
}

function makeAuthError(detail) {
  const e = new Error(detail || '登录态已失效');
  e.isAuthError = true;
  return e;
}

function makeWwwRecoveryError(detail) {
  const e = new Error(detail || '入库会话需要重新建立');
  e.needsWwwRecovery = true;
  return e;
}

function looksLikeLoginRedirect(status, text, headers) {
  if (status === 401 || status === 403) return true;
  const loc = (headers && (headers.location || headers.Location)) || '';
  if (/login|passport|sso/i.test(loc)) return true;
  const t = String(text || '');
  if (/token失效|登录失效|未登录|请登录|无效的|重新登录/.test(t) && t.length < 4000) return true;
  // ★★ 2026-09-15 补：erp321 会话过期时，业务接口会**直接吐登录页 HTML**（HTTP 200）。
  //   以前这段没覆盖，于是"登录态失效"被当成"响应不是 JSON" —— 一个纯技术错误文案，
  //   既不提示重登，也不会被识别成 AUTH_REQUIRED，用户只看到一句莫名其妙的报错。
  //   这属于**业务接口不该返回 HTML**：JSON 接口返回 HTML 只可能是被踢到登录页。
  if (t.length < 20000 && /^\s*<(!doctype|html|head)/i.test(t)) {
    if (/login|passport|sso|登录/i.test(t)) return true;
  }
  // ★★ 第十四轮延伸：业务接口回 HTML 但正文里没有 "login" 字样时，
  //   **一律按登录态失效处理**。理由：我们打的每一个业务接口（搜索 / 入库）都是
  //   JSON 契约，返回 HTML 本身就是「被挡在门外」——erp321 回登录页时，
  //   有时是纯 `<html><head><meta ...>` 的跳转壳，字面上根本不含 "login"。
  //   以前这种形态会掉进 `parseAspxResp` 的 `JSON.parse` 失败分支，
  //   对外吐「入库接口响应异常（HTTP 200）」—— 用户看到的正是这句。
  //   宁可判成"要重新登录"（有明确引导），也不要吐一句技术黑话。
  if (t.length < 20000 && /^\s*<(!doctype|html|head)/i.test(t)) return true;
  return false;
}

function parseJsonResp(status, text, headers) {
  if (looksLikeLoginRedirect(status, text, headers)) throw makeAuthError('erp321 登录态已失效');
  let j = null;
  try { j = JSON.parse(text); } catch (e) { j = null; }
  if (!j) throw new Error('响应不是 JSON（HTTP ' + status + '）');
  const code = j.code !== undefined ? j.code : j.Code;
  if (code !== undefined && code !== 0 && code !== 200 && code !== '0') {
    const msg = j.msg || j.message || j.Message || ('业务码 ' + code);
    if (/token|登录|未登录/i.test(String(msg))) throw makeAuthError(String(msg));
    throw new Error(String(msg));
  }
  return j;
}

function parseAspxResp(status, text, headers) {
  if (looksLikeLoginRedirect(status, text, headers)) throw makeAuthError('erp321 登录态已失效');
  let t = String(text || '').trim();
  const bar = t.indexOf('|');
  if (bar > 0 && /^\d+\|/.test(t)) t = t.slice(bar + 1);
  let j = null;
  try { j = JSON.parse(t); } catch (e) { j = null; }
  if (!j) {
    // ★ 入库接口返回 200 但内容不是 JSON，分两种：
    //   · 空 body / 协议错误串 → 旧站暂拒（WAF 或瞬时限流），提示稍后重试，不引导重登
    //   · 登录页 HTML / 明确的登录字样 → 会话失效，引导重登
    const frag = String(t).replace(/\s+/g, ' ').slice(0, 80);
    if (!t || /^\d+\|#|error/i.test(t)) {
      throw makeWwwRecoveryError('入库接口没有返回有效数据（HTTP 200），正在自动重建会话');
    }
    if (/登录|请登录|token|Exception/i.test(t)) {
      throw makeAuthError('登录态已失效（旧站会话过期）请到设置重新登录');
    }
    throw makeWwwRecoveryError('入库接口响应异常（HTTP ' + status + '）：' + frag);
  }
  const okFlag = j.IsSuccess !== undefined ? j.IsSuccess : j.isSuccess;
  if (okFlag === false) {
    const msg = j.ReturnValue || j.Message || j.ExceptionMessage || '入库接口返回失败';
    if (/token|登录|未登录/i.test(String(msg))) throw makeAuthError(String(msg));
    throw new Error(String(msg));
  }
  // ★★ 第十四轮：**把 datas 抽出来**（与上游 parseAspxResp 对齐）。
  //   ASP.NET 回包有两层：外层 {IsSuccess, ReturnValue}，而 ReturnValue **可能还是个 JSON 字符串**，
  //   真正的行数据在里面 `datas`（或 `dp.datas`）里。以前只 return 外层 j，
  //   调用方去读 `j.ReturnValue.rows` —— 那套字段名根本不存在，永远拿不到行。
  let inner = j.ReturnValue;
  if (typeof inner === 'string') { try { inner = JSON.parse(inner); } catch (e) { /* ignore */ } }
  const datas = (inner && (inner.datas || (inner.dp && inner.dp.datas))) || [];
  return { raw: j, datas: Array.isArray(datas) ? datas : [] };
}

// ---------- 端点工厂 ----------
function enc(v) { return encodeURIComponent(String(v == null ? '' : v)); }

const J = {
  skuPageList: (c) => 'https://apiweb.erp321.com/webapi/ItemApi/ItemSku/GetPageListV2?__from=web_component&owner_co_id=' + enc(c.owner_co_id) + '&authorize_co_id=' + enc(c.authorize_co_id),
  userOpSetting: (c) => 'https://api.erp321.com/erp/webapi/UserApi/UserProfileSetting/GetUserPageOperationSetting?owner_co_id=' + enc(c.owner_co_id) + '&authorize_co_id=' + enc(c.authorize_co_id),
  syncLock: (c) => 'https://api.erp321.com/erp-tcp/webapi/ItemApi/ItemInventory/SycnInventoryUltimateLockV2?owner_co_id=' + enc(c.owner_co_id) + '&authorize_co_id=' + enc(c.authorize_co_id),
  disabledIds: (c) => 'https://api.erp321.com/erp/webapi/ItemApi/ItemSku/GetDisabledCombineSkuIds?owner_co_id=' + enc(c.owner_co_id) + '&authorize_co_id=' + enc(c.authorize_co_id),
  enableIds: (c) => 'https://api.erp321.com/erp/webapi/ItemApi/ItemSku/GetEnableCombineSkuIds?owner_co_id=' + enc(c.owner_co_id) + '&authorize_co_id=' + enc(c.authorize_co_id),
  stockEnable: (c) => 'https://api.erp321.com/erp/webapi/ItemApi/ItemSku/StockEnablesV2?owner_co_id=' + enc(c.owner_co_id) + '&authorize_co_id=' + enc(c.authorize_co_id),
  stockDisable: (c) => 'https://api.erp321.com/erp/webapi/ItemApi/ItemSku/StockDisabledsV2?owner_co_id=' + enc(c.owner_co_id) + '&authorize_co_id=' + enc(c.authorize_co_id),
  getShops: (c) => 'https://api.erp321.com/erp/webapi/ItemApi/CompanyInfo/GetShops?owner_co_id=' + enc(c.owner_co_id) + '&authorize_co_id=' + enc(c.authorize_co_id),
  purchaseList: () => 'https://www.erp321.com/app/scm/purchasein/purchasein.aspx?_c=jst-epaas&epaas=true&ts___=' + Date.now() + '&am___=LoadDataToJSON',
  purchaseDetail: (c, ioId) => 'https://www.erp321.com/app/scm/purchasein/purchaseinitem.aspx?io_id=' + enc(ioId) + '&wms_co_id=' + enc(c.coid) + '&_m=true&tpwAllCompany=0&IsArchive=false&owner_co_id=' + enc(c.owner_co_id) + '&authorize_co_id=' + enc(c.authorize_co_id) + '&_c=jst-epaas&epaas=true&ts___=' + Date.now() + '&am___=LoadDataToJSON',
};

function shell(c, extra) { return Object.assign({ ip: '', uid: c.uid || '', coid: c.coid || '' }, extra); }
function idsWrap(skuIds) { return (skuIds || []).map((s) => ({ sku_id: String(s) })); }
function syncData(c, skuIds, shopIds) {
  return {
    data: {
      skuIds: idsWrap(skuIds).map((x) => x.sku_id),
      shopIds: (shopIds || []).map((x) => Number(x)),
      isIgnoreCheckItemSkuSyncStockSetting: !!c.isIgnoreCheckItemSkuSyncStockSetting,
      ignore: !!c.ignore,
      noInventorySyncZero: !!c.noInventorySyncZero,
      filterType: Number(c.filterType || 1),
    },
  };
}
function fsData(c, skuIds) {
  return {
    data: {
      skuIds: idsWrap(skuIds),
      isIgnoreCheckItemSkuSyncStockSetting: !!c.isIgnoreCheckItemSkuSyncStockSetting,
    },
  };
}

const QUERY_FLDS = ['pic', 'i_id', 'name', 'properties_value', 'orderable', 'sku_id', 'short_name', 'sale_price', 'remark', 'sku_code', 'pic_big'];

// ---------- 并发 / 截止 ----------
async function mapLimit(items, limit, fn) {
  const arr = items || [];
  const out = new Array(arr.length);
  let i = 0;
  const workers = [];
  const n = Math.max(1, Math.min(limit || 1, arr.length || 1));
  for (let w = 0; w < n; w++) {
    workers.push((async () => {
      while (true) {
        const idx = i++;
        if (idx >= arr.length) return;
        try { out[idx] = await fn(arr[idx], idx); }
        catch (e) { out[idx] = { __err: String((e && e.message) || e) }; }
      }
    })());
  }
  await Promise.all(workers);
  return out;
}

function settleByDeadline(promises, ms) {
  // ★★ 2026-09-15：错误对象必须**带出 isAuthError**，不能只压成字符串。
  //   以前这里写成 `{__err: String(e.message)}`，把"这是鉴权失效"这个结构化信息
  //   在通往调用方的路上就丢了 —— 于是上层只能靠正则猜文案，猜不中就误判成普通错误。
  //   现在统一带 errText + isAuth 两个字段。
  const wrap = (e) => ({
    __err: String((e && e.message) || e),
    isAuth: !!(e && e.isAuthError),
    // ★ 2026-09-15：同样要带出"这是传输层失败"的标志 —— 网络失败和鉴权失败
    //   的处置方式完全不同（前者重试/查网络，后者重登），不能混为一谈。
    isNet: !!(e && e.isNetError),
  });
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; resolve({ timeout: true }); } }, ms);
    Promise.all(promises.map((p) => Promise.resolve(p).catch(wrap)))
      .then((list) => { if (!done) { done = true; clearTimeout(timer); resolve({ timeout: false, list }); } });
  });
}

// ★ App 版：本地直连延迟预计 80~250ms（原跨境 1100~1700ms），
//   平台 10s 硬限已不存在 → 整体截止放宽，给慢网络留足余量。
//   单次调用 20s（与默认一致），整批截止 45s。
const SEARCH_DEADLINE_MS = 45000;
const SEARCH_CALL_TIMEOUT_MS = 20000;
const LINK_CONCURRENCY = 8;

// ---------- 配置 ----------
const DEFAULTCFG = {
  uid: '', coid: '', owner_co_id: '', authorize_co_id: '',
  shops: [],
  ignore: false,
  noInventorySyncZero: false,
  isIgnoreCheckItemSkuSyncStockSetting: false,
  filterType: 1,
  pageSize: 200,
  lowStockThr: 5,   // 库存 ≤ 此值预警标红（低库存预警阈值，可在设置页调整）
  mockMode: false,
};
function pickConfig(raw) {
  const c = Object.assign({}, DEFAULTCFG, raw || {});
  c.uid = String(c.uid || '').trim();
  c.coid = String(c.coid || '').trim();
  c.owner_co_id = String(c.owner_co_id || c.coid || '').trim();
  c.authorize_co_id = String(c.authorize_co_id || c.coid || '').trim();
  c.pageSize = Number(c.pageSize) || 200;
  c.filterType = Number(c.filterType) || 1;
  c.lowStockThr = Number(c.lowStockThr) >= 1 ? Number(c.lowStockThr) : 5;
  c.shops = Array.isArray(c.shops) ? c.shops : [];
  return c;
}
async function getConfig() {
  const raw = await kvGet('cfg');
  let j = null; try { j = raw ? JSON.parse(raw) : null; } catch (e) { j = null; }
  return pickConfig(j);
}
async function setConfig(patch) {
  const cur = await getConfig();
  const next = pickConfig(Object.assign({}, cur, patch || {}));
  await kvPut('cfg', JSON.stringify(next));
  return next;
}

// ---------- 会话（单机版：只有本机个人登录态，无共享广播） ----------
const LOCAL_DEVICE = 'local-device';

async function getSession(tok) {
  if (!tok) return null;
  const raw = await kvGet('s:' + tok);
  if (!raw) return null;
  let s;
  try { s = JSON.parse(raw); } catch (e) { return null; }
  if (s.expiresAt && s.expiresAt < Date.now()) { await kvDel('s:' + tok); return null; }
  return s;
}
async function setSession(tok, s) { if (!tok) return null; await kvPut('s:' + tok, JSON.stringify(s)); return s; }
async function clearSession(tok) { if (tok) await kvDel('s:' + tok); }

// 入库自愈拿到的新 Cookie 必须落回会话。否则下一次查询仍会从旧会话里
// 取出已经失效的 ASP.NET_SessionId，表现为“刚刚恢复过，过一会又 HTTP 200”。
async function persistWwwSession(tok, cookie) {
  if (!tok || !cookie) return null;
  const s = await getSession(tok);
  if (!s) return null;
  s.cookie = String(cookie);
  const ids = parseCookieIds(s.cookie);
  if (ids.coid) s.coid = ids.coid;
  s.wwwSessionAt = Date.now();
  await setSession(tok, s);
  return s;
}

// 会话是否完整可用。
// ★ 实测：登录响应里**没有 u_id**（只有 u_cid + u_co_id），而所有业务 URL 用的都是
//   owner_co_id / authorize_co_id —— 所以 **coid 有值就可用**，uid 只是展示位。
function personalUsable(s) {
  if (!s || !s.cookie) return false;
  const ids = parseCookieIds(s.cookie);
  return !!ids.coid;
}

// 单机版：只有一个登录态来源，不再有 gsess 共享登录 / FALLBACK_COOKIE 兜底
async function resolveSession(tok) {
  const own = await getSession(tok || LOCAL_DEVICE);
  if (personalUsable(own)) return Object.assign({ source: 'personal' }, own);
  return null;
}

async function getUserData(tok) {
  const raw = await kvGet('u:' + tok);
  if (!raw) return { history: [], shopMap: {} };
  try { const j = JSON.parse(raw); return { history: j.history || [], shopMap: j.shopMap || {} }; }
  catch (e) { return { history: [], shopMap: {} }; }
}
async function putUserData(tok, d) { await kvPut('u:' + tok, JSON.stringify(d)); }
async function getShopMap(tok) { const u = await getUserData(tok); return (u && u.shopMap) || {}; }
async function rememberShopsForItem(tok, keyword, shopIds) {
  if (!tok || !keyword || !(shopIds || []).length) return;
  const u = await getUserData(tok);
  const key = String(keyword).trim().toLowerCase();
  u.shopMap = u.shopMap || {};
  const set = new Set((u.shopMap[key] || []).map(String));
  (shopIds || []).forEach((x) => set.add(String(x)));
  u.shopMap[key] = Array.from(set);
  await putUserData(tok, u);
}
async function getDeviceHistory(tok) { const u = await getUserData(tok); return (u && u.history) || []; }
async function addDeviceHistory(tok, h) {
  const u = await getUserData(tok);
  u.history = u.history || [];
  u.history.unshift(h);
  if (u.history.length > 200) u.history = u.history.slice(0, 200);
  await putUserData(tok, u);
  return u.history;
}
async function clearDeviceHistory(tok) {
  const u = await getUserData(tok);
  u.history = [];
  await putUserData(tok, u);
}

// 短信发码冷却记录
async function smsGet(phone) {
  const raw = await kvGet('m:' + phone);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}
async function smsSet(phone, rec) { await kvPut('m:' + phone, JSON.stringify(rec)); }

// ★ 登录成功响应里可能藏着 u_id / u_co_id 的若干位置，全部捞一遍（按优先级）。
//   注意：只认 cookie 键名（u_ 前缀 / isLogin），不认 uid、coid、uName 这类普通业务字段，
//   避免把非 cookie 值（如 uid=18213826）混进 cookie 串。
//
//   ★★ 2026-09-15 实测修正（有诊断实证，别再改回去）★★
//   发码/SendVerificationV2 与验证/VerificationV2 的真实响应形状是：
//     { "code":0, "act":0, "msg":null,
//       "data": { "isRemoveCookies":false, "cookie":null, "mobile":"176****3419",
//                 "safeLevel":2, "isBinding":true, "isTPWS":2 },
//       "cookie": { "u_cid":"...", "u_co_id":"10541341", "u_co_name":"%e9%95%bf..." }   ← ★ 在根级！
//       "requestId": "..." }
//   两个坑：
//     ① 会话 cookie 在 **根级 cookie**，不在 data.cookie（data.cookie 恒为 null）；
//     ② **响应里没有 u_id**，字段是 u_cid（公司内部 id）。
//        → 所以应用 coid 顶替「uid」的位置（owner/authorize 用 coid，uid 仅作展示）；
//        → u_sso_token 不在登录响应里，是**后续请求自己带的响应头**，由 httpReq 统一吸收（见 httpReq 的 tokenOut）。
const COOKIE_KEY_RE = /^(u_|isLogin$)/;
function collectCookieSources(j) {
  const out = {};
  // allKeys=true 表示"这是服务端明确给出的 cookie 对象，全键接收"；
  // 兜底位置（业务数据平铺）仍走 COOKIE_KEY_RE 白名单，防止把 uid/coid 等业务字段混进来。
  const take = (obj, allKeys) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    Object.keys(obj).forEach((k) => {
      const v = obj[k];
      if (v === undefined || v === null || v === '') return;
      if (typeof v === 'object') return;
      if (!allKeys && !COOKIE_KEY_RE.test(k)) return;
      if (out[k] === undefined) out[k] = String(v);
    });
  };
  // 根级 cookie 最优先（实测就是这里）
  // ★★ 2026-09-15 第十轮修正（重大）：根级 cookie **必须全键接收**。
  //   以前这里也套 COOKIE_KEY_RE=/^(u_|isLogin$)/ —— 而 `p_50`/`u_json`
  //   都不带 u_ 前缀，登录响应里就算带了也会在这里被直接丢掉，
  //   鉴权三件套（u_sso_token + p_50 + u_json）永远凑不齐 → 业务请求全被回「未登录」。
  //   诊断报文 400 字截断曾让人误以为"登录响应里没有这些键"——那是截断假象，
  //   真实形状以 rootCookieKeys 诊断为准，代码必须按"全收"处理。
  if (j && typeof j.cookie === 'object' && j.cookie) take(j.cookie, true);
  const d = (j && j.data) || null;
  // data.cookie / data.data.cookie 同样是明确的 cookie 对象，全收（当前实测恒 null，留作兜底）
  if (d && typeof d.cookie === 'object' && d.cookie) take(d.cookie, true);
  if (d && d.data && typeof d.data.cookie === 'object' && d.data.cookie) take(d.data.cookie, true);
  if (d && d.data && typeof d.data === 'object') take(d.data);
  take(d);
  take(j);
  return out;
}

// ---------- 诊断留痕 ----------
const DIAG_MAX = 20;
async function diagPush(entry) {
  let list = [];
  try { list = JSON.parse(await kvGet('diag:sms') || '[]'); } catch (e) { list = []; }
  list.unshift(Object.assign({ t: Date.now() }, entry));
  if (list.length > DIAG_MAX) list = list.slice(0, DIAG_MAX);
  await kvPut('diag:sms', JSON.stringify(list));
}
async function diagList() {
  try { return JSON.parse(await kvGet('diag:sms') || '[]'); } catch (e) { return []; }
}

// ---------- ★★ 请求流水日志（2026-09-15 第八轮）----------
// 用户原话：「建议加一个日志 好让我发给你找错误」。
//
// 为什么需要它：`diag:sms` 只记「登录链路」的几步（send/verify/verify-shape），
// 查询链路上**任何一层失败都可能什么都不留** —— requireSession 提前 return、
// 全路未全败、deadline 超时、甚至 app.js 的 .catch 吞掉的异常，都是黑盒。
// 于是每次排查都只能靠猜。
//
// 这个日志的契约：**只要有一次 outbound 请求，就有一条记录**，
// 不管是成功、超时、还是连接层直接被拒。它记的是"发生了什么"，
// 不参与任何业务判定（写失败也绝不影响主流程）。
const REQ_MAX = 40;
function shortUrl(u) {
  // 只留 path + query，把域名和超长参数值裁掉，方便手机上看
  try {
    const s = String(u);
    const i = s.indexOf('?');
    const pathPart = i >= 0 ? s.slice(0, i) : s;
    const q = i >= 0 ? s.slice(i + 1) : '';
    const keep = [];
    q.split('&').forEach((kv) => {
      if (!kv) return;
      const k = kv.split('=')[0];
      const v = kv.slice(k.length + 1);
      // 只保留结构信息：短参数留值，长参数只留长度
      keep.push(k + '=' + (v.length <= 24 ? v : '[len' + v.length + ']'));
    });
    const tail = pathPart.slice(-40);
    return tail + (keep.length ? '?' + keep.join('&') : '');
  } catch (e) { return String(u).slice(0, 120); }
}
async function reqLogPush(entry) {
  try {
    let list = [];
    try { list = JSON.parse(await kvGet('req:log') || '[]'); } catch (e) { list = []; }
    list.unshift(Object.assign({ t: Date.now() }, entry));
    if (list.length > REQ_MAX) list = list.slice(0, REQ_MAX);
    await kvPut('req:log', JSON.stringify(list));
  } catch (e) { /* ★ 日志本身绝不能影响主流程 */ }
}
async function reqLogList() {
  try { return JSON.parse(await kvGet('req:log') || '[]'); } catch (e) { return []; }
}

// 给每次「用户动作」编号，把同一动作下的多路请求串起来看
let REQ_SEQ = 0;
function nextReqId(tag) { REQ_SEQ += 1; return (tag || 'r') + '#' + REQ_SEQ; }

// ---------- 登录 ----------
const LOGIN_API = 'https://api.erp321.com/usercenter/AuthApi/WebLogin/';
const REAL_JD = 'WGZ4MQZEFTJ2T4OTCHPIVCVNBUVVLN33U3RU2BPIYVJX3AD5UM7J6WU7EOXA7BPVAN6HTXB526JC6GNOALLNOLWK2Y';

function padTs13(ts) { let s = String(ts); while (s.length < 13) s = '0' + s; return s; }
function randHex32() { let r = ''; for (let i = 0; i < 32; i++) r += '0123456789abcdef'.charAt(Math.floor(Math.random() * 16)); return r; }
function vdEncrypt(tsPart, hex) {
  const p = String(tsPart); const h = String(hex || '');
  if (!p || h.length !== 32) return p + '_' + h;
  let a = 0; for (let i = 0; i < p.length; i++) a += parseInt(p[i], 10);
  a %= 32; let s = a;
  for (let i = 0; i < h.length; i++) if (i !== a) s += parseInt(h[i], 16);
  return p + '_' + h.substring(0, a) + (s % 16).toString(16) + h.substring(a + 1);
}
function genVd() { return vdEncrypt(padTs13(Date.now()), randHex32()); }

function parseCookieIds(cookie) {
  return { uid: getCookieVal(cookie, 'u_id'), coid: getCookieVal(cookie, 'u_co_id'), cid: getCookieVal(cookie, 'u_cid') };
}

const PROBE_UA = UA_MOBILE;

// 只读探针：拿 cookie 打一次 SKU 查询，验证登录态真实可用
async function verifyErpCookie(cookie) {
  const ids = parseCookieIds(cookie);
  const coid = ids.coid || '';
  if (!coid) return { ok: false, error: 'Cookie 里缺少 u_co_id，请复制完整 Cookie' };
  const url = 'https://apiweb.erp321.com/webapi/ItemApi/ItemSku/GetPageListV2?__from=web_component&owner_co_id=' + coid + '&authorize_co_id=' + coid;
  // ★ 第十一轮：body 结构同 apiGetSkuPageList —— 必须用 page.currentPage + 逐字段赋值，
  //   旧写法 `{data:{pageNumber,pageSize,queryFlds,filters}}` 服务端不认（会回"未登录"）。
  const payload = {
    ip: '', uid: ids.uid || coid, coid: coid,
    page: { currentPage: 1, pageSize: 1, pageAction: 1 },
    data: { sku_type: 1, queryFlds: ['sku_id'], orderBy: '', enabled: '1', c_id: '', name: '', i_id: '', remark: '', sku_id: '' },
  };
  const headers = {
    'accept': 'application/json',
    'content-type': 'application/json; charset=utf-8',
    'u_sso_token': getCookieVal(cookie, 'u_sso_token') || '',
    'Referer': 'https://src.erp321.com/',
    'Origin': 'https://src.erp321.com',
    'user-agent': PROBE_UA,
    'cookie': cookie,
  };
  try {
    const r = await httpReq('POST', url, headers, JSON.stringify(payload), 20000);
    const t = String(r.text || '');
    if (r.status === 401 || r.status === 403 || /token失效|登录失效|未登录|请登录|无效/.test(t)) {
      return { ok: false, error: '登录态无效或已过期' };
    }
    let j = null; try { j = JSON.parse(t); } catch (e) { j = null; }
    if (!j) return { ok: false, error: '校验响应异常（HTTP ' + r.status + '）' };
    const code = j.code !== undefined ? j.code : j.Code;
    if (code !== undefined && code !== 0 && code !== 200 && code !== '0') {
      const msg = j.msg || j.message || ('业务码 ' + code);
      return { ok: false, error: String(msg) };
    }
    return { ok: true, uid: ids.uid, coid: ids.coid, account: cookieAccountName(cookie) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// 绑定 Cookie（单机版：校验通过后只写本机）
// ★ 2026-09-15：按用户要求**下线**「粘贴 Cookie」登录方式，只保留短信验证码登录。
//   路由 /api/auth/bind-cookie 保留但恒返回失败，前端对应 tab 也已移除 —— 双保险。
//   注意：verifyErpCookie 仍保留（探针在别处有用），不要一起删。
async function bindCookie() {
  return { ok: false, error: '本版本已改为只用手机号验证码登录，请切换到「短信验证码」', code: 'SMS_ONLY' };
}

// 发送短信验证码
async function sendLoginCode({ phone, eid, ua }) {
  const ph = String(phone || '').trim();
  if (!/^1\d{10}$/.test(ph)) return { ok: false, error: '请输入正确的 11 位手机号' };
  const rec = await smsGet(ph);
  if (rec && rec.sentAt && Date.now() - rec.sentAt < 60000) {
    const left = Math.ceil((60000 - (Date.now() - rec.sentAt)) / 1000);
    return { ok: false, error: '请求过于频繁，请 ' + left + ' 秒后再试' };
  }
  // j_d_3：优先用前端采到的真实 eid，否则用常量；
  // 实测 eid 非必填，但保留以贴合真实浏览器行为
  const jd = (eid && String(eid).length >= 32) ? String(eid) : REAL_JD;
  const realUa = (ua && String(ua).length > 20) ? String(ua) : UA_MOBILE;
  const payload = { data: { mobile: ph } };
  let r = null;
  try {
    r = await loginHttpPost(LOGIN_API + 'SendVerificationV2', payload, { 'user-agent': LOGIN_UA });
  } catch (e) {
    await diagPush({ step: 'send', phone: ph, err: String((e && e.message) || e) });
    return { ok: false, error: '发送失败：' + String((e && e.message) || e) };
  }
  let j = null; try { j = JSON.parse(r.text); } catch (e) { j = null; }
  const code = j && j.code !== undefined ? j.code : -1;
  const jar = r.setCookies || '';
  const d = (j && j.data) || {};
  // ★ cid 的正确来源是响应体（与线上版一致，多路兜底）。
  // 不要去 Set-Cookie 里找 —— 那里只有 WAF 的 acw_tc，永远拿不到 cid。
  const cid = d.cid || d.cId || d.id || (j && (j.cid || j.cId)) || '';
  await diagPush({ step: 'send', phone: ph, http: r.status, bizCode: code, msg: (j && (j.msg || j.message)) || '', cid: cid, cidSrc: (d.cid ? 'data.cid' : d.cId ? 'data.cId' : d.id ? 'data.id' : j && j.cid ? 'root.cid' : j && j.cId ? 'root.cId' : 'NONE'), jarShort: jar.slice(0, 120), raw: String(r.text).slice(0, 400) });
  if (code !== 0 && code !== 200) {
    const msg = (j && (j.msg || j.message)) || ('发送失败（业务码 ' + code + '）');
    return { ok: false, error: String(msg), debug: { code: code } };
  }
  if (!cid) {
    // 发码成功但拿不到 cid —— 必须显式报错，否则验证阶段会莫名其妙提示"请先获取验证码"
    return { ok: false, error: '验证码已发送但未取到会话标识（cid），请把本次诊断记录反馈给开发者', debug: { cidSource: 'NONE', respKeys: j ? Object.keys(j).join(',') : '', dataKeys: d ? Object.keys(d).join(',') : '' } };
  }
  await smsSet(ph, { sentAt: Date.now(), cid: cid, jar: jar, ua: LOGIN_UA, jd: jd });
  return { ok: true, msg: '验证码已发送', cid: cid };
}

// 验证码登录
async function loginBySms({ deviceToken, phone, code }) {
  const tok = deviceToken || LOCAL_DEVICE;
  const ph = String(phone || '').trim();
  const vc = String(code || '').trim();
  if (!ph || !vc) return { ok: false, error: '请填写手机号和验证码' };
  const rec = await smsGet(ph);
  if (!rec) return { ok: false, error: '请先获取验证码' };
  if (!rec.cid) return { ok: false, error: '本条验证码缺少会话标识（cid），请重新点击「获取验证码」' };
  const payload = { data: { mobile: ph, verificationCode: vc, cid: rec.cid, j_d_3: rec.jd || REAL_JD, v_d_144: genVd() } };
  // ★ 绝不传 suffix！带上它服务端必定拒绝（历史所有登录失败的根因）
  // ★★ 2026-09-15 第十轮（时序修正）：清池必须发生在验证请求**之前**。
  //   R5/R9 把 `ssoClear()`/`jarClear()` 放在"业务码校验通过之后"，有个致命时序漏洞：
  //   httpReqOnce 在**每一次响应**到达时都会把 Set-Cookie 吸收进池子 ——
  //   包括这次验证响应自己下发的 u_sso_token / p_50 / u_json。
  //   清池放在后面 = 刚吸收的会话 cookie 立刻被抹掉；
  //   而后续所有业务响应都是「未登录」拒绝，**被拒的响应永远不会补发这些 cookie**
  //   → 池子永远空 → 这正是第九轮修复上线后「cookie池键: 空」的直接原因。
  //   提前清掉旧会话残留，本次登录自己吸收的项才能存活。
  await ssoClear();
  await jarClear();
  let r = null;
  try {
    r = await loginHttpPost(LOGIN_API + 'VerificationV2', payload, { 'user-agent': LOGIN_UA, cookie: rec.jar || '' });
  } catch (e) {
    await diagPush({ step: 'verify', phone: ph, err: String((e && e.message) || e) });
    return { ok: false, error: '验证失败：' + String((e && e.message) || e) };
  }
  let j = null; try { j = JSON.parse(r.text); } catch (e) { j = null; }
  const biz = j && j.code !== undefined ? j.code : -1;
  // ★ 把验证响应的 Set-Cookie 原文也留痕 —— 这是唯一能看到"服务端到底设了哪些 cookie"的窗口
  await diagPush({
    step: 'verify', phone: ph, http: r.status, bizCode: biz, msg: (j && (j.msg || j.message)) || '',
    gotCookie: String(r.setCookies || '').slice(0, 200),
    jarKeys: String(r.setCookies || '').split(';').map((x) => x.split('=')[0].trim()).filter(Boolean).join(','),
    rootCookieKeys: j && j.cookie && typeof j.cookie === 'object' ? Object.keys(j.cookie).join(',') : '',
    dataCookieKeys: j && j.data && j.data.cookie && typeof j.data.cookie === 'object' ? Object.keys(j.data.cookie).join(',') : '',
    raw: String(r.text).slice(0, 400),
  });
  if (biz !== 0 && biz !== 200) {
    // ★ 第十轮：失败尝试在往返中吸收到的 cookie 属于**失败会话**，同样清掉，
    //   防止污染下一次重试（失败响应也可能下发少量 u_* 项）。
    await ssoClear();
    await jarClear();
    const msg = (j && (j.msg || j.message)) || '验证码错误或已失效';
    return { ok: false, error: String(msg), debug: { code: biz } };
  }
  // ★ 旧会话残留的清空已提前到验证请求之前（见上方第十轮注释）——
  //   这里不再清，否则会把本次验证响应自己下发的会话 cookie 一并抹掉。
  // ★ 拼会话 cookie：Set-Cookie（可能有） + 响应体根级 cookie（实测在这里） + 其它兜底位置
  let cookieStr = r.setCookies || '';
  const bodyCookie = collectCookieSources(j);
  // ★★ 2026-09-15 第十轮：**废除硬编码 10 键白名单**。
  //   那份名单（u_id/u_co_id/.../isLogin）里没有 `p_50`/`u_json` ——
  //   就算登录响应把它们送到了手边，也会在这里被丢弃。
  //   collectCookieSources 已经按"位置"做过安全过滤（根级/cookie 对象全收、
  //   业务数据平铺只认 u_*/isLogin），这里把**它产出的所有键**全部并入即可。
  const have = {};
  cookieStr.split(';').forEach((kv) => { const i = kv.indexOf('='); if (i > 0) have[kv.slice(0, i).trim()] = true; });
  Object.keys(bodyCookie).forEach((k) => {
    const v = bodyCookie[k];
    if (v !== undefined && v !== null && String(v) !== '' && !have[k]) {
      cookieStr += (cookieStr && !/;\s*$/.test(cookieStr) ? '; ' : '') + k + '=' + String(v);
      have[k] = true;
    }
  });
  // ★ 把 sso 令牌池里的 u_sso_token 并进来。
  //   第十轮起池子在验证请求**之前**清空，所以这里读到的只可能是**本次验证响应**
  //   自己 Set-Cookie 下发的令牌 —— 属于新会话，放心用。
  const ssoTok = await ssoLoad();
  if (ssoTok && !have['u_sso_token']) {
    cookieStr += (cookieStr && !/;\s*$/.test(cookieStr) ? '; ' : '') + 'u_sso_token=' + ssoTok;
    have['u_sso_token'] = true;
  }
  const ids = parseCookieIds(cookieStr);
  // ★ 实测：登录响应里没有 u_id，公司维度靠 u_co_id（应用时以 coid 顶替 uid 的位置）。
  //   所以唯一硬性条件是 coid —— 后端所有查询 URL 用的都是 owner_co_id / authorize_co_id。
  const effUid = ids.uid || ids.coid;
  if (!ids.coid) {
    await diagPush({
      step: 'verify-shape', phone: ph, cookieKeys: Object.keys(bodyCookie).join(','),
      missing: 'u_co_id',
      respKeys: j ? Object.keys(j).join(',') : '',
      dataKeys: j && j.data ? Object.keys(j.data).join(',') : '',
      dataDataKeys: j && j.data && j.data.data ? Object.keys(j.data.data).join(',') : '',
      gotCookie: String(r.setCookies || '').slice(0, 200),
      raw: String(r.text).slice(0, 300),
    });
    return { ok: false, error: '登录成功，但会话里没拿到公司标识（u_co_id），无法查询。请到「设置 → 登录诊断」把最近记录发给开发者', debug: { missing: 'u_co_id' } };
  }
  // ★★ 2026-09-15 第十轮：**登录后 bootstrap —— 第二个 cookie 来源**。
  //   老网页版登录后浏览器会跟着加载 ERP 入口页，服务端趁机用 Set-Cookie 把
  //   `p_50`/`u_json` 等会话项补齐；App 里没有这个自然往返，这里手动补一次：
  //   带着新会话 cookie 打一次已鉴权接口，httpReqOnce 会把响应的 Set-Cookie
  //   自动吸收进 cookie 池。best-effort：失败只记诊断，绝不影响登录结果。
  // ★★★ 2026-09-15 第十一轮修正：**改用 apiweb.erp321.com**。
  //   第十轮打的是 `https://www.erp321.com/` —— 真机实测该域名**全部 `Failed to fetch`**
  //   （页面类域名不返回 CORS 头，WebView 从 `https://localhost` 跨源 fetch 必被拦），
  //   所以第十轮的"第二个 cookie 来源"从未走通过（诊断 `cookie池键: 空` 即证据）。
  //   apiweb/api 是 API 域名，**返回 CORS 头、真机可达**（登录、搜索都走它们），
  //   同样会回 Set-Cookie，因此换成它们才能真正拿到增益。
  try {
    // ★ 用 httpReqOnce（单次尝试，不重试）：bootstrap 是 best-effort 的第二来源，
    //   网络真断时重试也救不了，反而会把登录拖长一倍。
    // ★★ 防挂起竞速：绝不能直接 await 请求结果 —— 单测环境里假 fetch 不响应
    //   abort 信号，一个永不 resolve 的 pending promise 会让事件循环清空、
    //   node 静默退出（exit 0、零输出，实测踩到）；真机上入口页卡死同样会把
    //   登录流程挂住。这里最多等 8 秒，超时就跳过（不影响登录结果）。
    let br = null;
    const bootTargets = [
      'https://apiweb.erp321.com/webapi/ItemApi/CompanyInfo/GetShops?owner_co_id=' + enc(ids.coid) + '&authorize_co_id=' + enc(ids.coid),
      'https://api.erp321.com/erp/webapi/ItemApi/CompanyInfo/GetShops?owner_co_id=' + enc(ids.coid) + '&authorize_co_id=' + enc(ids.coid),
    ];
    // ★ 第十五轮修复：GetShops 是 POST 接口（见 apiGetShops 的 jstPost），
    //   此前用 GET 打恒 405 → bootstrap 从未成功 → cookie 池永远空、
    //   服务端下发的会话项（p_50/u_json 等）从没补全过。改为与 apiGetShops 同款 POST。
    const bootBody = JSON.stringify({ ip: '', uid: String(effUid || ids.coid || ''), coid: String(ids.coid || ''), page: {}, data: { isFilterBindUser: true, isIncludeVirtual: false } });
    const bootHeaders = {
      'accept': 'application/json, text/plain, */*',
      'content-type': 'application/json; charset=utf-8',
      'u_sso_token': getCookieVal(cookieStr, 'u_sso_token') || '',
      'Referer': 'https://src.erp321.com/',
      'Origin': 'https://src.erp321.com',
      'user-agent': UA_MOBILE,
      'cookie': cookieStr,
    };
    for (let bi = 0; bi < bootTargets.length && !(br && typeof br.status === 'number'); bi++) {
      const one = await Promise.race([
        httpReqOnce('POST', bootTargets[bi], bootHeaders, bootBody, 10000, false).catch(() => null),
        new Promise((res) => { setTimeout(res, 8000); }),
      ]);
      if (one && typeof one.status === 'number') br = one;
    }
    if (br && typeof br.status === 'number') {
      const bootJar = await jarLoad();
      // 把 bootstrap 吸收到的项并进会话 cookie（不覆盖已有同名键）
      cookieStr = jarMergeInto(cookieStr, bootJar || {});
      await diagPush({
        step: 'bootstrap', http: br.status,
        setCookieKeys: String(br.setCookies || '').split(';').map((x) => x.split('=')[0].trim()).filter(Boolean).join(','),
        jarAdded: (br.jarAdded || []).join(','),
        cookieKeys: String(cookieStr || '').split(';').map((kv) => kv.split('=')[0].trim()).filter(Boolean).join(','),
        location: (br.headers && br.headers.location) || '',
      });
    } else {
      // 竞速超时或请求失败 —— 记录"第二个来源"没走通；cookieKeys 仍要记
      // （此时 = 未含 bootstrap 增益的已拼会话键）
      await diagPush({
        step: 'bootstrap', err: '接口页请求未在 8s 内完成或失败（已跳过，不影响登录）',
        cookieKeys: String(cookieStr || '').split(';').map((kv) => kv.split('=')[0].trim()).filter(Boolean).join(','),
      });
    }
  } catch (e) {
    await diagPush({
      step: 'bootstrap', err: String((e && e.message) || e).slice(0, 160),
      cookieKeys: String(cookieStr || '').split(';').map((kv) => kv.split('=')[0].trim()).filter(Boolean).join(','),
    });
  }
  const sess = {
    type: 'sms', source: 'sms', account: cookieAccountName(cookieStr) || ph,
    phone: ph, uid: effUid, coid: ids.coid, cookie: cookieStr, ssoToken: ssoTok || '',
    loginAt: Date.now(), expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
  };
  wwwReadyAt = 0;
  await setSession(tok, sess);
  await setConfig({ uid: effUid, coid: ids.coid, owner_co_id: ids.coid, authorize_co_id: ids.coid });
  // 单机版：不再广播给全团队
  return { ok: true, account: sess.account, uid: effUid, coid: ids.coid, shared: false, local: true };
}

async function logout(deviceToken) {
  await clearSession(deviceToken || LOCAL_DEVICE);
  await ssoClear();
  // ★ 登出必须把 cookie 池也清干净 —— 否则残留的会话 cookie 会跟着下一次登录
  await jarClear();
  wwwReadyAt = 0;
  wwwEnsurePromise = null;
  return { ok: true };
}

async function getStatus(deviceToken) {
  const own = await getSession(deviceToken || LOCAL_DEVICE);
  const usable = personalUsable(own);
  return {
    loggedIn: !!usable,
    bound: !!usable,
    fallback: false,
    shared: false,
    realCookie: !!usable,
    account: (own && own.account) || '',
    phone: (own && own.phone) || '',
    uid: (own && own.uid) || '',
    coid: (own && own.coid) || '',
    loginAt: (own && own.loginAt) || 0,
  };
}

// 单机版：无共用登录态
async function getGlobalStatus() {
  return { ok: true, enabled: false, source: 'local-only', account: '', updatedAt: 0, loginBy: '', reason: 'APP_LOCAL_ONLY' };
}

async function requireSession(token) {
  const s = await resolveSession(token);
  if (!s) return { err: '尚未登录：请用手机号验证码登录', code: 'AUTH_REQUIRED' };
  // ★★ 2026-09-15 第六轮：cfg.coid 缺失时**从会话里回填**，并落盘。
  //   以前的写法是 `if (!cfg.coid) return {err}` —— 一旦 cfg 丢了 coid（清过数据、
  //   或登录时写 cfg 那步没成），业务 URL 就会带着空的 owner_coid 发出去，
  //   erp321 读不到归属公司 → 连接被拖死 → 浏览器层直接抛 `Failed to fetch`。
  //   而会话里的 coid 是从登录响应根级 cookie 实测拿到的，比 cfg 可靠，
  //   所以这里优先信会话、回填后**持久化**，避免每次请求都要修一遍。
  const cfg = await getConfig();
  const sessCoid = String((s && s.coid) || '').trim();
  if (!cfg.coid && sessCoid) {
    cfg.coid = sessCoid;
    await setConfig({ coid: sessCoid });
  }
  if (!cfg.coid) return { err: '账号参数不完整：请重新登录以自动写入 coid', code: 'AUTH_REQUIRED' };
  // ★ uid 只是展示位（所有业务 URL 用 owner_co_id / authorize_co_id），缺了用 coid 顶替。
  if (!cfg.uid) cfg.uid = cfg.coid;
  // ★ 再兜一层：owner/authorize 必须非空，否则 URL 会拼出 `owner_coid=`（服务端必拒）。
  if (!cfg.owner_co_id) cfg.owner_co_id = cfg.coid;
  if (!cfg.authorize_co_id) cfg.authorize_co_id = cfg.coid;
  const ssoToken = (s && s.ssoToken) || await ssoLoad();
  // ★★ 2026-09-15 第八轮：**把 cookie 池并进会话 cookie**。
  //   这是 `msg:"未登录"` 的修复点 —— 会话记录里只有登录那一刻的 3~9 个键，
  //   而服务端要的是 `u_sso_token` + `p_50` + `u_json` 这套**完整组合**。
  //   缺失项靠 httpReq 从后续响应里吸收进池子（现在全键吸收了），这里合并后发出。
  //   不覆盖会话里已有的同名键 —— 会话是"本人登录态"，优先级更高。
  let cookieOut = s.cookie;
  try {
    const jar = await jarLoad();
    // ★ 服务端轮换过的 SessionId / token 属于更新值，必须覆盖会话里的旧值。
    //   以前只补缺不覆盖，旧 ASP.NET_SessionId 会永久压在 cookie 串里，
    //   形成“商品查询正常，但入库过一段时间必回 HTTP 200”的冷启动故障。
    if (jar && Object.keys(jar).length) cookieOut = jarMergeInto(cookieOut, jar, true);
  } catch (e) { /* ignore */ }
  return { cfg, cookie: cookieOut, session: s, ssoToken };
}

// ---------- 业务 API ----------
async function apiGetSkuPageList(cfg, cookie, kw, page, mode, timeoutMs, ssoToken) {
  // ★★ 2026-09-15 第十一轮：**body 结构必须与线上逐字节一致**（这是 `msg:"未登录"` 的真因）。
  //   移植时我把 body 写成了 `{ data: { pageNumber, pageSize, queryFlds, filters:[...] } }` ——
  //   这套结构 erp321 的 GetPageListV2 **根本不认**：页码要放在 `page.currentPage`，
  //   过滤要**逐个字段直接赋值**（`body.data.name = kw`），没有 `filters` 数组这种东西。
  //   结构不对时服务端拿不到分页/过滤参数，40ms 秒回并把这次请求归成"未登录"。
  //   ⚠ 实证：同一 cookie、同一 URL、同一组请求头，线上版 body 能取回 52703 条 SKU，
  //     我们的 body 回 {"act":0,"code":-1,"msg":"未登录"}。差异 100% 在这个 body。
  //   参照 `参考/api-src.js:708-715` —— 有能跑通的实现就照抄，不要自己重推（R2 已踩过这个坑）。
  const body = shell(cfg, {
    page: { currentPage: page || 1, pageSize: Number(cfg.pageSize) || 200, pageAction: 1 },
    data: {
      sku_type: 1, queryFlds: QUERY_FLDS, orderBy: '', enabled: '1',
      c_id: '', name: '', i_id: '', remark: '', sku_id: '',
    },
  });
  if (mode === 'iid') body.data.i_id = kw;
  else if (mode === 'remark') body.data.remark = kw;
  else if (mode === 'spuCode' || mode === 'sku_id') body.data.sku_id = kw;
  else body.data.name = kw;
  // ★ 记下发请求前手里到底有没有令牌：没有令牌的那一次必然被服务端判为未登录
  const tokBefore = ssoToken || await ssoLoad() || '';
  const r = await jstPost(J.skuPageList(cfg), { cookie, timeoutMs, ssoToken }, body);
  try {
    return parseJsonResp(r.status, r.text, r.headers);
  } catch (e) {
    // ★ 首次业务请求自愈：u_sso_token 是服务端在**响应头**下发的，所以"登录后第一次查询"
    //   拿到 isAuthError 属于预期现象 —— 失败响应本身已经把令牌存进池子了。
    //   这里只在"这次请求没带令牌"时补打一次，且严格只补一次（绝不循环）。
    //   补打时不传 ssoToken，jstPost 会走 await ssoLoad() 自动带上刚吸收的令牌。
    if (!(e && e.isAuthError) || tokBefore) throw e;
    // ★ 补打必须原样带上会话 cookie：jstPost 只在 opts.cookie 为真时才写 cookie 头，
    //   漏掉它会让补打变成"裸请求" → 服务端直接判未登录（这个坑实测踩到过）。
    const r2 = await jstPost(J.skuPageList(cfg), { cookie, timeoutMs }, body);
    return parseJsonResp(r2.status, r2.text, r2.headers);
  }
}

async function apiGetShops(cfg, cookie) {
  try {
    // ★ 与线上版对齐：请求体为 { data: { isFilterBindUser, isIncludeVirtual } }
    const tokBefore = await ssoLoad() || '';
    const body = shell(cfg, { data: { isFilterBindUser: true, isIncludeVirtual: false } });
    let r = await jstPost(J.getShops(cfg), { cookie, ssoToken: tokBefore }, body);
    let p = null;
    try { p = parseJsonResp(r.status, r.text, r.headers); }
    catch (e) {
      // ★ 同 apiGetSkuPageList：首次调用未带令牌却撞上登录态失效时，只补打一次。
      if (!(e && e.isAuthError) || tokBefore) throw e;
      r = await jstPost(J.getShops(cfg), { cookie }, body);
      p = parseJsonResp(r.status, r.text, r.headers);
    }
    // ★ 注意：parseJsonResp 失败时**一律抛异常**，成功时才返回响应体本身。
    //   所以这里 p 必定是"成功解析出来的响应体"，不存在 p.ok 字段 ——
    //   老版这里写的 `if (!p.ok) return p` 是永不触发的死代码（已删，别再抄回来）。
    // ★ 响应体形状不固定：datas / data.datas / data.data / data 都可能是数组，逐层找
    const raw = p.data;
    let list = (raw && raw.datas) || (raw && raw.data && raw.data.datas) || (raw && raw.data && raw.data.data) || (raw && raw.data);
    if (raw && Array.isArray(raw.data)) list = raw.data;
    if (Array.isArray(raw)) list = raw;
    if (!Array.isArray(list)) list = [];
    const shops = list.map((it) => ({
      id: Number(it.shop_id || it.id || it.shopId || it.ShopId || 0),
      name: String(it.shop_name || it.name || it.shopName || it.ShopName || it.title || ('店铺' + (it.shop_id || it.id || ''))),
    })).filter((s) => s.id);
    return { ok: true, shops };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), isAuthError: !!e.isAuthError };
  }
}

async function apiOpSetting(cfg, cookie) {
  try {
    const r = await jstPost(J.userOpSetting(cfg), { cookie }, shell(cfg, { data: {} }));
    return { ok: true, data: parseJsonResp(r.status, r.text, r.headers).data };
  } catch (e) { return { ok: false, error: String((e && e.message) || e), isAuthError: !!e.isAuthError }; }
}

async function apiSyncLock(cfg, cookie, skuIds, shopIds) {
  try {
    const r = await jstPost(J.syncLock(cfg), { cookie }, shell(cfg, syncData(cfg, skuIds, shopIds)));
    return { ok: true, data: parseJsonResp(r.status, r.text, r.headers).data };
  } catch (e) { return { ok: false, error: String((e && e.message) || e), isAuthError: !!e.isAuthError }; }
}

async function apiForceEnable(cfg, cookie, skuIds) {
  try {
    const r = await jstPost(J.stockEnable(cfg), { cookie }, shell(cfg, fsData(cfg, skuIds)));
    return { ok: true, data: parseJsonResp(r.status, r.text, r.headers).data };
  } catch (e) { return { ok: false, error: String((e && e.message) || e), isAuthError: !!e.isAuthError }; }
}

async function apiForceDisable(cfg, cookie, skuIds) {
  try {
    const r = await jstPost(J.stockDisable(cfg), { cookie }, shell(cfg, fsData(cfg, skuIds)));
    return { ok: true, data: parseJsonResp(r.status, r.text, r.headers).data };
  } catch (e) { return { ok: false, error: String((e && e.message) || e), isAuthError: !!e.isAuthError }; }
}

// ---------- 时间（★ 时区铁律） ----------
// 服务器与本地都可能非 +8，所有"按天"计算必须显式按北京时间取，不能用 toLocaleString 猜
function fmtTimeCN(ts) {
  const d = new Date(Number(ts) + 8 * 3600 * 1000);
  const p = (n) => (n < 10 ? '0' + n : String(n));
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
}
function fmtDayCN(ts) {
  const d = new Date(Number(ts) + 8 * 3600 * 1000);
  const p = (n) => (n < 10 ? '0' + n : String(n));
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
}

// 入库列表 / 明细的 aspx 表单向导
// ★★ 2026-09-15 第十四轮：**原实现是凭空猜的，必须照抄上游**。
//   之前写的 `__CALLBACKPARAM: ''` + 缺 owner_co_id/authorize_co_id，服务端拿不到任何
//   有效参数 → 返回的不是 JSON（可能是登录页或 ASP.NET 错误页）→ JSON.parse 失败 →
//   「入库接口响应异常（HTTP 200）」。真机实证就是这个错。
//   上游（线上真跑通过的实现，见 `参考/api-src.js:759`）用的是 ASP.NET 标准回调格式：
//     __CALLBACKPARAM = {"Method":"LoadDataToJSON","Args":[page, filtersJSON, '{}']}
//   且 owner_co_id / authorize_co_id / __VIEWSTATE 等一个都不能少。
function purchaseForm(cfg, page, ioId, filters) {
  const args = ioId ? ['1', '[]', '{}'] : [String(page), JSON.stringify(filters || []), '{}'];
  const p = new URLSearchParams();
  p.append('__VIEWSTATE', '');
  p.append('__VIEWSTATEGENERATOR', '');
  p.append('owner_co_id', cfg.owner_co_id || '');
  p.append('authorize_co_id', cfg.authorize_co_id || '');
  if (ioId) { p.append('io_id', String(ioId)); p.append('wms_co_id', cfg.coid || ''); }
  else { p.append('io_date', ''); }
  p.append('_jt_page_count_enabled', '');
  // 服务端只认 [25,50,100,250,500]，传 200 会回落到 25。七天窗口实测 90+ 单，50 会被截断 → 提到 100
  p.append('_jt_page_size', ioId ? '250' : '100');
  p.append('__CALLBACKID', 'JTable1');
  p.append('__CALLBACKPARAM', JSON.stringify({ Method: 'LoadDataToJSON', Args: args }));
  return p.toString();
}

// ★★ 旧站（www.erp321.com ASP.NET WebForm）会话自愈：
//   入库接口的会话（ASP.NET_SessionId）在旧站有独立时效，长时间只用同步查询（apiweb）
//   会让旧站会话过期 → 入库报「登录态失效」。此时 u_ 系登录 cookie 通常仍有效，
//   静默 GET 一次旧站页面即可让服务端种下新的 ASP.NET_SessionId 并重建会话，
//   从而避免用户手动重登。失败静默返回，不打扰。
function replaceCookieKey(cookieStr, key, newVal) {
  const parts = String(cookieStr || '').split(';').map((x) => x.trim()).filter(Boolean);
  const out = [];
  let added = false;
  parts.forEach((p2) => {
    const i = p2.indexOf('=');
    const k = i > 0 ? p2.slice(0, i).trim() : p2;
    if (k === key) {
      if (!added && newVal) { out.push(key + '=' + newVal); added = true; }
    } else out.push(p2);
  });
  if (!added && newVal) out.push(key + '=' + newVal);
  return out.join('; ');
}
function scKeys(cs) { return String(cs || '').split(';').map((x) => x.split('=')[0].trim()).filter(Boolean).join(','); }

// ★★ 第十五轮：旧站会话自愈升级为「SSO 落地式」。
//   实证（2026-09-26 真机诊断 + 电脑实测）：
//     · www.erp321.com 的入库页对"未登录"直接回 200 + 「用户未登录」错误页/空 200，
//       而 u_ 系登录 cookie（verify 下发）在 www 域**不被直接认可**；
//     · 网页版登录成功后浏览器会跳 `www.erp321.com/login.aspx` 完成 www 域会话落地
//       （App 的 verify 登录从未走过这一步，所以入库永远「未登录」）；
//     · login.aspx 本身匿名访问也回 200 壳页（不种 ASP.NET_SessionId），
//       必须带**有效登录 cookie** 访问才会触发落地。
//   因此自愈动作 = 带当前登录 cookie 依次访问 login.aspx（SSO 落地）→ 入库页
//   （建 ASP.NET_SessionId / 验证脱离「用户未登录」），吸收全程 Set-Cookie 后重试。
const WWW_PURCHASE_URL = 'https://www.erp321.com/app/scm/purchasein/purchasein.aspx';
let wwwReadyAt = 0;
let wwwEnsurePromise = null;

function wwwPageState(status, text, headers) {
  const body = String(text || '');
  const loc = String((headers && (headers.location || headers.Location)) || '');
  const notLogin = /用户未登录|异常描述|login\.aspx/i.test(body + ' ' + loc);
  const empty = body.replace(/\s+/g, '').length < 80;
  return {
    ok: Number(status) === 200 && !loc && !notLogin && !empty,
    status: Number(status),
    loc: loc,
    notLogin: notLogin,
    empty: empty,
    body: body.replace(/\s+/g, ' ').slice(0, 100),
  };
}

async function fetchWwwPage(url, cookie, referer) {
  const ssoTok = (await ssoLoad()) || getCookieVal(cookie, 'u_sso_token') || '';
  const r = await httpReq('GET', url, {
    'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'user-agent': UA_MOBILE,
    'cookie': cookie,
    'Referer': referer || 'https://www.erp321.com/login.aspx',
    'Origin': 'https://www.erp321.com',
    'u_sso_token': ssoTok,
  }, null, 12000);
  return {
    resp: r,
    cookie: mergeSetCookies(cookie, r.setCookies, true),
    state: wwwPageState(r.status, r.text, r.headers),
  };
}

// 冷启动/入库查询前先直接探测真正依赖 ASP.NET Session 的页面。
// 会话还在：一次 GET 即可确认；会话已失效：立即走重建流程。
async function ensureWwwSession(cookie, deviceToken, force) {
  if (!force && wwwReadyAt && Date.now() - wwwReadyAt < 2 * 60 * 1000) {
    return { ok: true, cookie: String(cookie || ''), cached: true };
  }
  if (wwwEnsurePromise) return wwwEnsurePromise;

  const task = (async () => {
    let current = String(cookie || '');
    let probe = null;
    try {
      probe = await fetchWwwPage(WWW_PURCHASE_URL, current, 'https://www.erp321.com/');
      current = probe.cookie;
      if (probe.state.ok) {
        await persistWwwSession(deviceToken, current);
        wwwReadyAt = Date.now();
        await reqLogPush({ kind: 'www-session', mode: 'probe', ok: true, status: probe.state.status });
        return { ok: true, cookie: current, probe: true };
      }
    } catch (e) {
      probe = { err: String((e && e.message) || e).slice(0, 140), isNetError: !!e.isNetError };
    }

    // 关键：清掉旧 ASP.NET_SessionId，避免拿着已经失效的服务端 Session 继续重试。
    let merged = removeCookieKey(current, 'ASP.NET_SessionId');
    let a = null;
    try {
      let page = await fetchWwwPage('https://www.erp321.com/', merged, 'https://www.erp321.com/login.aspx');
      merged = page.cookie;
      a = { url: 'https://www.erp321.com/', state: page.state, setCookieKeys: scKeys(page.resp.setCookies) };
      let loc = String((page.resp.headers && page.resp.headers.location) || '');
      let hops = 0;
      while (loc && hops < 2) {
        hops += 1;
        const abs = /^https?:\/\//i.test(loc)
          ? loc
          : 'https://www.erp321.com' + (loc.charAt(0) === '/' ? '' : '/') + loc;
        const hop = await fetchWwwPage(abs, merged, page.resp.url || 'https://www.erp321.com/');
        merged = hop.cookie;
        a['hop' + hops] = { url: String(abs).slice(0, 100), state: hop.state, setCookieKeys: scKeys(hop.resp.setCookies) };
        page = hop;
        loc = String((hop.resp.headers && hop.resp.headers.location) || '');
      }
    } catch (e) {
      a = { err: String((e && e.message) || e).slice(0, 140), isNetError: !!e.isNetError };
    }

    let b = null;
    try {
      let page = await fetchWwwPage(WWW_PURCHASE_URL, merged, 'https://www.erp321.com/');
      merged = page.cookie;
      b = { state: page.state, setCookieKeys: scKeys(page.resp.setCookies) };

      // 某些服务端实例先发新 SessionId，再要求第二次带新 SessionId 握手。
      if (!page.state.ok && getCookieVal(page.cookie, 'ASP.NET_SessionId')) {
        page = await fetchWwwPage(WWW_PURCHASE_URL, merged, 'https://www.erp321.com/');
        merged = page.cookie;
        b.retry = { state: page.state, setCookieKeys: scKeys(page.resp.setCookies) };
      }
      if (page.state.ok) {
        await persistWwwSession(deviceToken, merged);
        wwwReadyAt = Date.now();
      }
      b.ok = page.state.ok;
    } catch (e) {
      b = { err: String((e && e.message) || e).slice(0, 140), isNetError: !!e.isNetError };
    }

    const ok = !!(b && b.ok);
    const networkOnly = !!(probe && probe.isNetError) && !!(a && a.isNetError) && !!(b && b.isNetError);
    const error = networkOnly
      ? '网络请求失败，无法重建入库会话'
      : '入库会话已失效，需要重新登录';
    await reqLogPush({
      kind: 'www-recover', ok: ok, networkOnly: networkOnly,
      probe: probe, a: a, b: b,
      mergedKeys: scKeys(merged), mergedLen: merged.length,
      changed: merged !== String(cookie || ''),
    });
    return {
      ok: ok,
      cookie: merged,
      isAuthError: !ok && !networkOnly,
      isNetError: !ok && networkOnly,
      error: ok ? '' : error,
    };
  })();

  wwwEnsurePromise = task.then(
    (r) => { wwwEnsurePromise = null; return r; },
    (e) => {
      wwwEnsurePromise = null;
      return { ok: false, error: String((e && e.message) || e), isNetError: !!e.isNetError };
    }
  );
  return wwwEnsurePromise;
}

async function warmWwwSession(cookie, deviceToken) {
  return ensureWwwSession(cookie, deviceToken, true);
}

async function apiWwwPing(cookie, deviceToken) {
  // 冷启动探针：直接验证并使用入库页会话，而不是只访问首页。
  // 首页 200 不能证明 ASP.NET 入库 Session 仍有效。
  return ensureWwwSession(cookie, deviceToken, false);
}

async function apiPurchaseList(cfg, cookie, days, deviceToken) {
  // ★★ 第十四轮：日界必须按**北京时间**算（老版历史坑：跑在 UTC 时"上限"会退化成
  //   「今天 00:00:00」，把当天的入库单全过滤掉，表现为"入库不更新"）。
  const now = new Date();
  const fmt = (d) => {
    const y = d.getUTCFullYear(); const m = String(d.getUTCMonth() + 1).padStart(2, '0'); const dd = String(d.getUTCDate()).padStart(2, '0');
    return y + '-' + m + '-' + dd + ' 00:00:00';
  };
  const CN = 8 * 3600 * 1000;
  // ★ filters 是 [{k,v,c}] 数组形状（塞进 __CALLBACKPARAM.Args[1]），不是对象
  const filters = [
    { k: 'io_date', v: fmt(new Date(now.getTime() - (days || 7) * 86400000 + CN)), c: '>=' },
    { k: 'io_date', v: fmt(new Date(now.getTime() + 86400000 + CN)), c: '<=' },
  ];
  const doFetch = async (ck) => {
    // ★ 同步查询都带 u_sso_token 请求头，www 域升级后同样要求 → 补上，避免被空 200 拒
    const ssoTok = await ssoLoad() || '';
    const r = await httpReq('POST', J.purchaseList(), {
      'accept': 'application/json, text/javascript, */*; q=0.01',
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'x-requested-with': 'XMLHttpRequest',
      'Referer': 'https://www.erp321.com/app/scm/purchasein/purchasein.aspx',
      'Origin': 'https://www.erp321.com',
      'user-agent': UA_MOBILE,
      'cookie': ck,
      'u_sso_token': ssoTok,
    }, purchaseForm(cfg, 1, null, filters), 25000);
    const j = parseAspxResp(r.status, r.text, r.headers);
    // ★ 字段映射对齐上游 + 前端期望（ioId/supplier/created/ioDate/status）
    return (j.datas || []).map((row) => ({
      ioId: String(row.io_id || ''),
      supplier: row.receiver_name_en || row.supplier_name || '',
      created: row.created || '',
      ioDate: row.io_date || '',
      status: row.status || '',
    }));
  };
  let activeCookie = String(cookie || '');
  try {
    const ready = await ensureWwwSession(activeCookie, deviceToken, false);
    if (ready && ready.cookie) activeCookie = ready.cookie;
    return { ok: true, list: await doFetch(activeCookie) };
  } catch (e) {
    if (!(e && (e.isAuthError || e.needsWwwRecovery))) {
      return {
        ok: false,
        code: e && e.isNetError ? 'NETWORK_ERROR' : '',
        error: String((e && e.message) || e),
        isNetError: !!(e && e.isNetError),
      };
    }
    // ★★ 旧站失败自愈：任何失败（鉴权/空响应）都用当前登录态重建旧站会话并重试一次，
    //   尽量不让用户手动重登。自愈失败：鉴权错误引导重登，其余提示稍后重试。
    const w = await warmWwwSession(activeCookie, deviceToken);
    await reqLogPush({ kind: 'purchase-heal', api: 'list', err: String((e && e.message) || e).slice(0, 120), warmOk: !!(w && w.ok) });
    if (w.ok && w.cookie) {
      try { return { ok: true, list: await doFetch(w.cookie) }; }
      catch (e2) {
        const auth = !!(e2 && (e2.isAuthError || e2.needsWwwRecovery));
        return {
          ok: false,
          code: auth ? 'AUTH_REQUIRED' : (e2 && e2.isNetError ? 'NETWORK_ERROR' : ''),
          error: String((e2 && e2.message) || e2),
          isAuthError: auth,
          isNetError: !!(e2 && e2.isNetError),
        };
      }
    }
    return {
      ok: false,
      code: w && w.isAuthError ? 'AUTH_REQUIRED' : (w && w.isNetError ? 'NETWORK_ERROR' : ''),
      error: (w && w.error) || String((e && e.message) || e),
      isAuthError: !!(w && w.isAuthError),
      isNetError: !!(w && w.isNetError),
    };
  }
}

async function apiPurchaseDetail(cfg, cookie, ioId, deviceToken) {
  const doFetch = async (ck) => {
    const ssoTok = await ssoLoad() || '';
    const r = await httpReq('POST', J.purchaseDetail(cfg, ioId), {
      'accept': 'application/json, text/javascript, */*; q=0.01',
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'x-requested-with': 'XMLHttpRequest',
      'Referer': 'https://www.erp321.com/app/scm/purchasein/purchasein.aspx',
      'Origin': 'https://www.erp321.com',
      'user-agent': UA_MOBILE,
      'cookie': ck,
      'u_sso_token': ssoTok,
    }, purchaseForm(cfg, 1, ioId, null), 25000);
    const j = parseAspxResp(r.status, r.text, r.headers);
    const cleanUrl = (v) => { const s = String(v || '').replace(/[`'"\s]/g, ''); return /^https?:/i.test(s) ? s : ''; };
    // ★ 字段映射对齐前端期望（skuName/props/inQty/existingQty/pic/picBig）
    return (j.datas || []).map((it) => {
      const pic = cleanUrl(it.pic);
      return {
        skuName: it.name || it.sku_name || it.short_name || '',
        props: it.properties_value || '',
        inQty: it.qty || it.in_qty || it.number || 0,
        existingQty: it.stock_enabled_qty || it.stock_qty || it.warehouse_qty || 0,
        pic,
        picBig: cleanUrl(it.pic_big) || pic,
      };
    });
  };
  let activeCookie = String(cookie || '');
  try {
    const ready = await ensureWwwSession(activeCookie, deviceToken, false);
    if (ready && ready.cookie) activeCookie = ready.cookie;
    return { ok: true, items: await doFetch(activeCookie) };
  } catch (e) {
    if (!(e && (e.isAuthError || e.needsWwwRecovery))) {
      return {
        ok: false,
        code: e && e.isNetError ? 'NETWORK_ERROR' : '',
        error: String((e && e.message) || e),
        isNetError: !!(e && e.isNetError),
      };
    }
    // ★★ 与列表同款自愈：任何失败都尝试重建旧站会话并重试一次
    const w = await warmWwwSession(activeCookie, deviceToken);
    await reqLogPush({ kind: 'purchase-heal', api: 'detail', err: String((e && e.message) || e).slice(0, 120), warmOk: !!(w && w.ok) });
    if (w.ok && w.cookie) {
      try { return { ok: true, items: await doFetch(w.cookie) }; }
      catch (e2) {
        const auth = !!(e2 && (e2.isAuthError || e2.needsWwwRecovery));
        return {
          ok: false,
          code: auth ? 'AUTH_REQUIRED' : (e2 && e2.isNetError ? 'NETWORK_ERROR' : ''),
          error: String((e2 && e2.message) || e2),
          isAuthError: auth,
          isNetError: !!(e2 && e2.isNetError),
        };
      }
    }
    return {
      ok: false,
      code: w && w.isAuthError ? 'AUTH_REQUIRED' : (w && w.isNetError ? 'NETWORK_ERROR' : ''),
      error: (w && w.error) || String((e && e.message) || e),
      isAuthError: !!(w && w.isAuthError),
      isNetError: !!(w && w.isNetError),
    };
  }
}

// ---------- 备注联动 / 店铺自动勾选 ----------
function extractRemarkCodes(remarkText, exclude) {
  const t = String(remarkText || '');
  const out = [];
  const re = /\d{3,12}/g;
  let m;
  const ex = String(exclude || '');
  while ((m = re.exec(t)) !== null) {
    if (m[0] !== ex && out.indexOf(m[0]) < 0) out.push(m[0]);
  }
  return out;
}

function extractCodeCandidates(r) {
  const out = [];
  const add = (v) => {
    const s = String(v == null ? '' : v).trim();
    if (!s) return;
    if (out.indexOf(s) < 0) out.push(s);
    const m = s.match(/^\s*(\d{3,12})/);
    if (m && out.indexOf(m[1]) < 0) out.push(m[1]);
  };
  if (!r) return out;
  add(r.skuCode); add(r.i_id); add(r.skuId); add(r.name); add(r.shortName);
  return out;
}

async function loadShopCtx(token) {
  const cfg = await getConfig();
  const shopMap = await getShopMap(token);
  const history = await getDeviceHistory(token);
  return { cfg, shopMap, history, allShops: cfg.shops || [] };
}

function computeShopIds(ctx, candidates) {
  const hit = new Set();
  const map = ctx.shopMap || {};
  const keys = Object.keys(map);
  (candidates || []).forEach((c) => {
    const lc = String(c).toLowerCase();
    keys.forEach((k) => {
      if (k === lc || k.indexOf(lc) >= 0 || lc.indexOf(k) >= 0) {
        (map[k] || []).forEach((id) => hit.add(String(id)));
      }
    });
  });
  return Array.from(hit);
}

function collectShopIdsForResult(ctx, r) {
  const candidates = [];
  (r.items || []).forEach((it) => { extractCodeCandidates(it).forEach((c) => { if (candidates.indexOf(c) < 0) candidates.push(c); }); });
  return computeShopIds(ctx, candidates);
}

// ---------- 搜索 ----------
async function searchInventory(token, kw, mode) {
  const t0 = Date.now();
  const sid = nextReqId('search');
  // ★★ 第八轮：动作开始就记一条 —— 这样即使后面任何一层提前 return 或抛异常，
  //   日志里也一定能看到"用户搜了什么、什么时候搜的"。
  await reqLogPush({ id: sid, kind: 'search-start', kw: kw, mode: mode });
  const req = await requireSession(token);
  if (req.err) {
    // ★★ 原来这里**直接 return，一条日志都不留** —— 属于最典型的一类盲区。
    await reqLogPush({
      id: sid, kind: 'search-abort', kw: kw, mode: mode,
      stage: 'requireSession', err: String(req.err || '').slice(0, 160),
      code: req.code || '',
      ms: Date.now() - t0,
    });
    return { ok: false, code: req.code, error: req.err };
  }
  const { cfg, cookie, ssoToken } = req;
  // ★ 把这次真正要用的参数记下来（coid 是否为空、有没有带令牌、pageSize 多少）
  //   ★★ 第八轮补：把**实际发出去的 cookie 键名**也记下来。
  //   `未登录` 的判据就在这里 —— 缺 `p_50`/`u_json` 时一眼可见。
  const outKeys = String(cookie || '').split(';').map((kv) => kv.split('=')[0].trim()).filter(Boolean);
  await reqLogPush({
    id: sid, kind: 'search-params', kw: kw, mode: mode,
    curCoid: String((cfg && cfg.coid) || ''),
    owner: String((cfg && cfg.owner_co_id) || ''),
    authorize: String((cfg && cfg.authorize_co_id) || ''),
    pageSize: Number(cfg && cfg.pageSize) || 200,
    hasCookie: !!cookie, hasTok: !!(ssoToken || await ssoLoad()),
    cookieKeys: outKeys.join(','),
    hasP50: outKeys.indexOf('p_50') >= 0,
    hasUJson: outKeys.indexOf('u_json') >= 0,
    url: shortUrl(J.skuPageList(cfg)),
  });

  const doOne = (m) => apiGetSkuPageList(cfg, cookie, kw, 1, m, SEARCH_CALL_TIMEOUT_MS, ssoToken)
    .then((j) => {
      let rows = j.data && (j.data.datas || j.data.rows || j.data.data);
      if (!rows) rows = j.datas || j.rows || j.data;
      if (!Array.isArray(rows)) rows = [];
      return rows.map((x) => ({
        skuId: String(x.sku_id || x.skuId || ''),
        skuCode: String(x.sku_code || x.skuCode || ''),
        i_id: String(x.i_id || x.iId || ''),
        name: String(x.name || x.short_name || ''),
        shortName: String(x.short_name || ''),
        spec: String(x.properties_value || x.propertiesValue || ''),
        stock: Number(x.orderable || x.stock || 0),
        price: Number(x.sale_price || 0),
        remark: String(x.remark || ''),
        pic: String(x.pic || x.pic_big || ''),
      }));
    });

  const modes = mode === 'both' ? ['name', 'iid', 'remark', 'spuCode'] : [mode];
  // ★★ 2026-09-15 第十轮：四路**错峰出发**（每路间隔 150ms）。
  //   真机日志显示 16 次传输层失败全部挤在同一秒 —— 4 路并发瞬发
  //   容易触发 WAF/连接池的瞬时限速；错峰把并发摊平。
  //   代价是最慢一路晚 450ms 出发，45s deadline 内完全可忽略。
  const STAGGER_MS = 150;
  const rs = await settleByDeadline(modes.map((m, i) => (
    i === 0 ? doOne(m) : new Promise((res) => setTimeout(res, i * STAGGER_MS)).then(() => doOne(m))
  )), SEARCH_DEADLINE_MS);
  const partial = !!rs.timeout;
  // ★★ 第八轮：超时以前是**完全的盲区** —— `lists` 被置空、errs 恒为空、
  //   merged 为空，于是"超时导致的空结果"和"真的没搜到"在界面上、日志里
  //   全都一模一样。超时必须单独记一条，否则这个洞永远填不上。
  if (partial) {
    await reqLogPush({
      id: sid, kind: 'search-timeout', kw: kw, mode: mode,
      deadline: SEARCH_DEADLINE_MS, callTimeout: SEARCH_CALL_TIMEOUT_MS,
      ms: Date.now() - t0,
    });
  }
  const merged = [];
  const seen = new Set();
  // ★ settleByDeadline 返回 { timeout } 或 { timeout:false, list }
  //   list 每项可能是：结果数组 / Promise 被 catch 后的 {__err}
  const lists = partial ? [] : (rs.list || []);
  // ★★ 2026-09-15：把各分路的失败原因收集起来。
  //   以前这里对 {__err} 是**直接静默跳过** —— 于是"登录态失效"和"没搜到东西"
  //   在界面上长得一模一样（都是空结果），用户只看到"查不出来"却没有任何线索。
  //   现在：① 记进诊断；② 若全是鉴权错，直接把 AUTH_REQUIRED 报上去让前端引导重登。
  const errs = [];
  let authErrs = 0;
  let netErrs = 0;
  let firstNetMsg = '';
  lists.forEach((list) => {
    if (!Array.isArray(list)) {
      const msg = (list && list.__err) || '未知错误';
      errs.push(msg);
      // ★ 结构化判定：优先信 settleByDeadline 带出来的标志，
      //   只有拿不到标志时才回退到文案匹配（老版本 catch 路径没有标志）。
      const isAuth = list && list.isAuth !== undefined
        ? !!list.isAuth
        : /失效|未登录|请登录|token|AUTH_REQUIRED|不是 JSON/i.test(String(msg));
      const isNet = list && list.isNet !== undefined
        ? !!list.isNet
        : /Failed to fetch|NetworkError|Load failed|网络请求失败|请求超时|请求失败/i.test(String(msg));
      if (isAuth) authErrs++;
      if (isNet) { netErrs++; if (!firstNetMsg) firstNetMsg = String(msg); }
      return;
    }
    list.forEach((it) => {
      if (!it || it.__err || !it.skuId) return;
      if (seen.has(it.skuId)) return;
      seen.add(it.skuId);
      merged.push(it);
    });
  });

  // ★ 全都失败 -> 必须报错，绝不能装作"没搜到"
  if (!merged.length && errs.length && errs.length >= modes.length) {
    const allAuth = authErrs === errs.length;
    const allNet = netErrs === errs.length;
    await diagPush({
      step: 'search', kw: kw, mode: mode, elapsed: Date.now() - t0,
      errCount: errs.length, modeCount: modes.length,
      authErrs: authErrs, netErrs: netErrs,
      allAuth: allAuth, allNet: allNet,
      // ★ 记「实际发出去的 URL」—— 只要 coid 拼错/为空，这里一眼就能看出来，
      //   不用再靠猜（`owner_coid=` 空值是最典型的一类）。
      url: String(J.skuPageList(cfg) || '').slice(0, 300),
      curCoid: String((cfg && cfg.coid) || ''),
      err: String(errs[0] || '').slice(0, 200),
      hasTok: !!(ssoToken || await ssoLoad()),
    });
    // ★ 流水里也留一条结论，方便和上面的 http 明细对照
    await reqLogPush({
      id: sid, kind: 'search-fail', kw: kw, mode: mode, ms: Date.now() - t0,
      errCount: errs.length, modeCount: modes.length, authErrs: authErrs, netErrs: netErrs,
      verdict: allAuth ? 'AUTH_REQUIRED' : allNet ? 'NETWORK_ERROR' : 'OTHER',
      err: String(errs[0] || '').slice(0, 160),
    });
    return {
      ok: false,
      code: allAuth ? 'AUTH_REQUIRED' : (allNet ? 'NETWORK_ERROR' : null),
      // ★ 网络失败要和鉴权失败说清楚 —— 一个是"查网络"，一个是"重新登录"，
      //   给错引导会让用户白折腾。
      error: allAuth ? ('登录态已失效：' + String(errs[0] || ''))
        : allNet ? ('网络请求失败：' + String(firstNetMsg || errs[0] || '').slice(0, 120))
          : ('查询失败：' + String(errs[0] || '')),
      elapsedMs: Date.now() - t0,
    };
  }
  // ★ 部分失败：能出结果就出，但留下诊断线索
  if (errs.length) {
    await diagPush({
      step: 'search-partial', kw: kw, mode: mode, elapsed: Date.now() - t0,
      errCount: errs.length, modeCount: modes.length,
      authErrs: authErrs, netErrs: netErrs,
      got: merged.length, err: String(errs[0] || '').slice(0, 200),
    });
    await reqLogPush({
      id: sid, kind: 'search-partial', kw: kw, mode: mode, ms: Date.now() - t0,
      errCount: errs.length, modeCount: modes.length, got: merged.length,
      err: String(errs[0] || '').slice(0, 160),
    });
  }

  // 备注联动：结果备注里若有别的货号，用它再做一次"备注搜索"补充关联商品
  let linkedTip = '';
  try {
    const codes = [];
    merged.forEach((it) => {
      if (it.remark) extractRemarkCodes(it.remark, kw).forEach((c) => { if (!seen.has(c) && codes.indexOf(c) < 0) codes.push(c); });
    });
    if (codes.length) {
      const extra = await mapLimit(codes.slice(0, 12), LINK_CONCURRENCY, (code) =>
        apiGetSkuPageList(cfg, cookie, code, 1, 'remark', SEARCH_CALL_TIMEOUT_MS, ssoToken)
          .then((j) => {
            let rows = j.data && (j.data.datas || j.data.rows || j.data.data);
            if (!rows) rows = j.datas || j.rows || j.data;
            if (!Array.isArray(rows)) rows = [];
            return rows;
          }).catch(() => [])
      );
      let added = 0;
      extra.forEach((rows) => {
        (rows || []).forEach((x) => {
          const sid = String(x.sku_id || '');
          if (!sid || seen.has(sid)) return;
          seen.add(sid);
          merged.push({
            skuId: sid,
            skuCode: String(x.sku_code || ''),
            i_id: String(x.i_id || ''),
            name: String(x.name || x.short_name || ''),
            shortName: String(x.short_name || ''),
            spec: String(x.properties_value || ''),
            stock: Number(x.orderable || x.stock || 0),
            price: Number(x.sale_price || 0),
            remark: String(x.remark || ''),
            pic: String(x.pic || x.pic_big || ''),
          });
          added++;
        });
      });
      if (added) linkedTip = '备注中关联到 ' + added + ' 个规格';
    }
  } catch (e) { /* 联动失败不影响主结果 */ }

  // 店铺自动勾选：候选字段池 + 映射 + 历史
  let autoShopIds = [];
  try {
    const ctx = await loadShopCtx(token);
    autoShopIds = collectShopIdsForResult(ctx, { items: merged });
    // 历史记录反推：同关键词历史上勾过的店铺
    const lc = String(kw).trim().toLowerCase();
    (ctx.history || []).forEach((h) => {
      if (String(h.item || '').trim().toLowerCase() === lc && h.shopIds) {
        (h.shopIds || []).forEach((id) => { if (autoShopIds.indexOf(String(id)) < 0) autoShopIds.push(String(id)); });
      }
    });
  } catch (e) { /* ignore */ }

  const out = {
    ok: true, items: merged, autoShopIds, linkedTip,
    elapsedMs: Date.now() - t0, partial,
  };
  if (partial) out.partialTip = '部分查询超时，结果可能不全';
  // ★ 成功的查询也记一条收尾 —— 有了它，"这一轮到底跑没跑搜索"就不再靠推测
  await reqLogPush({
    id: sid, kind: 'search-done', kw: kw, mode: mode, ms: Date.now() - t0,
    got: merged.length, partial: partial, errs: errs.length,
  });
  return out;
}

// ---------- 同步库存 ----------
async function syncInventory(token, skuIds, shopIds, kw) {
  const req = await requireSession(token);
  if (req.err) return { ok: false, code: req.code, error: req.err };
  const { cfg, cookie } = req;
  const skuArr = (skuIds || []).map(String);
  const shopArr = (shopIds || []).map(String);
  if (!skuArr.length) return { ok: false, error: '请至少勾选一个规格' };
  if (!shopArr.length) return { ok: false, error: '请至少勾选一个店铺' };
  try {
    const r = await apiSyncLock(cfg, cookie, skuArr, shopArr);
    if (r.ok) {
      await rememberShopsForItem(token, kw || '', shopArr);
      await addDeviceHistory(token, {
        item: kw || skuArr[0] || '', skuCount: skuArr.length, shopIds: shopArr,
        shops: shopArr.join(','), success: true, forceSync: false, time: fmtTimeCN(Date.now()),
      });
      return { ok: true };
    }
    await addDeviceHistory(token, {
      item: kw || skuArr[0] || '', skuCount: skuArr.length, shopIds: shopArr,
      shops: shopArr.join(','), success: false, forceSync: false,
      error: r.error || '同步失败', time: fmtTimeCN(Date.now()),
    });
    return { ok: false, code: r.isAuthError ? 'AUTH_REQUIRED' : null, error: r.error || '同步失败' };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

async function forceSyncOpen(token, skuIds) {
  const req = await requireSession(token);
  if (req.err) return { ok: false, code: req.code, error: req.err };
  const { cfg, cookie } = req;
  const skuArr = (skuIds || []).map(String);
  try {
    try { await jstPost(J.disabledIds(cfg), { cookie }, shell(cfg, { data: fsData(cfg, skuArr) })); } catch (e) { /* ignore */ }
    const en = await apiForceEnable(cfg, cookie, skuArr);
    if (!en.ok) return { ok: false, code: en.isAuthError ? 'AUTH_REQUIRED' : null, error: en.error || '开启强制同步失败' };
    return { ok: true };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}

async function forceSyncClose(token, skuIds) {
  const req = await requireSession(token);
  if (req.err) return { ok: false, code: req.code, error: req.err };
  const { cfg, cookie } = req;
  const skuArr = (skuIds || []).map(String);
  try {
    try { await jstPost(J.enableIds(cfg), { cookie }, shell(cfg, { data: fsData(cfg, skuArr) })); } catch (e) { /* ignore */ }
    const dis = await apiForceDisable(cfg, cookie, skuArr);
    if (!dis.ok) return { ok: false, code: dis.isAuthError ? 'AUTH_REQUIRED' : null, error: dis.error || '关闭强制同步失败' };
    return { ok: true };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}

// ============================================================
// 路由（本地版：单设备、无口令门禁、无共享登录态）
// ============================================================
async function dispatch(method, url, body, device) {
  const p = url.pathname;

  if (p === '/api/health' && method === 'GET') {
    return { status: 200, obj: { ok: true, name: 'jst-stock-app-local', t: Date.now(), store: 'localStorage' } };
  }

  // 门禁：单机版只校验登录态，不再有设备令牌与访问口令
  const gate = async () => {
    const st = await getStatus(device);
    if (!st.loggedIn) return { status: 401, obj: { ok: false, code: 'AUTH_REQUIRED', error: '尚未登录：请用手机号验证码登录' } };
    return null;
  };

  // 口令接口保留返回"不需要"，前端逻辑无需改
  if (p === '/api/app/status' && method === 'GET') {
    return { status: 200, obj: { ok: true, required: false, loggedIn: true, device: device || LOCAL_DEVICE } };
  }
  if (p === '/api/app/login' && method === 'POST') {
    return { status: 200, obj: { ok: true, local: true } };
  }

  if (p === '/api/auth/status' && method === 'GET') {
    return { status: 200, obj: Object.assign({ ok: true }, await getStatus(device)) };
  }
  if (p === '/api/auth/bind-cookie' && method === 'POST') {
    // ★ 已下线「粘贴 Cookie」登录：恒返回失败，前端 tab 也已移除
    const r = await bindCookie();
    return { status: 400, obj: r };
  }
  if (p === '/api/auth/sms/send' && method === 'POST') {
    const r = await sendLoginCode({ phone: body.phone, eid: body.eid, ua: body.ua });
    return { status: r.ok ? 200 : 400, obj: r };
  }
  if (p === '/api/auth/sms/verify' && method === 'POST') {
    const r = await loginBySms({ deviceToken: device, phone: body.phone, code: body.code });
    return { status: r.ok ? 200 : 400, obj: r };
  }
  if (p === '/api/auth/logout' && method === 'POST') {
    return { status: 200, obj: await logout(device) };
  }

  // 诊断
  if (p === '/api/diag/sms') {
    return { status: 200, obj: { ok: true, list: await diagList() } };
  }
  // ★★ 请求流水日志：把「每一次 outbound 请求 + 每次搜索动作」按时间倒序给出。
  //   这是用户要的那个"日志" —— 查询失败时把它发出来即可定位。
  if (p === '/api/diag/reqlog' && method === 'GET') {
    return { status: 200, obj: { ok: true, list: await reqLogList() } };
  }
  if (p === '/api/diag/reqlog/clear' && method === 'POST') {
    await kvDel('req:log');
    return { status: 200, obj: { ok: true } };
  }
  // ★ 会话诊断：一眼看出"这台设备到底登没登上、缺什么"（不返回 cookie 原文，只回键名与判定）
  if (p === '/api/diag/auth' && method === 'GET') {
    const own = await getSession(device || LOCAL_DEVICE);
    const cookie = (own && own.cookie) || '';
    const keyList = cookie.split(';').map((kv) => kv.split('=')[0].trim()).filter(Boolean);
    const ids = parseCookieIds(cookie);
    // ★★ 关键诊断：把 cookie 池的键名亮出来。
    //   erp321 的鉴权是 `u_sso_token` + `p_50` + `u_json` 的组合 ——
    //   缺任何一项都会得到 `{"code":-1,"msg":"未登录"}`。
    //   以前这个信息完全不可见，只能猜；现在"缺哪一项"一眼可见。
    let jarKeys = [];
    try { jarKeys = Object.keys(await jarLoad()); } catch (e) { jarKeys = []; }
    const mergedCookie = await (async () => {
      try { return jarMergeInto(cookie, await jarLoad(), true); } catch (e) { return cookie; }
    })();
    const mergedKeys = mergedCookie.split(';').map((kv) => kv.split('=')[0].trim()).filter(Boolean);
    return {
      status: 200, obj: {
        ok: true,
        hasSession: !!own,
        type: (own && own.type) || '',
        loginAt: (own && own.loginAt) || 0,
        cookieLen: cookie.length,
        cookieKeys: keyList.join(','),
        // ★ 实测登录响应里没有 u_id —— 展示位用 coid 顶替，避免诊断面板显示一个空的 uid
        uid: ids.uid || ids.coid, coid: ids.coid,
        hasSsoToken: keyList.indexOf('u_sso_token') >= 0,
        usable: personalUsable(own),
        // ★★ 第八轮新增：鉴权必需项是否齐全（这是 `未登录` 的直接判据）
        jarKeys: jarKeys.join(','),
        mergedKeys: mergedKeys.join(','),
        mergedLen: mergedCookie.length,
        hasP50: mergedKeys.indexOf('p_50') >= 0,
        hasUJson: mergedKeys.indexOf('u_json') >= 0,
        authReady: mergedKeys.indexOf('u_sso_token') >= 0 && mergedKeys.indexOf('p_50') >= 0 && mergedKeys.indexOf('u_json') >= 0,
        // ★★ 第十三轮：**网络栈形态**。这是"请求到底走没走出去"的总开关。
        //   `webview` = 还在用 WebView 的 fetch → 会被 erp321 的 CORS 掐死（Failed to fetch）；
        //   `native-capacitor` = 已走原生 HTTP 栈 → 绕过同源策略，请求真能发出去。
        //   若这里是 webview，说明 CapacitorHttp 补丁没生效，改多少 cookie 都是白改。
        fetchMode: fetchMode(),
        origin: (typeof location !== 'undefined' && location.origin) || '',
      },
    };
  }
  if (p === '/api/diag/sms/clear' && method === 'POST') {
    await kvDel('diag:sms');
    return { status: 200, obj: { ok: true } };
  }
  if (p === '/api/diag/session' && method === 'GET') {
    const own = await getSession(device || LOCAL_DEVICE);
    const oid = parseCookieIds((own && own.cookie) || '');
    return {
      status: 200, obj: {
        ok: true, device: device || LOCAL_DEVICE, mode: 'local-app',
        personal: own ? { type: own.type || '', hasCookie: !!own.cookie, uid: oid.uid, coid: oid.coid, usable: personalUsable(own), loginAt: own.loginAt || 0 } : null,
        shared: null,
        willUse: personalUsable(own) ? 'personal' : 'none',
        store: window.LocalStore && window.LocalStore.available ? 'localStorage' : 'memory',
      },
    };
  }

  // 单机版：无团队共享登录态
  if (p === '/api/global/status' && method === 'GET') {
    return { status: 200, obj: await getGlobalStatus() };
  }

  // 查询
  if (p === '/api/search' && method === 'POST') {
    const g = await gate();
    if (g) {
      // ★ 门禁拦下也要留痕 —— 否则"登录态没了"连一条日志都没有
      await reqLogPush({ kind: 'search-gate', kw: String(body.kw || '').slice(0, 60), code: (g.obj && g.obj.code) || '', status: g.status });
      return g;
    }
    try {
      const r = await searchInventory(device, String(body.kw || '').trim(), body.mode || 'both');
      // ★ 401 = 鉴权失效（引导重登）；502 = 网络层失败（引导查网络/重试）。
      //   两者混成一个状态码，前端就只能给一种引导 —— 那是错的方向。
      return {
        status: r.ok ? 200 : r.code === 'AUTH_REQUIRED' ? 401 : r.code === 'NETWORK_ERROR' ? 502 : 404,
        obj: r,
      };
    } catch (e) {
      // ★★ 兜底：searchInventory 里任何**没被预期到**的异常都在这里被捕获并留痕。
      //   以前这类异常会一路冒到 app.js 的 .catch，变成一句没有上下文的字符串，
      //   日志里干干净净 —— 那是最难查的一种失败。
      const msg = String((e && e.message) || e);
      await reqLogPush({
        kind: 'search-throw', kw: String(body.kw || '').slice(0, 60),
        err: msg.slice(0, 200), stack: String((e && e.stack) || '').slice(0, 300),
      });
      await diagPush({ step: 'search-throw', kw: String(body.kw || '').slice(0, 60), err: msg.slice(0, 200) });
      return { status: 500, obj: { ok: false, code: 'SEARCH_THROW', error: '查询异常：' + msg.slice(0, 120) } };
    }
  }

  // 店铺
  if (p === '/api/shops' && method === 'GET') {
    const g = await gate(); if (g) return g;
    // ★★ 2026-09-15 第十二轮：这里原来用 `resolveSession()` 拿**原始会话 cookie**，
    //   绕过了 `requireSession()` 的"会话 + cookie 池"合并。
    //   实证：`api.erp321.com` 家族接口在 cookie 缺 `u_sso_token` 时回
    //   `{"act":0,"code":-1,"msg":"未登录"}`（~33ms），而搜索走的 `apiweb` 域名
    //   同样情况回 `"token失效"` —— 两套文案不同，正是这个差异让真机诊断里
    //   「未登录」一直被误认为是搜索失败。统一走 requireSession，保证所有业务
    //   请求都带上池子里的鉴权项。
    const req = await requireSession(device);
    if (req.err) return { status: 401, obj: { ok: false, code: req.code || 'AUTH_REQUIRED', error: req.err } };
    const cfg = req.cfg;
    const r = await apiGetShops(cfg, req.cookie);
    if (r.ok && r.shops.length) await setConfig({ shops: r.shops });
    if (r.ok) return { status: 200, obj: { ok: true, shops: r.shops } };
    if (r.isAuthError) return { status: 401, obj: { ok: false, code: 'AUTH_REQUIRED', error: r.error } };
    return { status: 400, obj: { ok: false, error: r.error } };
  }

  // 同步 / 强制同步
  if (p === '/api/sync' && method === 'POST') {
    const g = await gate(); if (g) return g;
    const r = await syncInventory(device, body.skuIds, body.shopIds, String(body.kw || ''));
    return { status: r.ok ? 200 : r.code === 'AUTH_REQUIRED' ? 401 : 400, obj: r };
  }
  if (p === '/api/force-sync/open' && method === 'POST') {
    const g = await gate(); if (g) return g;
    const r = await forceSyncOpen(device, body.skuIds);
    return { status: r.ok ? 200 : r.code === 'AUTH_REQUIRED' ? 401 : 400, obj: r };
  }
  if (p === '/api/force-sync/close' && method === 'POST') {
    const g = await gate(); if (g) return g;
    const r = await forceSyncClose(device, body.skuIds);
    return { status: r.ok ? 200 : r.code === 'AUTH_REQUIRED' ? 401 : 400, obj: r };
  }

  // www 域会话健康检查（保活用，静默）
  if (p === '/api/www/ping' && method === 'GET') {
    const req = await requireSession(device);
    if (req.err) return { status: 200, obj: { ok: false, code: req.code || 'AUTH_REQUIRED' } };
    const r = await apiWwwPing(req.cookie, device);
    return {
      status: 200,
      obj: r.ok ? { ok: true } : {
        ok: false,
        code: r.isAuthError ? 'AUTH_REQUIRED' : (r.isNetError ? 'NETWORK_ERROR' : ''),
        error: r.error || '',
      },
    };
  }

  // 入库
  if (p === '/api/purchase/list' && method === 'GET') {
    const g = await gate(); if (g) return g;
    // ★ 第十二轮：同 /api/shops —— 改走 requireSession 以带上 cookie 池
    const req = await requireSession(device);
    if (req.err) return { status: 401, obj: { ok: false, code: req.code || 'AUTH_REQUIRED', error: req.err } };
    const r = await apiPurchaseList(req.cfg, req.cookie, Number(url.searchParams.get('days')) || 7, device);
    if (r.ok) return { status: 200, obj: { ok: true, list: r.list } };
    if (r.isAuthError) return { status: 401, obj: { ok: false, code: 'AUTH_REQUIRED', error: r.error } };
    return { status: 400, obj: { ok: false, error: r.error } };
  }
  const pd = p.match(/^\/api\/purchase\/detail\/(.+)$/);
  if (pd && method === 'GET') {
    const g = await gate(); if (g) return g;
    // ★ 第十二轮：同 /api/shops
    const req = await requireSession(device);
    if (req.err) return { status: 401, obj: { ok: false, code: req.code || 'AUTH_REQUIRED', error: req.err } };
    const r = await apiPurchaseDetail(req.cfg, req.cookie, decodeURIComponent(pd[1]).trim(), device);
    if (r.ok) return { status: 200, obj: { ok: true, items: r.items } };
    if (r.isAuthError) return { status: 401, obj: { ok: false, code: 'AUTH_REQUIRED', error: r.error } };
    return { status: 400, obj: { ok: false, error: r.error } };
  }

  // 记录
  if (p === '/api/history' && method === 'GET') {
    const g = await gate(); if (g) return g;
    return { status: 200, obj: { ok: true, list: await getDeviceHistory(device || LOCAL_DEVICE) } };
  }
  if (p === '/api/history' && method === 'DELETE') {
    const g = await gate(); if (g) return g;
    await clearDeviceHistory(device || LOCAL_DEVICE);
    return { status: 200, obj: { ok: true } };
  }

  // 配置
  if (p === '/api/config' && method === 'GET') {
    const g = await gate(); if (g) return g;
    return { status: 200, obj: { ok: true, config: await getConfig() } };
  }
  if (p === '/api/config' && method === 'POST') {
    const g = await gate(); if (g) return g;
    return { status: 200, obj: { ok: true, config: await setConfig(body) } };
  }

  return { status: 404, obj: { ok: false, error: '接口不存在: ' + p } };
}

// ===== END api-core =====

  // 暴露给前端：前端的 api() 直接调用这里，不再走网络
  window.JstApi = {
    dispatch: dispatch,
    verifyErpCookie: verifyErpCookie,
    fetchDeviceFingerprint: fetchDeviceFingerprint,
    localStore: window.LocalStore,
    device: LOCAL_DEVICE,
    // ★ 前端兜底异常也写进同一本流水账，保证"任何失败都有现场"
    diagNote: function (kind, extra) {
      try { return reqLogPush(Object.assign({ kind: kind }, extra || {})); } catch (e) { return null; }
    },
    // ★ 第十四轮：以下内部函数仅用于单测（`参考/unit-sms.cjs`）直接验证报文形状。
    //   真机调用链是 dispatch → apiPurchaseList/Detail → purchaseForm，
    //   把这两个暴露出来是为了让「入库回页面 HTML」这类报文级 bug 能在单测里红灯，
    //   而不是等装到手机上才暴露（第十四轮的教训）。前端不使用它们。
    __test: {
      purchaseForm: purchaseForm,
      parseAspxResp: parseAspxResp,
    },
  };
})();
