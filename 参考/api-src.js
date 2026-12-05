// ============================================================
// 聚水潭同步 · 移动版后端 — Netlify Functions 版
// 文件: netlify/functions/api.js  (redirect: /api/* → 本函数)
// 与本地版逻辑 1:1;三处平台适配:
//   - 存储: JSON 文件 → Netlify Blobs(getStore 'jst-kv')
//   - 入口: node http server → exports.handler(event)
//   - 限时: 同步函数 10s → 搜索四路 Promise.all 并行 + 备注联动 3 并发
// 部署: 项目根 netlify.toml + netlify/functions + public; 依赖仅 @netlify/blobs
// ============================================================

// ---------- Blobs 存储 ----------
// 手动 API 部署不会自动注入 Blobs 环境, 显式传 siteID+token:
//   token 优先读站点 env NETLIFY_AUTH_TOKEN; 否则用代码内嵌兜底(30 天有效期, 到期换新)
let _store = null;
let _storeErr = '';
try {
  const { getStore } = require('@netlify/blobs');
  const tok = process.env.NETLIFY_AUTH_TOKEN || 'nfp_ZNgjJYHDXnqEy1nQtsTXSUpPScyEqM9ee02e';
  _store = getStore({ name: 'jst-kv', siteID: process.env.NETLIFY_SITE_ID || '378fa98f-1c07-4177-a5ec-c52497630215', token: tok });
  _storeErr = 'ok';
} catch (e) { _storeErr = String((e && e.message) || e); }
function store() {
  if (_store && typeof _store.get === 'function') return _store;
  const g = globalThis.__jst_store;
  return g && typeof g.get === 'function' ? g : null;
}
async function kvGet(k) {
  try { const v = await store().get(k); return v == null ? null : String(v); } catch (e) { return null; }
}
async function kvPut(k, v) {
  try { await store().set(k, String(v)); } catch (e) { /* ignore */ }
}
async function kvDel(k) {
  try { await store().delete(k); } catch (e) { /* ignore */ }
}

// ---------- Web Crypto(node 20 全局) ----------
const wc = globalThis.crypto;
function randHex(bytes) {
  const b = new Uint8Array(bytes);
  wc.getRandomValues(b);
  return Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
}
function makeToken() { return randHex(16); }
function ttl() { return Date.now() + 30 * 24 * 3600 * 1000; }

// ---------- 传输层(node fetch) ----------
const UA_MOBILE = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36';
const UA_PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';

async function httpReq(method, url, headers, body, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs || 20000);
  const resp = await fetch(url, { method, headers, body, redirect: 'manual', signal });
  const text = await resp.text();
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
  return { status: resp.status, text, headers: h, setCookies };
}

async function jstPost(url, opts, bodyObj, rawFormStr) {
  const payload = rawFormStr || JSON.stringify(bodyObj);
  const headers = {
    'accept': 'application/json',
    'content-type': rawFormStr ? 'application/x-www-form-urlencoded; charset=UTF-8' : 'application/json; charset=utf-8',
    'u_sso_token': '',
    'gwfp': 'jst-quicksync-tool',
    'Referer': 'https://src.erp321.com/',
    'Origin': 'https://src.erp321.com',
    'user-agent': UA_MOBILE,
  };
  if (opts && opts.cookie) headers.cookie = opts.cookie;
  // ★ 2026-09-14：允许调用方收紧超时。默认 20s 远大于 Netlify 免费版 10s 硬限，
  //   意味着"内部超时"永远来不及触发，慢请求必然以平台 504 收场（用户看到白屏）。
  try { return await httpReq('POST', url, headers, payload, (opts && opts.timeoutMs) || 20000); }
  catch (e) { throw new Error('请求失败: ' + String((e && e.message) || e)); }
}

async function jstGet(url, opts) {
  const headers = { 'user-agent': UA_MOBILE };
  if (opts && opts.cookie) headers.cookie = opts.cookie;
  try { return await httpReq('GET', url, headers, null, 15000); }
  catch (e) { throw new Error('请求失败: ' + String((e && e.message) || e)); }
}

// ★ 登录身份：完全照抄 2026-09-04 真实浏览器 HAR（`pf.erp321.com.har` 里那次**登录成功**的请求）。
//   该 HAR 证明：成功组合 = Edge/Windows UA + body 里的 j_d_3=REAL_JD + 无 suffix 字段。
//   历史失败原因之一是「Android UA 配电脑 eid」这种不自洽混搭 —— 这里固定成一套自洽身份，发码/验证两步一致。
const LOGIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36 Edg/152.0.0.0';
function loginHeaders(extra) {
  return Object.assign({
    'accept': 'application/json, text/plain, */*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'content-type': 'application/json',
    'origin': 'https://pf.erp321.com',
    'referer': 'https://pf.erp321.com/',
    'sec-ch-ua': '"Chromium";v="152", "Not?A_Brand";v="24", "Microsoft Edge";v="152"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-site',
    'user-agent': LOGIN_UA,
  }, extra || {});
}
async function loginHttpPost(url, payload, extraHeaders) {
  try { return await httpReq('POST', url, loginHeaders(extraHeaders), JSON.stringify(payload), 15000); }
  catch (e) { throw new Error('登录请求失败: ' + String((e && e.message) || e)); }
}

async function fetchDeviceFingerprint() {
  try {
    const r = await httpReq('GET', 'https://pf.erp321.com/login.aspx', { 'user-agent': UA_MOBILE }, null, 10000);
    const cookie = r.setCookies;
    return { cookie, jd: getCookieVal(cookie, 'j_d_3'), vd: getCookieVal(cookie, 'v_d_144') };
  } catch (e) {
    return { cookie: '', jd: '', vd: '' };
  }
}
function getCookieVal(cookieStr, key) {
  const m = new RegExp('(?:^|;\\s*)' + key + '=([^;]+)').exec(cookieStr || '');
  return m ? m[1] : '';
}
// 从 cookie 里解出登录人姓名（u_name 是 URL 编码的，如 %e8%a4%9a%e6%96%87%e5%bb%ba → 褚文建）
function cookieAccountName(cookieStr) {
  try {
    const raw = getCookieVal(cookieStr, 'u_name');
    return raw ? decodeURIComponent(raw) : '';
  } catch (e) { return ''; }
}

// ---------- 解析与错误 ----------
function makeAuthError(detail) {
  return { error: detail ? 'Cookie已过期 (' + detail + ')' : 'Cookie已过期，请重新登录聚水潭', isAuthError: true };
}
function looksLikeLoginRedirect(status, text, headers) {
  if (status === 401 || status === 403 || status === 302) return true;
  if (/<html|login-page|请登录/i.test(text || '')) return true;
  const loc = headers && headers.location;
  return !!(loc && /login|signin/i.test(loc));
}
function parseJsonResp(status, text, headers) {
  if (looksLikeLoginRedirect(status, text, headers)) return { ok: false, isAuthError: true, error: makeAuthError().error };
  let clean = text || '';
  const pipe = clean.indexOf('|');
  if (pipe > 0 && /^\d+$/.test(clean.substring(0, pipe))) clean = clean.substring(pipe + 1);
  let data;
  try { data = JSON.parse(clean); } catch (e) { return { ok: false, error: '响应无法解析 (HTTP ' + status + ')' }; }
  const code = data.code !== undefined ? data.code : data.Code;
  const msg = data.msg || data.message || data.Message || '';
  if (code !== undefined && code !== 0) {
    if (/登录|认证|token|过期|失效|未登/i.test(msg) || code === -100 || code === 401 || code === 403) {
      return { ok: false, isAuthError: true, error: makeAuthError('[' + code + '] ' + msg).error };
    }
    return { ok: false, error: '接口返回错误 [' + code + ']: ' + msg };
  }
  return { ok: true, data };
}
function parseAspxResp(status, text, headers) {
  if (looksLikeLoginRedirect(status, text, headers)) return { ok: false, isAuthError: true, error: makeAuthError().error };
  let clean = text || '';
  const pipe = clean.indexOf('|');
  if (pipe > 0 && /^\d+$/.test(clean.substring(0, pipe))) clean = clean.substring(pipe + 1);
  let outer;
  try { outer = JSON.parse(clean); } catch (e) {
    if (/<html|登录|login/i.test(clean)) return { ok: false, isAuthError: true, error: makeAuthError().error };
    return { ok: false, error: '响应格式异常 (HTTP ' + status + ')' };
  }
  if (!outer.IsSuccess) return { ok: false, error: outer.ExceptionMessage || '接口返回失败' };
  let inner = outer.ReturnValue;
  if (typeof inner === 'string') { try { inner = JSON.parse(inner); } catch (e) { /* ignore */ } }
  const datas = (inner && (inner.datas || (inner.dp && inner.dp.datas))) || [];
  return { ok: true, datas: Array.isArray(datas) ? datas : [] };
}

// ---------- URL 与请求体工厂 ----------
const enc = (v) => encodeURIComponent(v == null ? '' : v);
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
    shopIds: (shopIds || []).map(String),
    ignore: c.ignore !== false,
    noInventorySyncZero: c.noInventorySyncZero || false,
    isIgnoreCheckItemSkuSyncStockSetting: c.isIgnoreCheckItemSkuSyncStockSetting !== false,
    ids: idsWrap(skuIds),
    filterType: c.filterType || 1,
  };
}
function fsData(c, skuIds) {
  return { combineSkuIds: [], ids: idsWrap(skuIds), filterType: c.filterType || 1, isIgnoreCheckItemSkuSyncStockSetting: true };
}
// 查询字段白名单(精简版, 只留前端实际渲染/店铺映射用到的字段——响应体积小, 跨洋传输快)
// ★ 2026-09-14 提速：砍掉两个前端从未使用的字段（`supplier_name` / `category`，全仓库 0 引用），
//   减少 erp321→后端 的传输量。`pic_big` 保留（前端放大灯箱要用）。
const QUERY_FLDS = ['pic', 'i_id', 'name', 'properties_value', 'orderable', 'sku_id', 'short_name', 'sale_price', 'remark', 'sku_code', 'pic_big'];

// ★ 2026-09-14 提速：并发上限映射。原来的"分块 for + await"会让 N 个请求按 ceil(N/3) 波串行跑完，
//   每波都要吃一次跨境往返；改成受控并发一次性铺开，把波数从 N/3 压到 N/LIMIT。
async function mapLimit(items, limit, fn) {
  const arr = items || [];
  const out = new Array(arr.length);
  let next = 0;
  const workers = new Array(Math.max(1, Math.min(limit, arr.length))).fill(0).map(async () => {
    for (;;) {
      const i = next++;
      if (i >= arr.length) return;
      out[i] = await fn(arr[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}
// ★ 2026-09-14 提速：整批"截止时间"。Netlify 免费版函数 10s 硬杀，
//   内部若不给截止，超时就会变成用户看到的 504（连部分结果都拿不到）。
//   到点未返回的置为 null，由调用方降级处理 → 宁可"结果不全 + 明确告知"，也不要白屏 504。
function settleByDeadline(promises, ms) {
  const guard = new Promise((resolve) => setTimeout(() => resolve(null), ms));
  return Promise.all((promises || []).map((p) => {
    const safe = Promise.resolve(p).catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
    return Promise.race([safe, guard]);
  }));
}
const SEARCH_DEADLINE_MS = 6800;      // 整体截止（< 平台 10s，留出序列化与网络回程余量）
const SEARCH_CALL_TIMEOUT_MS = 6200;  // 单次 erp321 调用超时
const LINK_CONCURRENCY = 8;           // 备注联动并发上限

// ============================================================
// 存储层(Blobs)
//  key: cfg / s:<token> / u:<token>{shopMap,history} / p:<token> / m:<phone>{cid,lastSentAt}
// ============================================================
const DEFAULTCFG = {
  uid: '', coid: '', owner_co_id: '', authorize_co_id: '',
  shops: [{ id: 20701050, name: '店铺1' }],
  appPasscode: '', adminKey: '', ignore: true, noInventorySyncZero: false,
  isIgnoreCheckItemSkuSyncStockSetting: true, filterType: 1,
  pageSize: 200, purchasePollInterval: 0, mockMode: false,
};
const pickConfig = {
  uid: (v) => String(v || ''), coid: (v) => String(v || ''),
  owner_co_id: (v, c) => String(v || c.coid || ''),
  authorize_co_id: (v, c) => String(v || c.coid || ''),
  shops: (v, c) => Array.isArray(v) ? v : c.shops,
  appPasscode: (v, c) => typeof v === 'string' ? v.trim() : c.appPasscode,
  adminKey: (v, c) => typeof v === 'string' ? v.trim() : c.adminKey,
  ignore: (v, c) => typeof v === 'boolean' ? v : c.ignore,
  noInventorySyncZero: (v, c) => typeof v === 'boolean' ? v : c.noInventorySyncZero,
  isIgnoreCheckItemSkuSyncStockSetting: (v, c) => typeof v === 'boolean' ? v : c.isIgnoreCheckItemSkuSyncStockSetting,
  filterType: (v, c) => v != null ? Number(v) || 1 : c.filterType,
  pageSize: (v, c) => v != null ? Number(v) || 200 : c.pageSize,
  purchasePollInterval: (v, c) => v != null ? Number(v) || 0 : c.purchasePollInterval,
};
async function getConfig() {
  const raw = await kvGet('cfg');
  let c = {};
  try { c = raw ? JSON.parse(raw) : {}; } catch (e) { c = {}; }
  return Object.assign({}, DEFAULTCFG, c);
}
async function setConfig(cfg) {
  const cur = await getConfig();
  const next = Object.assign({}, cur);
  Object.keys(pickConfig).forEach((k) => {
    if (cfg[k] !== undefined) next[k] = pickConfig[k](cfg[k], cur);
  });
  await kvPut('cfg', JSON.stringify(next));
  return next;
}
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

// ★★ 全团队共用登录态（2026-09-12 定稿：手动维护 → 用户登录自动广播）
//   演进：① 后台托管 + 管理页手动更新（已移除）→ ② Cookie 写死兜底 → ③ **当前**：用户登录自动广播
//   工作方式：
//     · getSharedSession()：优先读 Blobs `gsess`（由「任意用户验证码登录成功」自动写入），
//       没有再退回代码里的种子常量 FALLBACK_COOKIE（首次冷启动兜底）。
//     · publishSharedSession()：**任何一个用户用手机号验证码登录成功**后，自动把新会话广播成
//       全员共用登录态 —— 于是其他同事**下次打开就能直接用**，无需管理员操作、也无需重新部署。
//     · 写入前有四重保险：cookie 完整（含 u_id/u_co_id）→ coid 与当前配置一致 →
//       apiweb(SKU) 只读探针通过 → www(入库) 探针通过。任何一步不过就只记不写，
//       绝不让一次坏登录把全员搞挂；用户自己的个人会话不受影响。
//     · 登出只清个人登录态，不会动这份共用登录态。
//     · /api/global/status 保留为**只读**状态查询；写入/清除接口（/api/global/cookie、/api/global/clear）已删除。
const FALLBACK_COOKIE = '_ati=1873320662412; _gi=-310; u_ssi=; u_drp=0; u_r=41; jump_env=www; tmp_gray=1; jump_isgray=1; u_shop=0; u_env_xts=www; j_d_3=; v_d_144=; isLogin=true; u_lastLoginType=wx; 3AB9D23F7A4B3C9B=WGZ4MQZEFTJ2T4OTCHPIVCVNBUVVLN33U3RU2BPIYVJX3AD5UM7J6WU7EOXA7BPVAN6HTXB526JC6GNOALLNOLWK2Y; u_name=%e8%a4%9a%e6%96%87%e5%bb%ba; u_lid=17633943419; u_co_name=%e9%95%bf%e8%91%9b%e7%88%b1%e8%b4%ad%e5%b0%8f%e8%84%9a%e4%b8%ab%e5%ad%95%e5%a9%b4%e7%94%a8%e5%93%81%e5%ba%97; u_cid=134333923373784339; u_sso_token=CS@b2b656577f8d4ab69e03b55ff6797461; u_id=18213826; u_co_id=10541341; p_50=914B68FE2F7291AC9BA54B2F0F6444B4639245443373791155%7c10541341; u_env=www; u_json=%7b%22t%22%3a%222026-9-11+15%3a18%3a00%22%2c%22co_type%22%3a%22%e6%a0%87%e5%87%86%e5%95%86%e5%ae%b6%22%2c%22proxy%22%3anull%2c%22ug_id%22%3a%22%22%2c%22dbc%22%3a%221353%22%2c%22tt%22%3a%2292%22%2c%22apps%22%3a%221.4.7.8.15.152%22%2c%22pwd_valid%22%3a%220%22%2c%22ssi%22%3a%22%22%2c%22sign%22%3a%224853483.97852D089FC344A3AAE5BE83A7D93738%2cc164fa21c437a57ef81bb2462649cdb7%22%7d; tfstk=gmGKi8DnIhxH7HO6D6vik0oVm9Ti9d0FKDufZuqhFcntzm2SK8VufRaujXqn-W_EQm0ftXvUZ_FUa7tDmIA0-2PzNVBHhKEE5VzWSy_gOnXQa7tDjrdfpNNrxfZ_8Wg6Wz4VNwi5NCTTkrF5O81CCGZaP7N7Fyw_Cy4zPTZSVVTTzlZ7N7i71FUzfuN7NbmFyuR3V_nRZAQaeHENN_GTJR9iRl1TrfULpogI9_153yeLc2Z9xBwFwRgzeb7Pw8uI30zjAMt0L4MtXyFJs9NjWYiY7XOcvPkn5qqska5r8Wht6Yw9RBgT9kem1-QdFWHSYbeEpa8q5WiZ3oyBQhzttj280RI6AV0TA-H-xh57xx3sX-cGjsVrbYi7ycsd47hmMlKhmoUlpFLOUTyQ7f0UitXya610WoYinTWzI1UTmFLOUTyQ7PEDS2BPURfO.';
const FALLBACK_ACCOUNT = '长葛爱购小脚丫孕妇用品店';
const FALLBACK_UID = '18213826';
const FALLBACK_COID = '10541341';
const FALLBACK_FROZEN_AT = 1789168800000; // 2026-09-12 07:20 (CST) 固化时刻，仅用于界面展示
// 种子兜底登录态（Blobs 里还没有 gsess 时用；不做过期判断——真失效时 erp321 返回 401 会触发引导登录）
function getFallbackSession() {
  if (!FALLBACK_COOKIE) return null;
  return {
    type: 'seed', source: 'seed', account: FALLBACK_ACCOUNT, uid: FALLBACK_UID, coid: FALLBACK_COID,
    cookie: FALLBACK_COOKIE, updatedAt: FALLBACK_FROZEN_AT,
  };
}
async function setSharedSession(s) { await kvPut('gsess', JSON.stringify(s)); return s; }
// 全团队共用登录态：优先「用户登录自动广播」的那份，否则退回代码种子
async function getSharedSession() {
  try {
    const raw = await kvGet('gsess');
    if (raw) {
      const s = JSON.parse(raw);
      if (s && s.cookie) {
        // 'user-login' = 由某位同事登录后自动广播；'manual' = 历史遗留（旧的手动托管写入）
        const src = s.loginBy ? 'user-login' : (s.type === 'global' ? 'manual' : 'user-login');
        return Object.assign({}, s, { source: src });
      }
    }
  } catch (e) { /* ignore */ }
  return getFallbackSession();
}
// ★ 把某个用户成功登录后的会话广播为全团队共用登录态。
//   目的：任何一人登录成功 → 其他人下次打开即可直接使用，全程零管理员操作、零重新部署。
//   三重保险后才写：cookie 完整（含 u_id/u_co_id）→ coid 与当前配置一致 → 真机只读探针校验通过。
async function publishSharedSession(sess, who) {
  if (!sess || !sess.cookie) return { ok: false, reason: 'NO_COOKIE' };
  const ids = parseCookieIds(sess.cookie);
  if (!ids.uid || !ids.coid) return { ok: false, reason: 'COOKIE_INCOMPLETE' };
  const cfg = await getConfig();
  // 防止把「别的公司账号」广播给全员：coid 不一致就不写（用户自己的会话照常可用）
  if (cfg.coid && String(cfg.coid) !== String(ids.coid)) return { ok: false, reason: 'COID_MISMATCH' };
  const vf = await verifyErpCookie(sess.cookie);
  if (!vf.ok) return { ok: false, reason: 'VERIFY_FAILED', error: vf.error };
  // 第二重探针：入库列表走 www.erp321.com（与 SKU 查询的 apiweb 不同域）。
  // 只过 apiweb 就广播，可能出现"商品能查、入库挂掉"的半坏状态 —— 对全员不可接受，所以两域都要探通。
  const pl = await apiPurchaseList(cfg, sess.cookie, 1);
  if (!pl || !pl.ok) return { ok: false, reason: 'PURCHASE_PROBE_FAILED', error: (pl && pl.error) || '入库接口不可用' };
  await setSharedSession({
    type: 'shared', account: sess.account || '', uid: ids.uid, coid: ids.coid,
    cookie: sess.cookie, updatedAt: Date.now(), loginBy: String(who || ''),
  });
  return { ok: true, total: vf.total, purchaseCount: (pl.list || []).length };
}
// ★ 个人登录态是否"可用"：cookie 必须同时含 u_id 与 u_co_id。
//   背景（2026-09-12 实测）：修复前的短信登录，erp321 的 Set-Cookie 只回了
//   u_name / u_lid / _gi / j_d_3，**不含 u_id / u_co_id**（这两个只在响应体 cookie 里）。
//   这种残缺会话一旦被优先选中，那台设备会永远报 AUTH_REQUIRED，
//   而其他同事走团队共用登录态却一切正常 —— 现象极难排查（"就我这台不行"）。
//   所以：残缺会话直接视同不存在，自然回退到团队共用登录态。
function personalUsable(s) {
  if (!s || !s.cookie) return false;
  const ids = parseCookieIds(s.cookie);
  return !!(ids.uid && ids.coid);
}
// ★ 会话解析：优先个人登录态（手机验证码 / 粘贴 Cookie），残缺或没有则用共用登录态（用户广播 → 代码种子）
async function resolveSession(tok) {
  const own = await getSession(tok);
  if (personalUsable(own)) return own;
  return await getSharedSession();
}
async function getUserData(tok) {
  const raw = await kvGet('u:' + tok);
  if (raw) { try { const u = JSON.parse(raw); if (u && u.shopMap && u.history) return u; } catch (e) { /* ignore */ } }
  const fresh = { shopMap: {}, history: [] };
  await kvPut('u:' + tok, JSON.stringify(fresh));
  return fresh;
}
async function getShopMap(tok) { const u = await getUserData(tok); return (u && u.shopMap) || {}; }
async function rememberShopsForItem(tok, keyword, shopIds) {
  if (!tok || !keyword || !shopIds || !shopIds.length) return;
  const u = await getUserData(tok);
  u.shopMap[keyword] = shopIds;
  const keys = Object.keys(u.shopMap);
  if (keys.length > 5000) keys.slice(0, keys.length - 5000).forEach((k) => delete u.shopMap[k]);
  await kvPut('u:' + tok, JSON.stringify(u));
}
async function getDeviceHistory(tok) { const u = await getUserData(tok); return (u && u.history) || []; }
async function addDeviceHistory(tok, h) {
  if (!tok) return;
  const u = await getUserData(tok);
  u.history.unshift(h);
  if (u.history.length > 500) u.history.length = 500;
  await kvPut('u:' + tok, JSON.stringify(u));
}
async function clearDeviceHistory(tok) {
  const u = await getUserData(tok);
  u.history = [];
  await kvPut('u:' + tok, JSON.stringify(u));
}
async function getPassed(tok) { const raw = await kvGet('p:' + tok); return !!raw; }
async function markPassed(tok) { if (tok) await kvPut('p:' + tok, String(Date.now())); }
async function smsGet(phone) {
  const raw = await kvGet('m:' + phone);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}
async function smsSet(phone, rec) { await kvPut('m:' + phone, JSON.stringify(rec)); }

// ---------- 短信登录诊断留痕 ----------
// erp321 对"号码没绑/收不到码"和"验证码输错"返回同一个 10013，从错误文案分不出原因。
// 所以把发码/验证两步的原始往返（HTTP 码、业务码、服务端原话、cid、UA）留痕，出问题一查便知。
async function diagPush(entry) {
  try {
    const raw = await kvGet('diag:sms');
    let arr = [];
    try { arr = raw ? JSON.parse(raw) : []; } catch (e) { arr = []; }
    arr.unshift(Object.assign({ at: new Date().toISOString() }, entry));
    if (arr.length > 20) arr = arr.slice(0, 20);
    await kvPut('diag:sms', JSON.stringify(arr));
  } catch (e) { /* 诊断写入失败绝不影响主流程 */ }
}
async function diagList() {
  const raw = await kvGet('diag:sms');
  try { return raw ? JSON.parse(raw) : []; } catch (e) { return []; }
}

// ============================================================
// 认证与会话
// ============================================================
const LOGIN_API = 'https://api.erp321.com/usercenter/AuthApi/WebLogin/';
const REAL_JD = 'WGZ4MQZEFTJ2T4OTCHPIVCVNBUVVLN33U3RU2BPIYVJX3AD5UM7J6WU7EOXA7BPVAN6HTXB526JC6GNOALLNOLWK2Y';
// v_d_144 = 13位毫秒时间戳_32hex，且第 a 位(hex)被校验半字节覆盖。纯本地算法（照抄生产 VipMarketClentId，
// 已从 pf.erp321.com 登录页 chunk 逆向验证）：服务端按 ts 数字和校验位验真，过期 ts 或篡改值会被拒。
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
  return { uid: getCookieVal(cookie, 'u_id'), coid: getCookieVal(cookie, 'u_co_id') };
}
// Cookie 有效性自检（只读探针，不写任何数据）：打一发 pageSize=1 的 SKU 查询判定会话是否存活。
// 目的：粘贴 Cookie 时立即给出"有效/已失效"，避免"绑定成功但查不出来"。
const PROBE_UA = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36';
async function verifyErpCookie(cookie) {
  const ids = parseCookieIds(cookie);
  const uid = ids.uid || '';
  const coid = ids.coid || '';
  if (!uid || !coid) return { ok: false, error: 'Cookie 里缺少 u_id / u_co_id，请复制登录后的完整 Cookie' };
  const url = 'https://apiweb.erp321.com/webapi/ItemApi/ItemSku/GetPageListV2?__from=web_component&owner_co_id=' + coid + '&authorize_co_id=' + coid;
  const payload = {
    ip: '', uid, coid,
    page: { currentPage: 1, pageSize: 1, pageAction: 1 },
    data: { sku_type: 1, queryFlds: ['i_id'], orderBy: '', enabled: '1', sku_id: '', c_id: '' },
  };
  try {
    const ctl = new AbortController();
    const tm = setTimeout(() => ctl.abort(), 12000);
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Accept': 'application/json',
        'Cookie': cookie,
        'User-Agent': PROBE_UA,
        'Referer': 'https://src.erp321.com/',
      },
      body: JSON.stringify(payload),
      signal: ctl.signal,
    });
    clearTimeout(tm);
    const text = await resp.text();
    let j = null;
    try { j = JSON.parse(text); } catch (e) { /* 非 JSON */ }
    if (!j) return { ok: false, error: '校验失败：接口返回非 JSON（HTTP ' + resp.status + '）' };
    const msg = String(j.msg || '');
    if (/token失效|登录失效|未登录|请登录|无效/.test(msg)) {
      return { ok: false, error: 'Cookie 已失效（' + msg + '），请重新登录 erp321 后复制新的 Cookie' };
    }
    if (j.code === 0 || j.data != null) return { ok: true, uid, coid, total: (j.data && j.data.total) || 0 };
    return { ok: false, error: '校验未通过：' + (msg || ('code=' + j.code)) };
  } catch (e) {
    const m = String((e && e.message) || e);
    return { ok: false, error: /abort/i.test(m) ? '校验请求超时，请稍后重试' : '校验请求失败：' + m };
  }
}
async function bindCookie({ deviceToken, account, cookie }) {
  if (!deviceToken) return { ok: false, error: '缺少设备标识，请刷新页面重试' };
  const c = String(cookie || '').trim();
  if (!c || !/=/i.test(c)) return { ok: false, error: 'Cookie 内容为空或格式不对，请完整复制' };
  if (c.length < 40) return { ok: false, error: 'Cookie 过短，请复制完整的 Cookie 值' };
  // 先校验再落库
  const vf = await verifyErpCookie(c);
  if (!vf.ok) return { ok: false, error: vf.error };
  const s = { type: 'cookie', account: String(account || '').trim() || 'erp321', cookie: c, loginAt: Date.now(), expiresAt: ttl() };
  await setSession(deviceToken, s);
  const cfg = await getConfig();
  await setConfig({
    uid: vf.uid || cfg.uid, coid: vf.coid || cfg.coid,
    owner_co_id: vf.coid || cfg.owner_co_id, authorize_co_id: vf.coid || cfg.authorize_co_id,
    shops: cfg.shops, appPasscode: cfg.appPasscode, mockMode: cfg.mockMode,
  });
  // ★ 同样广播给全团队（已有 verify 校验 + coid 一致性保护，失败只跳过、不影响本次绑定）
  let sharedRes = null;
  try { sharedRes = await publishSharedSession(s, s.account); }
  catch (e) { sharedRes = { ok: false, reason: 'EXCEPTION' }; }
  await diagPush({ step: 'publish', phone: '', via: 'cookie', sharedOk: sharedRes && sharedRes.ok ? 1 : 0, reason: (sharedRes && sharedRes.reason) || '' });
  return { ok: true, user: { account: s.account, uid: vf.uid, coid: vf.coid, via: 'cookie' }, shared: !!(sharedRes && sharedRes.ok) };
}
async function sendLoginCode({ phone, eid, ua }) {
  if (!phone || !/^1\d{10}$/.test(phone)) return { ok: false, error: '请输入正确的手机号' };
  const rec = await smsGet(phone);
  const now = Date.now();
  if (rec && rec.lastSentAt && now - rec.lastSentAt < 60000) {
    const wait = Math.ceil((60000 - (now - rec.lastSentAt)) / 1000);
    return { ok: false, error: '获取太频繁，请 ' + wait + ' 秒后再试', code: 'COOLDOWN' };
  }
  // j_d_3 = 前端(真浏览器)采集的京东 eid，每人/每设备专属；缺失才回退共享 REAL_JD(不稳，仅兜底)
  const jd = (eid && String(eid).trim().length >= 32) ? String(eid).trim() : REAL_JD;
  // ★ UA 必须"与采集 eid 的浏览器一致"且"发码/验证两步同一个"。
  //   原实现发码用 PC UA(Chrome152/Win)、验证用前端安卓 UA —— 两步 UA 不同属明显风控可疑信号。
  const realUa = (ua && String(ua).length > 20) ? String(ua) : UA_MOBILE;
  await smsSet(phone, { cid: rec ? rec.cid : '', jd, jar: rec ? rec.jar : '', ua: realUa, lastSentAt: now });
  try {
    const r = await loginHttpPost(LOGIN_API + 'SendVerificationV2', { data: { mobile: phone } });
    let data = null;
    try { data = JSON.parse(r.text); } catch (e) { /* ignore */ }
    const code = data && data.code !== undefined ? data.code : -1;
    const d = (data && data.data) || {};
    const cid = d.cid || d.cId || d.id || (data && (data.cid || data.cId));
    await diagPush({
      step: 'send', phone, sentUA: LOGIN_UA.slice(0, 70), phoneUA: String(realUa).slice(0, 70),
      eidLen: jd ? jd.length : 0, eidIsShared: jd === REAL_JD ? 1 : 0,
      http: r.status, bizCode: code, cid: cid || '',
      jarLen: r.setCookies ? r.setCookies.length : 0,
      serverMsg: (data && (data.msg || d.result)) || '',
      raw: String(r.text).slice(0, 400),
    });
    if (code !== 0) {
      const m = (data && (data.msg || data.message)) || '发送失败';
      // 实测业务码含义：10001=发码太频繁 / 10010=短信发送失败(号码未绑或通道故障) / 10013=验证码或号码错
      const hint = (code === 10001 || /频繁/.test(m)) ? '（发码频率限制，等 1~2 分钟再试）'
        : (code === 10010) ? '（该号码多半未绑定为 erp321 登录手机号，或短信通道故障）' : '';
      return { ok: false, error: m + hint + ' (' + r.status + ')', debug: data };
    }
    // ★ 保存完整会话上下文：cid + eid + 发码响应 Set-Cookie(jar) + 前端真实 UA（验证时原样带回）
    await smsSet(phone, { cid: cid || '', jd, jar: r.setCookies || '', ua: realUa, lastSentAt: now });
    return { ok: true, msg: '验证码已发送到 ' + phone + '（5 分钟内有效）', debug: data };
  } catch (e) {
    await diagPush({ step: 'send', phone, error: String((e && e.message) || e) });
    return { ok: false, error: '发送失败：' + String((e && e.message) || e) };
  }
}
// ★ 2026-09-12 实证根因：**绝对不能传 suffix**。
//   同一 cid、同一验证码下逐变体对照（本机国内 IP 直打 erp321）：
//     不带 suffix → {"code":10013,"act":5,"data":null,...}        (137 B，与真浏览器填错码完全一致)
//     带 suffix:"19" → {"code":10013,"act":5,"data":"1",...}      (136 B，与历史线上失败报文完全一致)
//   只要出现 suffix，服务端就切到「账号验证」分支，必然失败。j_d_3 / v_d_144 则实测无论真假都不影响结果。
async function loginBySms({ deviceToken, phone, code }) {
  if (!deviceToken) return { ok: false, error: '缺少设备标识' };
  if (!phone || !code) return { ok: false, error: '请输入手机号和验证码' };
  const rec = await smsGet(phone);
  if (!rec || !rec.cid) return { ok: false, error: '请先点击"获取验证码"' };
  const cid = rec.cid;
  const jd = rec.jd || REAL_JD;          // 采集时的 eid（无则共享兜底）
  const jar = rec.jar || '';             // 发码会话 cookie，验证时原样带回
  const realUa = rec.ua || UA_MOBILE;    // 与发码时同一个 UA
  const vd = genVd();                    // 提交时现算 v_d_144（固定旧值会被服务端拒）
  // ★ HAR 里的成功请求**没有 suffix 字段**（登录页虽然 UI 上要填手机号后2位，但最终提交未带）→ 照原样不带，避免多传字段被判异常。
  try {
    const payload = { data: { mobile: phone, verificationCode: String(code).trim(), cid, j_d_3: jd, v_d_144: vd } };
    const extra = {};
    if (jar) extra.cookie = jar;
    const r = await loginHttpPost(LOGIN_API + 'VerificationV2', payload, extra);
    let data = null;
    try { data = JSON.parse(r.text); } catch (e) { /* ignore */ }
    const biz = data && data.code !== undefined ? data.code : -1;
    await diagPush({
      step: 'verify', phone, codeLen: String(code).trim().length, sentUA: LOGIN_UA.slice(0, 70),
      phoneUA: String(realUa).slice(0, 70), cid: cid || '', hasJar: jar ? 1 : 0, jarLen: jar ? jar.length : 0,
      http: r.status, bizCode: biz,
      serverMsg: (data && (data.msg || data.message)) || '',
      gotCookie: r.setCookies ? r.setCookies.slice(0, 120) : '',
      raw: String(r.text).slice(0, 400),
    });
    if (biz !== 0) return { ok: false, error: ((data && (data.msg || data.message)) || '登录失败') + '（' + r.status + '）', debug: data };
    const d = (data && data.data) || {};
    // ★ 短信登录成功的响应体里**同时**带了一份 cookie 键值（u_id / u_co_id / u_cid / u_name / ...）。
    //   Set-Cookie 未必包含 u_id / u_co_id，而 verifyErpCookie 与「广播给全团队」都依赖它们；
    //   缺了会被判「会话不完整」→ 广播静默失效。所以这里把两边合并成一份完整会话 cookie（缺什么补什么）。
    let cookieStr = r.setCookies || '';
    try {
      const ck = (data && data.cookie) || null;
      if (ck && typeof ck === 'object') {
        ['u_id', 'u_co_id', 'u_cid', 'u_name', 'u_lid', 'u_co_name'].forEach((k) => {
          const v = ck[k] === undefined || ck[k] === null ? '' : String(ck[k]);
          if (v && !new RegExp('(?:^|;\\s*)' + k + '=').test(cookieStr)) cookieStr += (cookieStr ? '; ' : '') + k + '=' + v;
        });
      }
    } catch (e) { /* ignore */ }
    const s = {
      type: 'sms', phone,
      account: cookieAccountName(cookieStr) || d.uName || d.userName || d.account || phone,
      cookie: cookieStr,
      loginAt: Date.now(), expiresAt: ttl(), extra: data,
    };
    await setSession(deviceToken, s);
    // 短信登录成功后，若 cookie 含 u_id/u_co_id 则自动写入配置（否则业务查询仍缺账号信息）
    try {
      const ids = parseCookieIds(s.cookie);
      if (ids.uid || ids.coid) {
        const cfg = await getConfig();
        await setConfig({
          uid: cfg.uid || ids.uid, coid: cfg.coid || ids.coid,
          owner_co_id: cfg.owner_co_id || ids.coid, authorize_co_id: cfg.authorize_co_id || ids.coid,
          shops: cfg.shops, appPasscode: cfg.appPasscode, mockMode: cfg.mockMode,
        });
      }
    } catch (e) { /* 配置写入失败不影响登录结果 */ }
    // ★ 广播为全团队共用登录态：谁先登录成功，其他同事下次打开就都能直接用。
    //   失败只记不写（绝不影响本次登录结果）——典型原因：探针校验没过 / coid 不一致。
    let sharedRes = null;
    try { sharedRes = await publishSharedSession(s, s.account || phone); }
    catch (e) { sharedRes = { ok: false, reason: 'EXCEPTION', error: String((e && e.message) || e) }; }
    await diagPush({
      step: 'publish', phone, sharedOk: sharedRes && sharedRes.ok ? 1 : 0,
      reason: (sharedRes && sharedRes.reason) || '', total: (sharedRes && sharedRes.total) || 0,
      cookieLen: String(s.cookie || '').length,
      error: (sharedRes && sharedRes.error) || '',
    });
    return {
      ok: true, user: { phone, account: s.account },
      shared: !!(sharedRes && sharedRes.ok), sharedReason: (sharedRes && sharedRes.reason) || '',
    };
  } catch (e) {
    return { ok: false, error: '登录请求失败：' + String((e && e.message) || e) };
  }
}
async function logout(deviceToken) { await clearSession(deviceToken); return { ok: true }; }
async function getStatus(deviceToken) {
  const own = await getSession(deviceToken);
  // 与 resolveSession 保持同一套判断，否则会出现「界面说已登录、一查就 401」的错位
  const useOwn = personalUsable(own);
  const s = useOwn ? own : (await getSharedSession());
  if (!s) return { loggedIn: false, reason: 'NOT_BOUND' };
  return {
    loggedIn: true,
    user: s.phone ? { phone: s.phone } : { account: s.account },
    via: useOwn ? s.type : 'shared',
    fallback: !useOwn,  // 没有（或残缺）个人登录态，正在使用全团队共用登录态
    shared: !useOwn,    // 兼容旧字段
    realCookie: !!s.cookie,
    personalDropped: !!(own && !useOwn), // 有个人会话但残缺被忽略，用于排查
  };
}

async function getGlobalStatus() {
  const s = await getSharedSession();
  if (!s) return { enabled: false };
  return {
    enabled: true, fallback: s.source === 'seed', source: s.source || 'seed',
    account: s.account, uid: s.uid, coid: s.coid, updatedAt: s.updatedAt,
    loginBy: s.loginBy || '',
  };
}
async function loginApp({ deviceToken, passcode }) {
  if (!deviceToken) return { ok: false, error: '缺少设备标识' };
  const cfg = await getConfig();
  if (!cfg.appPasscode) { await markPassed(deviceToken); return { ok: true, user: { name: 'user' }, required: false }; }
  if (String(passcode || '').trim() !== String(cfg.appPasscode)) return { ok: false, error: '访问口令错误' };
  await markPassed(deviceToken);
  return { ok: true, user: { name: 'user' } };
}
async function getAppStatus(deviceToken) {
  const cfg = await getConfig();
  const required = !!cfg.appPasscode;
  return { loggedIn: !required || await getPassed(deviceToken), required };
}

// ============================================================
// erp 业务
// ============================================================
async function requireSession(token) {
  if (!token) return { err: '缺少设备标识', code: 'DEVICE_REQUIRED' };
  const s = await resolveSession(token); // 优先个人登录态，否则全团队共用登录态（用户广播 → 代码种子）
  if (!s) return { err: '登录态已失效，请用手机号验证码登录（任一同事登录成功后全团队自动恢复）', code: 'AUTH_REQUIRED' };
  const cfg = await getConfig();
  return { cfg, cookie: s.cookie, account: s.account || '' };
}
async function apiGetSkuPageList(cfg, cookie, kw, page, mode, timeoutMs) {
  const body = shell(cfg, {
    page: { currentPage: page || 1, pageSize: cfg.pageSize || 200, pageAction: 1 },
    data: { sku_type: 1, queryFlds: QUERY_FLDS, orderBy: '', enabled: '1', c_id: '', name: '', i_id: '', remark: '', sku_id: '' },
  });
  if (mode === 'iid') body.data.i_id = kw;
  else if (mode === 'remark') body.data.remark = kw;
  else if (mode === 'spuCode') body.data.sku_id = kw;
  else body.data.name = kw;
  const r = await jstPost(J.skuPageList(cfg), { cookie, timeoutMs }, body);
  const p = parseJsonResp(r.status, r.text, r.headers);
  if (!p.ok) return p;
  const list = (p.data && p.data.data && p.data.data.datas) || (p.data && p.data.datas) || (p.data && p.data.data && Array.isArray(p.data.data) ? p.data.data : []) || (Array.isArray(p.data) ? p.data : []);
  return { ok: true, list };
}
async function apiGetShops(cfg, cookie) {
  const r = await jstPost(J.getShops(cfg), { cookie }, shell(cfg, { data: { isFilterBindUser: true, isIncludeVirtual: false } }));
  const p = parseJsonResp(r.status, r.text, r.headers);
  if (!p.ok) return p;
  const raw = p.data;
  let list = (raw && raw.datas) || (raw && raw.data && raw.data.datas) || (raw && raw.data && raw.data.data) || (raw && raw.data);
  if (Array.isArray(raw.data)) list = raw.data;
  if (!Array.isArray(list)) list = [];
  const shops = list.map((it) => ({
    id: it.shop_id || it.id || it.shopId || it.ShopId || 0,
    name: it.shop_name || it.name || it.shopName || it.ShopName || it.title || ('店铺' + (it.shop_id || it.id || '')),
  })).filter((s) => s.id > 0);
  return { ok: true, shops };
}
async function apiOpSetting(cfg, cookie) {
  const r = await jstPost(J.userOpSetting(cfg), { cookie }, shell(cfg, { data: { moduleName: 'SYNC_SHOP_STOCK', businessKey: 'SYNC_SHOP_STOCK' } }));
  return parseJsonResp(r.status, r.text, r.headers);
}
async function apiSyncLock(cfg, cookie, skuIds, shopIds) {
  const r = await jstPost(J.syncLock(cfg), { cookie }, shell(cfg, { data: syncData(cfg, skuIds, shopIds) }));
  return parseJsonResp(r.status, r.text, r.headers);
}
async function apiForceEnable(cfg, cookie, skuIds) {
  const r = await jstPost(J.stockEnable(cfg), { cookie }, shell(cfg, { data: fsData(cfg, skuIds) }));
  return parseJsonResp(r.status, r.text, r.headers);
}
async function apiForceDisable(cfg, cookie, skuIds) {
  const r = await jstPost(J.stockDisable(cfg), { cookie }, shell(cfg, { data: fsData(cfg, skuIds) }));
  return parseJsonResp(r.status, r.text, r.headers);
}
// 北京时间字符串（运行环境是 UTC，直接 toLocaleString('zh-CN') 会写出 UTC 时间，差 8 小时）
function fmtTimeCN(ts) {
  const d = new Date((ts || Date.now()) + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '/' + p(d.getUTCMonth() + 1) + '/' + p(d.getUTCDate()) +
    ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds());
}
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
async function apiPurchaseList(cfg, cookie, days) {
  const now = new Date();
  const fmt = (d) => {
    const y = d.getUTCFullYear(); const m = String(d.getUTCMonth() + 1).padStart(2, '0'); const dd = String(d.getUTCDate()).padStart(2, '0');
    return y + '-' + m + '-' + dd + ' 00:00:00';
  };
  // ★ 时区坑：本函数跑在 UTC（Netlify 实测 us-east-2）。日界必须按北京时间算，
  //   否则"上限 = 现在+1天"会退化成「今天 00:00:00」，把当天的入库单全部过滤掉 → 表现为"入库不更新"。
  const CN = 8 * 3600 * 1000;
  const filters = [
    { k: 'io_date', v: fmt(new Date(now.getTime() - (days || 7) * 86400000 + CN)), c: '>=' },
    { k: 'io_date', v: fmt(new Date(now.getTime() + 86400000 + CN)), c: '<=' },
  ];
  const r = await jstPost(J.purchaseList(), { cookie }, null, purchaseForm(cfg, 1, null, filters));
  const p = parseAspxResp(r.status, r.text, r.headers);
  if (!p.ok) return p;
  const list = p.datas.map((row) => ({
    ioId: String(row.io_id || ''),
    supplier: row.receiver_name_en || row.supplier_name || '',
    created: row.created || '',
    ioDate: row.io_date || '',
    status: row.status || '',
  }));
  return { ok: true, list };
}
async function apiPurchaseDetail(cfg, cookie, ioId) {
  const r = await jstPost(J.purchaseDetail(cfg, ioId), { cookie }, null, purchaseForm(cfg, 1, ioId, null));
  const p = parseAspxResp(r.status, r.text, r.headers);
  if (!p.ok) return p;
  const items = p.datas.map((it) => {
    const cleanUrl = (v) => { const s = String(v || '').replace(/[`'"\s]/g, ''); return /^https?:/i.test(s) ? s : ''; };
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
  return { ok: true, items };
}

// 组合逻辑
function extractRemarkCodes(remarkText, exclude) {
  if (!remarkText) return [];
  const tokens = String(remarkText).split(/[^\w\u4e00-\u9fa5\-]+/);
  const seen = new Set(exclude ? [String(exclude).toLowerCase()] : []);
  const out = [];
  for (let t of tokens) {
    t = String(t || '').trim();
    if (t.length < 2 || t.length > 30) continue;
    if (!/\d/.test(t)) continue;
    if (/^1\d{10}$/.test(t)) continue;
    if (/^\d{13,}$/.test(t)) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
    if (out.length >= 10) break;
  }
  return out;
}
function extractCodeCandidates(r) {
  const cands = new Set();
  if (!r) return cands;
  const add = (v) => { if (v && typeof v === 'string') { const t = v.trim(); if (t) cands.add(t); } };
  add(r.name); add(r.short_name); add(r.sku_code); add(r.i_id); add(r.sku_id);
  Array.from(cands).forEach((v) => {
    const nums = v.match(/\d{2,12}/g);
    if (nums) nums.forEach((d) => { if (!/^1\d{10}$/.test(d)) cands.add(d); });
    const toks = v.match(/[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+/g);
    if (toks) toks.forEach((x) => cands.add(x));
  });
  return cands;
}
// 店铺建议数据(一次加载复用, 避免每个结果多次 Blobs 往返)
async function loadShopCtx(token) {
  const cfg = await getConfig();
  const map = await getShopMap(token);
  const hist = await getDeviceHistory(token);
  const nameToId = new Map();
  (cfg.shops || []).forEach((s) => { const n = String(s.name || '').trim().toLowerCase(); if (n) nameToId.set(n, s.id); });
  return { cfg, map, hist, nameToId };
}
function computeShopIds(ctx, candidates) {
  const ids = new Set();
  const { map, hist, nameToId } = ctx;
  candidates.forEach((c) => {
    if (!c) return;
    const k = String(c).toLowerCase();
    if (map[c]) (map[c] || []).forEach((id) => ids.add(id));
    else {
      for (const key of Object.keys(map)) { if (String(key).toLowerCase() === k) { (map[key] || []).forEach((id) => ids.add(id)); break; } }
    }
    for (const h of hist) {
      if (!h || !h.success || !h.item || !h.shops) continue;
      const itemK = String(h.item).trim().toLowerCase();
      let hit = itemK === k;
      if (!hit && /[\s,，、;；]/.test(itemK) && k.length >= 4) hit = itemK.includes(k);
      if (hit) String(h.shops).split(/[,，、;；]/).forEach((n) => { const id = nameToId.get(String(n).trim().toLowerCase()); if (id) ids.add(id); });
    }
  });
  return ids;
}
function collectShopIdsForResult(ctx, r) {
  return computeShopIds(ctx, Array.from(extractCodeCandidates(r)));
}

// ★ Netlify 10s 限时适配:四路并行 + 备注联动 3 并发(顺带落地桌面 P0 提速)
async function searchInventory(token, kw, mode) {
  const req = await requireSession(token);
  if (req.err) return { ok: false, code: req.code, error: req.err };
  const { cfg, cookie } = req;
  const isMulti = mode === 'both' || mode === 'multi';
  const modes = isMulti ? ['name', 'iid', 'remark', 'spuCode'] : [mode || 'name'];
  const batches = [];
  let lastErr = null;
  let timedOut = false;
  const t0 = Date.now();
  // 主查询多路并行 + 整体截止：到点没回来的那几路直接放弃，走"部分结果"，
  // 而不是让整个请求撞上平台 10s 硬限（那会让用户看到 504 白屏）。
  const results = await settleByDeadline(
    modes.map((m) => apiGetSkuPageList(cfg, cookie, kw, 1, m, SEARCH_CALL_TIMEOUT_MS)),
    SEARCH_DEADLINE_MS
  );
  results.forEach((p) => {
    if (!p) { timedOut = true; return; }             // 该路超时被丢弃
    if (p.ok) { if (p.list && p.list.length) batches.push(p.list); }
    else lastErr = p;
  });
  if (!batches.length) {
    if (lastErr && lastErr.isAuthError) return { ok: false, code: 'AUTH_REQUIRED', error: lastErr.error };
    if (timedOut) return { ok: false, code: 'TIMEOUT', error: 'erp321 响应太慢（已等待 ' + Math.round((Date.now() - t0) / 1000) + ' 秒），请重试；若反复超时说明当前链路劣化' };
    return { ok: false, error: '未找到 "' + kw + '" 的SKU规格' + ((mode === 'spuCode' || /^\d{13,}$/.test(kw)) ? '，可尝试用货号搜索（切换"按货号"或"四种同时"）' : '') };
  }
  // 备注联动：★ 全并行（受控并发），不再是 ceil(N/3) 波串行 —— 原来有几个货号就要串几波跨境往返
  let linkedCount = 0;
  let linkTimedOut = false;
  if (isMulti) {
    const codes = [];
    const seen = new Set([kw.toLowerCase()]);
    batches.forEach((b) => (b || []).forEach((it) => {
      extractRemarkCodes(it && it.remark, kw).forEach((c) => {
        const k = c.toLowerCase();
        if (!seen.has(k)) { seen.add(k); codes.push(c); }
      });
    }));
    if (codes.length) {
      const remain = Math.max(900, SEARCH_DEADLINE_MS - (Date.now() - t0) - 400);
      const per = Math.min(SEARCH_CALL_TIMEOUT_MS, remain);
      const rs = await settleByDeadline(
        // 先把并发铺开（mapLimit 会立即启动 LIMIT 个），再整体套截止
        [mapLimit(codes, LINK_CONCURRENCY, (code) => apiGetSkuPageList(cfg, cookie, code, 1, 'remark', per))],
        remain
      );
      const list = (rs && rs[0]) || null;
      if (!list) linkTimedOut = true;
      else list.forEach((p) => {
        if (!p) { linkTimedOut = true; return; }
        if (p.ok && p.list && p.list.length) { batches.push(p.list); linkedCount += p.list.length; }
      });
    }
  }
  const map = new Map();
  batches.forEach((b) => (b || []).forEach((it) => { if (it && it.sku_id && !map.has(it.sku_id)) map.set(it.sku_id, it); }));
  const merged = Array.from(map.values());
  const items = merged.map((r) => {
    const stock = (() => { const n = parseInt(r.orderable, 10); return isNaN(n) ? 0 : n; })();
    return {
      skuId: r.sku_id || '', props: r.properties_value || r.name || '', name: r.name || '', shortName: r.short_name || '',
      skuCode: r.sku_code || '', iid: r.i_id || '', stock, salePrice: r.sale_price || '',
      pic: r.pic || '', picBig: r.pic_big || r.pic || '', remark: r.remark || '',
    };
  });
  // 店铺建议: 一次加载 cfg/map/hist, 全部内存计算(避免每结果多次 Blobs 往返拖慢)
  const ctx = await loadShopCtx(token);
  const shopIds = new Set();
  computeShopIds(ctx, Array.from(extractCodeCandidates({ name: kw }))).forEach((id) => shopIds.add(id));
  for (const it of items) { collectShopIdsForResult(ctx, it).forEach((id) => shopIds.add(id)); }
  const valid = new Set((cfg.shops || []).map((s) => s.id));
  const autoShopIds = Array.from(shopIds).filter((id) => valid.has(id));
  const partial = timedOut || linkTimedOut;
  return {
    ok: true,
    goodsName: (merged[0] && (merged[0].name || kw)) || kw,
    items,
    linkedTip: linkedCount > 0 ? ('该商品有备注，已用备注货号通过"备注"搜索并入 ' + linkedCount + ' 个SKU') : '',
    // ★ 命中截止时间时明确告知"结果可能不全"，避免把不完整结果当成全部（比 504 白屏强）
    partial,
    partialTip: partial ? '本次查询超时降级：部分搜索通道未返回，结果可能不全，建议重试或改用"按货号"单路查询' : '',
    elapsedMs: Date.now() - t0,
    autoShopIds,
    skuCount: merged.length,
  };
}

async function syncInventory(token, skuIds, shopIds, kw) {
  const req = await requireSession(token);
  if (req.err) return { ok: false, code: req.code, error: req.err };
  const { cfg, cookie, account } = req;
  const shopNames = (shopIds || []).map((id) => {
    const s = (cfg.shops || []).find((x) => String(x.id) === String(id));
    return s ? s.name : '#' + id;
  }).join(', ');
  const skuArr = (skuIds || []).map(String);
  const shopArr = (shopIds || []).map(String);
  const mkHist = (success, error) => ({
    time: fmtTimeCN(), item: kw || '', skuCount: skuArr.length,
    shopCount: shopArr.length, shops: shopNames, success, error: error || '', user: account,
  });
  try {
    const op = await apiOpSetting(cfg, cookie);
    if (!op.ok) { await addDeviceHistory(token, mkHist(false, op.error || '获取配置失败')); return { ok: false, code: op.isAuthError ? 'AUTH_REQUIRED' : null, error: op.error || '获取配置失败' }; }
    const sy = await apiSyncLock(cfg, cookie, skuArr, shopArr);
    if (!sy.ok) { await addDeviceHistory(token, mkHist(false, sy.error || '同步失败')); return { ok: false, code: sy.isAuthError ? 'AUTH_REQUIRED' : null, error: sy.error || '同步失败' }; }
    await rememberShopsForItem(token, kw, shopArr);
    await addDeviceHistory(token, mkHist(true));
    return { ok: true, msg: '同步成功！' + skuArr.length + ' 个SKU → ' + shopNames };
  } catch (e) {
    await addDeviceHistory(token, mkHist(false, String((e && e.message) || e)));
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
// 路由(与本地 server.js 1:1)
// ============================================================
function pick(v) { return (v && /^[a-f0-9]{32}$/i.test(v)) ? v.toLowerCase() : null; }

async function dispatch(method, url, body, device) {
  // 归一化路径:兼容两种 event.path(原路径 /api/xxx, 或 rewrite 后 /.netlify/functions/api/xxx)
  const p0 = url.pathname;
  let p = p0;
  const FN = '/.netlify/functions/api';
  if (p0.indexOf(FN) === 0) {
    const rest = p0.slice(FN.length) || '/';
    p = '/api' + (rest.charAt(0) === '/' ? rest : '/' + rest);
  }
  if (p === '/api/health' && method === 'GET') {
    return { status: 200, obj: { ok: true, name: 'jst-mobile-api-netlify', t: Date.now() } };
  }
  const gate = async () => {
    if (!device) return { status: 400, obj: { ok: false, code: 'DEVICE_REQUIRED', error: '缺少设备标识，请刷新页面' } };
    if (!(await getAppStatus(device)).loggedIn) return { status: 401, obj: { ok: false, code: 'PASSCODE_REQUIRED', error: '请先输入访问口令' } };
    return null;
  };
  if (p === '/api/app/status' && method === 'GET') {
    if (!device) return { status: 400, obj: { ok: false, error: '缺少设备标识' } };
    return { status: 200, obj: Object.assign({ ok: true }, await getAppStatus(device)) };
  }
  if (p === '/api/app/login' && method === 'POST') {
    const r = await loginApp({ deviceToken: device, passcode: body.passcode });
    return { status: r.ok ? 200 : 400, obj: r };
  }
  if (p === '/api/auth/status' && method === 'GET') {
    if (!device) return { status: 400, obj: { ok: false, error: '缺少设备标识' } };
    return { status: 200, obj: Object.assign({ ok: true }, await getStatus(device)) };
  }
  if (p === '/api/auth/bind-cookie' && method === 'POST') {
    const r = await bindCookie({ deviceToken: device, account: body.account, cookie: body.cookie });
    return { status: r.ok ? 200 : 400, obj: r };
  }
  if (p === '/api/auth/sms/send' && method === 'POST') {
    const r = await sendLoginCode({ phone: body.phone, eid: body.eid, ua: body.ua });
    return { status: r.ok ? 200 : 400, obj: r };
  }
  if (p === '/api/auth/sms/verify' && method === 'POST') {
    const r = await loginBySms({ deviceToken: device, phone: body.phone, code: body.code });
    return { status: r.ok ? 200 : 400, obj: r };
  }
  // 短信登录诊断：回看最近 20 次发码/验证的原始往返（含服务端原话），排查"为什么登不上"
  if (p === '/api/diag/sms') {
    return { status: 200, obj: { ok: true, list: await diagList() } };
  }
  if (p === '/api/diag/sms/clear' && method === 'POST') {
    await kvPut('diag:sms', '[]');
    return { status: 200, obj: { ok: true } };
  }
  // 会话自检：这台设备当前会用到哪份登录态、为什么？
  // 专治"别人能用、就我这台查不出来"：一次请求就能看出是个人会话残缺、还是共用登录态失效。
  // 只回 u_id/u_co_id 与判定结果，**不返回 cookie 原文**。
  if (p === '/api/diag/session' && method === 'GET') {
    const own = await getSession(device);
    const shared = await getSharedSession();
    const oid = parseCookieIds((own && own.cookie) || '');
    const sid = parseCookieIds((shared && shared.cookie) || '');
    const probe = url.searchParams.get('probe'); // 可选：传一段 cookie 字符串，只做"可用性判定"不落库
    const pid = probe ? parseCookieIds(probe) : null;
    return {
      status: 200, obj: {
        ok: true, device: device || '(缺失)',
        personal: own
          ? { type: own.type || '', hasCookie: !!own.cookie, uid: oid.uid, coid: oid.coid, usable: personalUsable(own), loginAt: own.loginAt || 0 }
          : null,
        shared: shared
          ? { source: shared.source || '', hasCookie: !!shared.cookie, uid: sid.uid, coid: sid.coid, account: shared.account || '', loginBy: shared.loginBy || '', updatedAt: shared.updatedAt || 0 }
          : null,
        willUse: personalUsable(own) ? 'personal' : (shared ? 'shared' : 'none'),
        probeResult: pid ? { uid: pid.uid, coid: pid.coid, usable: !!(pid.uid && pid.coid) } : null,
      },
    };
  }
  // 出口 IP 自检：登录风险引擎会看来源 IP，用来对比"后端(Netlify 机房) vs 本机(国内)"的差异
  if (p === '/api/diag/net') {
    let ip = '', err = '';
    try {
      const r = await httpReq('GET', 'https://api.ipify.org?format=json', {}, null, 8000);
      const j = JSON.parse(r.text); ip = j.ip || r.text;
    } catch (e) { err = String((e && e.message) || e); }
    return { status: 200, obj: { ok: true, egressIp: ip, err, region: (process.env.AWS_REGION || process.env.NETLIFY_REGION || '?') } };
  }
  // ★ 跨环境对照探针：把「指定 cid + 指定指纹」的验证请求原样转发给 erp321，只回显示原始往返，不写任何会话/配置。
  //   用途：同一个 cid、同一个验证码，分别从后端(Netlify 美国机房 IP) 与 本机(国内 IP) 各打一次，
  //   判定 10013 到底是「码错」还是「IP 被风控」——这是唯一能区分二者的实验。
  if (p === '/api/diag/verify-raw' && method === 'POST') {
    const vphone = String(body.phone || '').trim();
    const vcode = String(body.code || '').trim();
    const vcid = String(body.cid || '').trim();
    if (!vphone || !vcode || !vcid) return { status: 400, obj: { ok: false, error: '需要 phone / code / cid' } };
    const vjd = String(body.j_d_3 || '').trim() || REAL_JD;
    const vvd = String(body.v_d_144 || '').trim() || genVd();
    const vpayload = { data: { mobile: vphone, verificationCode: vcode, cid: vcid, j_d_3: vjd, v_d_144: vvd } };
    const vextra = {};
    if (body.cookie) vextra.cookie = String(body.cookie);
    let vr = null;
    try { vr = await loginHttpPost(LOGIN_API + 'VerificationV2', vpayload, vextra); }
    catch (e) { return { status: 200, obj: { ok: false, error: String((e && e.message) || e) } }; }
    let vdata = null; try { vdata = JSON.parse(vr.text); } catch (e) { /* ignore */ }
    return {
      status: 200,
      obj: {
        ok: true, from: 'netlify-us-east-2', http: vr.status,
        sentBody: JSON.stringify(vpayload),
        bizCode: vdata && vdata.code !== undefined ? vdata.code : -1,
        msg: (vdata && (vdata.msg || vdata.message)) || '',
        raw: String(vr.text).slice(0, 400),
        gotCookie: vr.setCookies ? vr.setCookies.slice(0, 200) : '',
      },
    };
  }
  if (p === '/api/auth/logout' && method === 'POST') {
    return { status: 200, obj: await logout(device) };
  }
  // ★ 全团队共用登录态状态（**只读**）：前端用来显示"当前共用登录态由谁在什么时候刷新"。
  //   不再提供写入接口 —— 由「任意用户手机验证码登录成功」自动广播（见 publishSharedSession）；
  //   冷启动兜底是代码常量 FALLBACK_COOKIE。
  if (p === '/api/global/status' && method === 'GET') {
    return { status: 200, obj: Object.assign({ ok: true }, await getGlobalStatus()) };
  }
  if (p === '/api/search' && method === 'POST') {
    const g = await gate(); if (g) return g;
    const r = await searchInventory(device, String(body.kw || '').trim(), body.mode || 'both');
    return { status: r.ok ? 200 : r.code === 'AUTH_REQUIRED' ? 401 : 404, obj: r };
  }
  if (p === '/api/shops' && method === 'GET') {
    const g = await gate(); if (g) return g;
    const s = await resolveSession(device);
    if (!s) return { status: 401, obj: { ok: false, code: 'AUTH_REQUIRED', error: '登录态已失效，请用手机号验证码登录（任一同事登录成功后全团队自动恢复）' } };
    const cfg = await getConfig();
    const r = await apiGetShops(cfg, s.cookie);
    if (r.ok && r.shops.length) await setConfig({ shops: r.shops });
    if (r.ok) return { status: 200, obj: { ok: true, shops: r.shops } };
    if (r.isAuthError) return { status: 401, obj: { ok: false, code: 'AUTH_REQUIRED', error: r.error } };
    return { status: 400, obj: { ok: false, error: r.error } };
  }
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
  if (p === '/api/purchase/list' && method === 'GET') {
    const g = await gate(); if (g) return g;
    const s = await resolveSession(device);
    if (!s) return { status: 401, obj: { ok: false, code: 'AUTH_REQUIRED', error: '登录态已失效，请用手机号验证码登录（任一同事登录成功后全团队自动恢复）' } };
    const cfg = await getConfig();
    const r = await apiPurchaseList(cfg, s.cookie, Number(url.searchParams.get('days')) || 7);
    if (r.ok) return { status: 200, obj: { ok: true, list: r.list } };
    if (r.isAuthError) return { status: 401, obj: { ok: false, code: 'AUTH_REQUIRED', error: r.error } };
    return { status: 400, obj: { ok: false, error: r.error } };
  }
  const pd = p.match(/^\/api\/purchase\/detail\/(.+)$/);
  if (pd && method === 'GET') {
    const g = await gate(); if (g) return g;
    const s = await resolveSession(device);
    if (!s) return { status: 401, obj: { ok: false, code: 'AUTH_REQUIRED', error: '登录态已失效，请用手机号验证码登录（任一同事登录成功后全团队自动恢复）' } };
    const cfg = await getConfig();
    const r = await apiPurchaseDetail(cfg, s.cookie, decodeURIComponent(pd[1]).trim());
    if (r.ok) return { status: 200, obj: { ok: true, items: r.items } };
    if (r.isAuthError) return { status: 401, obj: { ok: false, code: 'AUTH_REQUIRED', error: r.error } };
    return { status: 400, obj: { ok: false, error: r.error } };
  }
  if (p === '/api/history' && method === 'GET') {
    const g = await gate(); if (g) return g;
    return { status: 200, obj: { ok: true, list: await getDeviceHistory(device) } };
  }
  if (p === '/api/history' && method === 'DELETE') {
    const g = await gate(); if (g) return g;
    await clearDeviceHistory(device);
    return { status: 200, obj: { ok: true } };
  }
  if (p === '/api/config' && method === 'GET') {
    const g = await gate(); if (g) return g;
    return { status: 200, obj: { ok: true, config: await getConfig() } };
  }
  if (p === '/api/config' && method === 'POST') {
    const g = await gate(); if (g) return g;
    return { status: 200, obj: { ok: true, config: await setConfig(body) } };
  }
  return { status: 404, obj: { ok: false, error: '接口不存在' } };
}

// ============================================================
// Netlify Functions 入口
// ============================================================
exports.handler = async (event) => {
  if (!store()) {
    return { statusCode: 500, headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify({ ok: false, error: 'Blobs 存储不可用: ' + (_storeErr || 'store null') }) };
  }
  try {
    const url = new URL('https://jst.local' + (event.path || '/') + (event.rawQuery ? '?' + event.rawQuery : ''));
    const method = event.httpMethod || 'GET';
    let body = {};
    if (event.body) { try { body = JSON.parse(event.body); } catch (e) { body = {}; } }
    const hd = event.headers || {};
    const device = pick(hd['x-device-token'] || hd['X-Device-Token']) || pick(body.deviceToken) || pick(url.searchParams.get('d'));
    if (method === 'OPTIONS') {
      return { statusCode: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type,x-device-token', 'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS' }, body: '' };
    }
    const r = await dispatch(method, url, body, device);
    return { statusCode: r.status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(r.obj) };
  } catch (e) {
    return { statusCode: 500, headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify({ ok: false, error: String((e && e.message) || e) }) };
  }
};
