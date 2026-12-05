// 验证码登录链路单测：重点验证 cid 取值链 + 状态跨请求保持
// 用 mock fetch 拦截，模拟 erp321 各种响应形态
// ★ 2026-09-15 起：响应形状以**线上实测**为准（见下方 REAL_SHAPE 注释），不再用臆测的 {data:{cookie:{...}}}
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

// ---- ★ 实测的验证响应形状（来自手机端真实诊断）----
//   {"code":0,"act":0,"msg":null,
//    "data":{"isRemoveCookies":false,"cookie":null,"mobile":"176****3419",...},
//    "cookie":{"u_cid":"134339174120484301","u_co_id":"10541341","u_co_name":"%e9%95%bf..."},
//    "requestId":"..."}
//   → 会话 cookie 在**根级 cookie**；**没有 u_id**（只有 u_cid）。
function realVerifyBody(extra) {
  return {
    code: 0, act: 0, msg: null,
    data: { isRemoveCookies: false, cookie: null, mobile: '176****3419', safeLevel: 2, isBinding: true, isTPWS: 2 },
    cookie: Object.assign({ u_cid: '134339174120484301', u_co_id: '10541341', u_co_name: '%e9%95%bf%e8%91%9b%e7%88%b6' }, extra || {}),
    requestId: 'req-1',
  };
}

// ---- 可控的 localStorage ----
function makeLS() {
  const m = {};
  return {
    getItem: (k) => (k in m ? m[k] : null),
    setItem: (k, v) => { m[k] = String(v); },
    removeItem: (k) => { delete m[k]; },
    key: (i) => Object.keys(m)[i],
    get length() { return Object.keys(m).length; },
    _dump: () => m,
  };
}

let log = [];
let fails = 0;
function ok(cond, msg, extra) {
  if (cond) log.push('✅ ' + msg + (extra !== undefined ? '  → ' + extra : ''));
  else { fails++; log.push('❌ ' + msg + (extra !== undefined ? '  → ' + extra : '')); }
}

// ---- 构造沙箱，fetch 可被替换 ----
function buildSandbox(fetchImpl) {
  const ls = makeLS();
  const sb = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, Promise,
    Object, Array, JSON, Math, Date, String, Number, Boolean, Set, Map, Error, RegExp,
    parseInt, parseFloat, isNaN, encodeURIComponent, decodeURIComponent, URLSearchParams,
    localStorage: ls,
    crypto: require('crypto').webcrypto,
    AbortController, AbortSignal,
    fetch: fetchImpl,
    navigator: { userAgent: 'test' },
  };
  sb.window = sb; sb.globalThis = sb; sb.self = sb;
  vm.createContext(sb);
  const run = (rel) => vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), sb, { filename: rel });
  run('www/vendor/local-store.js');
  run('www/vendor/api-core.js');
  return { sb, J: sb.JstApi, ls, T: sb.JstApi.__test };
}

// ---- 构造一个假的 Response ----
// ★ 第十四轮：补上 forEach —— 真实的 `Headers` 对象**一定有** forEach，
//   而 httpReqOnce 现在要靠它把 aspx 自定义头（Location / Content-Type）捞出来。
//   以前的 mock 只有 get/getSetCookie，会让「服务端把你弹去登录页」这类形态
//   在单测里永远看不见（mock 比现实"宽容"，等于假绿）。
function mockResp({ status = 200, body = '', setCookies = [], headers = {} }) {
  const hmap = {};
  Object.keys(headers).forEach((k) => { hmap[String(k).toLowerCase()] = String(headers[k]); });
  if (!hmap['content-type']) hmap['content-type'] = 'application/json';
  const effective = Object.assign({}, hmap);
  if (setCookies.length) effective['set-cookie'] = setCookies.join(', ');
  return {
    status,
    type: 'basic',
    redirected: false,
    headers: {
      get: (k) => {
        const lk = String(k).toLowerCase();
        if (lk === 'set-cookie') return setCookies.length ? setCookies.join(', ') : null;
        return lk in effective ? effective[lk] : null;
      },
      getSetCookie: () => setCookies.slice(),
      // ★ 真实 Headers.forEach 的签名是 (value, key, parent)
      forEach: (cb) => { Object.keys(effective).forEach((k) => { cb(effective[k], k, null); }); },
    },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

// ★ 第十二轮：bootstrap 请求的 URL 白名单（新旧形态都算）。
//   第十轮打的是 `www.erp321.com/`；第十二轮实测该域名在 WebView 里 CORS 全灭、
//   从未走通，改为打可达的 `apiweb|api.erp321.com` 的 GetShops。
//   测试里凡是要"排除 bootstrap 请求"的地方统一用这个判定，避免 URL 一改就误判。
function isBootstrap(u) {
  const s = String(u || '');
  return s.indexOf('www.erp321.com') >= 0
    || s.indexOf('/webapi/ItemApi/CompanyInfo/GetShops') >= 0;
}

function call(J, method, p, body) {
  return J.dispatch(method, new URL('https://local.jst' + p), body || {}, J.device);
}

(async function main() {
  const PHONE = '13800138000';

  // ===== 场景 1：cid 在 data.cid（最常见） =====
  {
    log.push('\n===== 场景 1：cid 在 data.cid =====');
    const fake = async (url, opts) => {
      if (String(url).includes('SendVerificationV2')) {
        return mockResp({ status: 200, body: { code: 0, data: { cid: 'CID-AAA', isBinding: true } }, setCookies: ['acw_tc=waf1'] });
      }
      return mockResp({ status: 404, body: { code: -1 } });
    };
    const { J } = buildSandbox(fake);
    const r = await call(J, 'POST', '/api/auth/sms/send', { phone: PHONE });
    ok(r.obj.ok === true, '发码成功', JSON.stringify(r.obj).slice(0, 120));
    ok(r.obj.cid === 'CID-AAA', 'cid 从 data.cid 取到', r.obj.cid);

    // 验证阶段：cid 应能从存储里取回并用于验证请求
    let verifyPayload = null;
    const fake2 = async (url, opts) => {
      if (String(url).includes('VerificationV2')) {
        verifyPayload = JSON.parse(opts.body);
        return mockResp({
          status: 200,
          body: realVerifyBody({ u_sso_token: 'SSO-XYZ' }),
          setCookies: ['u_sso_token=SSO-XYZ_SETA'],
        });
      }
      return mockResp({ status: 404, body: {} });
    };
    // 复用同一个沙箱的存储：重建 J 但共享 localStorage
    const sb2 = buildSandbox(fake2);
    sb2.ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-AAA', jar: 'acw_tc=waf1', jd: 'J', ua: 'UA' }));
    const r2 = await call(sb2.J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '123456' });
    ok(verifyPayload !== null, '验证请求已发出');
    ok(verifyPayload && verifyPayload.data.cid === 'CID-AAA', '验证请求带上了正确的 cid', verifyPayload && verifyPayload.data.cid);
    ok(verifyPayload && !('suffix' in verifyPayload.data), '★ 验证请求未携带 suffix');
    ok(r2.obj.ok === true, '登录成功', JSON.stringify(r2.obj).slice(0, 120));
  }

  // ===== 场景 2：cid 在 data.cId（备用键） =====
  {
    log.push('\n===== 场景 2：cid 在 data.cId =====');
    const fake = async (url) => {
      if (String(url).includes('SendVerificationV2')) {
        return mockResp({ status: 200, body: { code: 0, data: { cId: 'CID-BBB' } }, setCookies: ['acw_tc=waf2'] });
      }
      return mockResp({ status: 404, body: {} });
    };
    const { J } = buildSandbox(fake);
    const r = await call(J, 'POST', '/api/auth/sms/send', { phone: PHONE });
    ok(r.obj.ok === true && r.obj.cid === 'CID-BBB', 'cid 从 data.cId 取到', r.obj.cid);
  }

  // ===== 场景 3：cid 在 data.id（第三备用键） =====
  {
    log.push('\n===== 场景 3：cid 在 data.id =====');
    const fake = async (url) => {
      if (String(url).includes('SendVerificationV2')) {
        return mockResp({ status: 200, body: { code: 0, data: { id: 'CID-CCC' } }, setCookies: [] });
      }
      return mockResp({ status: 404, body: {} });
    };
    const { J } = buildSandbox(fake);
    const r = await call(J, 'POST', '/api/auth/sms/send', { phone: PHONE });
    ok(r.obj.ok === true && r.obj.cid === 'CID-CCC', 'cid 从 data.id 取到', r.obj.cid);
  }

  // ===== 场景 4：cid 只在 Set-Cookie 里（旧实现的路径，应该失败并明确报错） =====
  {
    log.push('\n===== 场景 4：cid 只在 Set-Cookie（拿不到，应显式报错而非静默存空） =====');
    const fake = async (url) => {
      if (String(url).includes('SendVerificationV2')) {
        return mockResp({ status: 200, body: { code: 0, data: {} }, setCookies: ['cid=COOKIE-ONLY', 'acw_tc=waf3'] });
      }
      return mockResp({ status: 404, body: {} });
    };
    const { J } = buildSandbox(fake);
    const r = await call(J, 'POST', '/api/auth/sms/send', { phone: PHONE });
    ok(r.obj.ok === false, '拿不到 cid 时发码判定为失败（不再静默存空值）', r.obj.error);
    ok(r.obj.debug && r.obj.debug.cidSource === 'NONE', '诊断里标注 cidSource=NONE', JSON.stringify(r.obj.debug));
  }

  // ===== 场景 5：端到端 —— 发码 → 验证，全程真实走一遍 =====
  {
    log.push('\n===== 场景 5：端到端 发码 → 验证（同一沙箱，共享存储） =====');
    let sentCid = null;
    const fake = async (url, opts) => {
      const u = String(url);
      if (u.includes('SendVerificationV2')) {
        sentCid = 'CID-E2E';
        return mockResp({ status: 200, body: { code: 0, data: { cid: 'CID-E2E' } }, setCookies: ['acw_tc=wafE'] });
      }
      if (u.includes('VerificationV2')) {
        const p = JSON.parse(opts.body);
        // 严格校验：验证请求必须带发码时拿到的 cid
        if (p.data.cid !== 'CID-E2E') {
          return mockResp({ status: 200, body: { code: 10013, msg: 'cid 不匹配' } });
        }
        return mockResp({
          status: 200,
          body: realVerifyBody({ u_co_id: 'C1' }),
          setCookies: [],
        });
      }
      return mockResp({ status: 404, body: {} });
    };
    const { J, ls } = buildSandbox(fake);

    const rSend = await call(J, 'POST', '/api/auth/sms/send', { phone: PHONE });
    ok(rSend.obj.ok === true, '第1步 发码成功', 'cid=' + rSend.obj.cid);

    // ★ 核心断言：cid 真的被持久化了（跨请求保持）
    const stored = ls.getItem('jstk.m:' + PHONE);
    ok(stored !== null, '发码记录已写入本地存储');
    const rec = stored ? JSON.parse(stored) : {};
    ok(rec.cid === 'CID-E2E', '★ 存储里的 cid 与发码返回一致（这是本次 bug 的根因）', rec.cid);

    const rVerify = await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '654321' });
    ok(rVerify.obj.ok === true, '第2步 验证登录成功（不再报"请先获取验证码"）', JSON.stringify(rVerify.obj).slice(0, 140));

    // ★★ 本次修复的核心：会话真的落了盘（曾经 cookie 长度恒为 0）
    const sessRaw = ls.getItem('jstk.s:' + J.device);
    ok(!!sessRaw, '★ 会话已写入本地存储（曾经长度恒为 0）');
    const sess = sessRaw ? JSON.parse(sessRaw) : {};
    ok(sess.cookie && sess.cookie.indexOf('u_co_id=C1') >= 0, '★ 会话 cookie 含根级 cookie 的 u_co_id', sess.cookie);
    ok(sess.coid === 'C1', '会话 coid 正确', sess.coid);

    // 登录态落地
    const st = await call(J, 'GET', '/api/app/status');
    ok(st.obj.loggedIn === true, '登录态已建立', JSON.stringify(st.obj));
  }

  // ===== 场景 5b：线上实测形状 —— 根级 cookie / 无 u_id，必须照样登得上 =====
  {
    log.push('\n===== 场景 5b：真实响应形状（根级 cookie，无 u_id） =====');
    const fake = async (url) => {
      const u = String(url);
      if (u.includes('SendVerificationV2')) {
        return mockResp({ status: 200, body: { code: 0, act: 0, msg: null, data: { cId: '015333275cee4f74ac9b9ff7ac485860', result: '发送成功，注意查收！' }, cookie: null, requestId: 'r1' }, setCookies: [] });
      }
      if (u.includes('VerificationV2')) {
        // 完全照抄手机端真实报文：cookie 在根级，data.cookie 为 null，没有 u_id
        return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
      }
      return mockResp({ status: 404, body: {} });
    };
    const { J, ls } = buildSandbox(fake);

    const rSend = await call(J, 'POST', '/api/auth/sms/send', { phone: PHONE });
    ok(rSend.obj.ok === true, '5b-1 发码成功（cid 取自 data.cId）', 'cid=' + String(rSend.obj.cid).slice(0, 12) + '…');

    const rV = await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '888888' });
    ok(rV.obj.ok === true, '★ 5b-2 真实形状下登录成功（旧代码在这里恒失败）', JSON.stringify(rV.obj).slice(0, 140));
    ok(rV.obj.coid === '10541341', '5b-3 coid 从根级 cookie 取到', rV.obj.coid);
    ok(!!rV.obj.uid, '5b-4 没有 u_id 时用 coid 顶替 uid 位置', rV.obj.uid);

    const sess = JSON.parse(ls.getItem('jstk.s:' + J.device) || '{}');
    ok(sess.cookie && sess.cookie.indexOf('u_cid=134339174120484301') >= 0, '5b-5 u_cid 也进了会话 cookie');
    ok(sess.cookie && sess.cookie.indexOf('u_co_name=') >= 0, '5b-6 u_co_name 也进了会话 cookie');

    // /api/app/status 是硬编码的"无需口令"应答（不返回 coid）；
    // 真正反映登录态的是 /api/auth/status（走 getStatus → personalUsable）
    const st = await call(J, 'GET', '/api/auth/status');
    ok(st.obj.loggedIn === true && st.obj.coid === '10541341', '★ 5b-7 登录态判定为可用（只认 coid）', JSON.stringify(st.obj).slice(0, 140));
    const stApp = await call(J, 'GET', '/api/app/status');
    ok(stApp.obj.loggedIn === true, '5b-8 /api/app/status 恒为已登录（无口令门禁）', JSON.stringify(stApp.obj).slice(0, 100));
  }

  // ===== 场景 5c：u_sso_token 由后续请求吸收（登录响应里没有它） =====
  {
    log.push('\n===== 场景 5c：u_sso_token 令牌池 =====');
    let searchHeaders = null;
    const fake = async (url, opts) => {
      const u = String(url);
      if (u.includes('SendVerificationV2')) {
        return mockResp({ status: 200, body: { code: 0, data: { cId: 'CID-SSO' }, cookie: null }, setCookies: [] });
      }
      if (u.includes('VerificationV2')) {
        return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
      }
      if (u.includes('GetPageListV2')) {
        searchHeaders = opts.headers || {};
        // 第一次业务请求：服务端下发 u_sso_token
        return mockResp({ status: 200, body: { code: 0, data: { datas: [] } }, setCookies: ['u_sso_token=TOK-FROM-SERVER'] });
      }
      return mockResp({ status: 404, body: {} });
    };
    const { J, ls } = buildSandbox(fake);
    await call(J, 'POST', '/api/auth/sms/send', { phone: PHONE });
    await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '999999' });

    // 第 1 次查询：令牌池还是空的
    await call(J, 'POST', '/api/search', { kw: 'X', mode: 'name' });
    ok(true, '5c-1 首次业务请求已发出（用于吸收 u_sso_token）');

    // 令牌应已落盘
    const tok = ls.getItem('jstk.' + 'sso:tok');
    ok(tok === 'TOK-FROM-SERVER', '★ 5c-2 u_sso_token 已从响应头吸收并落盘', tok);

    // 第 2 次查询：必须带上
    searchHeaders = null;
    await call(J, 'POST', '/api/search', { kw: 'Y', mode: 'name' });
    ok(searchHeaders && searchHeaders['u_sso_token'] === 'TOK-FROM-SERVER', '★ 5c-3 后续业务请求自动带上 u_sso_token', searchHeaders && searchHeaders['u_sso_token']);

    // 登出应清空令牌池
    await call(J, 'POST', '/api/auth/logout', {});
    ok(!ls.getItem('jstk.sso:tok'), '5c-4 登出清空令牌池');
  }

  // ===== 场景 5e：★ 跨登录的旧令牌必须清零（"刚登录就失效"的真因） =====
  //   令牌池是跨登录持久化的。若上一次会话残留的 u_sso_token 被拼进新会话，
  //   它属于上一个已死的会话 → 服务端一律拒绝 → 表现为"登录上去立马失效"。
  {
    log.push('\n===== 场景 5e：跨登录旧令牌清零 =====');
    const seen = [];
    const fake = async (url, opts) => {
      const u = String(url);
      if (u.includes('SendVerificationV2')) {
        return mockResp({ status: 200, body: { code: 0, data: { cId: 'CID-RE' }, cookie: null }, setCookies: [] });
      }
      if (u.includes('VerificationV2')) {
        return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
      }
      if (u.includes('GetPageListV2')) {
        seen.push((opts.headers || {})['u_sso_token']);
        return mockResp({ status: 200, body: { code: 0, data: { datas: [] } }, setCookies: [] });
      }
      return mockResp({ status: 404, body: {} });
    };
    const { J, ls } = buildSandbox(fake);

    // 预置一个"上次会话残留"的旧令牌
    ls.setItem('jstk.sso:tok', 'DEAD-OLD-TOKEN');

    await call(J, 'POST', '/api/auth/sms/send', { phone: PHONE });
    const rv = await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '777777' });
    ok(rv.obj.ok === true, '5e-1 重新登录成功');

    // 登录成功后旧令牌必须已被清掉（否则会污染新会话）
    ok(ls.getItem('jstk.sso:tok') !== 'DEAD-OLD-TOKEN',
      '★ 5e-2 重新登录后旧令牌已被清除（不再污染新会话）', ls.getItem('jstk.sso:tok'));

    // 新会话的 cookie 里绝不能出现那个死令牌
    const sess = JSON.parse(ls.getItem('jstk.s:' + J.device) || '{}');
    ok(String(sess.cookie || '').indexOf('DEAD-OLD-TOKEN') < 0,
      '★ 5e-3 新会话 cookie 不含旧令牌');
    ok(sess.ssoToken !== 'DEAD-OLD-TOKEN', '★ 5e-4 会话记录里的 ssoToken 也不是旧令牌', sess.ssoToken || '(空)');

    // 首次业务请求不应把旧令牌发出去
    await call(J, 'POST', '/api/search', { kw: 'Z', mode: 'name' });
    ok(seen.length >= 1 && seen[0] !== 'DEAD-OLD-TOKEN',
      '★ 5e-5 首个业务请求没有携带旧令牌', seen[0] || '(空)');
  }

  // ===== 场景 5d：粘贴 Cookie 已下线 =====
  {
    log.push('\n===== 场景 5d：粘贴 Cookie 已下线 =====');
    const fake = async () => mockResp({ status: 404, body: {} });
    const { J } = buildSandbox(fake);
    const r = await call(J, 'POST', '/api/auth/bind-cookie', { account: 'x', cookie: 'u_id=1; u_co_id=2' });
    ok(r.obj.ok === false, '5d-1 绑定 Cookie 接口恒返回失败');
    ok(/短信验证码/.test(r.obj.error || ''), '5d-2 错误文案引导用户改用短信验证码', r.obj.error);
  }

  // ===== 场景 6：冷却 —— 60 秒内重复发码应被拦 =====
  {
    log.push('\n===== 场景 6：发码冷却 =====');
    const fake = async (url) => {
      if (String(url).includes('SendVerificationV2')) {
        return mockResp({ status: 200, body: { code: 0, data: { cid: 'CID-COOL' } }, setCookies: [] });
      }
      return mockResp({ status: 404, body: {} });
    };
    const { J } = buildSandbox(fake);
    await call(J, 'POST', '/api/auth/sms/send', { phone: PHONE });
    const r2 = await call(J, 'POST', '/api/auth/sms/send', { phone: PHONE });
    ok(r2.obj.ok === false && /频繁/.test(r2.obj.error), '60 秒内重复发码被拦', r2.obj.error);
  }

  // ===== 场景 7：会话自愈（cookie 藏在各种位置都要能捞到） =====
  {
    log.push('\n===== 场景 7：会话自愈（cookie 藏在各种位置） =====');
    // 7a：藏在 data.data.cookie
    const fakeA = async (url) => {
      if (String(url).includes('VerificationV2')) {
        return mockResp({
          status: 200,
          body: { code: 0, data: { data: { cookie: { u_id: '9001', u_co_id: '8001', u_sso_token: 'S7A' } } } },
          setCookies: [],
        });
      }
      return mockResp({ status: 404, body: {} });
    };
    const a = buildSandbox(fakeA);
    a.ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-7', jar: '', jd: 'J', ua: 'UA' }));
    const rA = await call(a.J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
    ok(rA.obj.ok === true, '7a data.data.cookie 里的 ids 被补全（自愈成功）', JSON.stringify(rA.obj).slice(0, 140));
    ok(rA.obj.coid === '8001', '7a coid 取到', rA.obj.coid);

    // 7b：平铺在 data 上（u_id / u_co_id 与业务字段混在一起）
    const fakeB = async (url) => {
      if (String(url).includes('VerificationV2')) {
        return mockResp({
          status: 200,
          body: { code: 0, data: { u_id: '9002', u_co_id: '8002', u_name: 'tester', uid: 'NOISE-1', coid: 'NOISE-2' }, cookie: null },
          setCookies: ['u_sso_token=S7B'],
        });
      }
      return mockResp({ status: 404, body: {} });
    };
    const b = buildSandbox(fakeB);
    b.ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-7', jar: '', jd: 'J', ua: 'UA' }));
    const rB = await call(b.J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '222222' });
    ok(rB.obj.ok === true, '7b 平铺在 data 上的 u_id/u_co_id 被补全', JSON.stringify(rB.obj).slice(0, 140));
    ok(rB.obj.uid === '9002' && rB.obj.coid === '8002', '7b 未把非 cookie 的 uid/coid 混进来', rB.obj.uid + '/' + rB.obj.coid);

    // 7c：连 coid 都拿不到 → 必须显式报错，且不再甩锅给"粘贴 Cookie"
    const fakeC = async (url) => {
      if (String(url).includes('VerificationV2')) {
        return mockResp({ status: 200, body: { code: 0, data: { something: 1 } }, setCookies: ['u_name=x'] });
      }
      return mockResp({ status: 404, body: {} });
    };
    const c = buildSandbox(fakeC);
    c.ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-7', jar: '', jd: 'J', ua: 'UA' }));
    const rC = await call(c.J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '333333' });
    ok(rC.obj.ok === false && /没拿到/.test(rC.obj.error), '7c 彻底拿不到时显式报错且指明缺什么', rC.obj.error);
    ok(!/粘贴/.test(rC.obj.error || ''), '7c 错误文案不再提"粘贴 Cookie"');

    // 7d：★ 只有 u_co_id、没有 u_id（真实形状）—— 必须判为可用
    const fakeD = async (url) => {
      if (String(url).includes('VerificationV2')) {
        return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
      }
      return mockResp({ status: 404, body: {} });
    };
    const d = buildSandbox(fakeD);
    d.ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-7', jar: '', jd: 'J', ua: 'UA' }));
    const rD = await call(d.J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '444444' });
    ok(rD.obj.ok === true, '★ 7d 无 u_id 也算登录成功（只认 coid）', JSON.stringify(rD.obj).slice(0, 140));
    const dStat = await call(d.J, 'GET', '/api/auth/status');
    ok(dStat.obj.loggedIn === true, '★ 7d 登录态可用');
  }

  // ===== 场景 8：诊断接口（登录诊断面板的后端） =====
  {
    log.push('\n===== 场景 8：/api/diag/auth 诊断接口 =====');
    const fake = async (url) => {
      if (String(url).includes('VerificationV2')) {
        return mockResp({ status: 200, body: realVerifyBody({ u_sso_token: 'SECRET-SSO-Y' }), setCookies: [] });
      }
      return mockResp({ status: 404, body: {} });
    };
    const { J, ls } = buildSandbox(fake);
    const d0 = await call(J, 'GET', '/api/diag/auth');
    ok(d0.obj.ok === true && d0.obj.hasSession === false, '未登录时诊断明确报"无会话"', JSON.stringify(d0.obj).slice(0, 140));

    ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-8', jar: '', jd: 'J', ua: 'UA' }));
    await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '444444' });
    const d1 = await call(J, 'GET', '/api/diag/auth');
    ok(d1.obj.hasSession === true && d1.obj.usable === true, '登录后诊断显示"有会话且可用"', JSON.stringify(d1.obj).slice(0, 200));
    ok(d1.obj.coid === '10541341', '诊断回显 coid', d1.obj.coid);
    ok(d1.obj.uid === '10541341', '诊断里 uid 回退为 coid（无 u_id 时的展示位）', d1.obj.uid);
    ok(typeof d1.obj.cookieKeys === 'string' && d1.obj.cookieKeys.indexOf('u_co_id') >= 0, '诊断列出 cookie 键名（不泄露值）', d1.obj.cookieKeys);
    ok(JSON.stringify(d1.obj).indexOf('u_co_name=') < 0, '★ 诊断不泄露 cookie 值');
  }

  // ===== 场景 9：缺会话时的错误必须留下诊断记录（便于手机上看） =====
  {
    log.push('\n===== 场景 9：失败必须留痕（diagPush） =====');
    const fake = async (url) => {
      if (String(url).includes('VerificationV2')) {
        return mockResp({ status: 200, body: { code: 0, data: { nope: 1 } }, setCookies: ['u_name=y'] });
      }
      return mockResp({ status: 404, body: {} });
    };
    const { J, ls } = buildSandbox(fake);
    ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-9', jar: '', jd: 'J', ua: 'UA' }));
    await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '555555' });
    const d = await call(J, 'GET', '/api/diag/sms');
    const list = (d.obj && d.obj.list) || [];
    const shape = list.filter((x) => x.step === 'verify-shape')[0];
    ok(!!shape, '留下 verify-shape 诊断记录', list.map((x) => x.step).join(','));
    ok(shape && /u_co_id/.test(shape.missing || ''), '记录里写明缺失哪个键', shape && shape.missing);
    ok(shape && typeof shape.respKeys === 'string', '记录里带上响应键名（定位字段位置用）', shape && shape.respKeys);
  }

  // ===== 场景 10：脱敏 —— cookie 原文绝不能出现在"会发给别人的东西"里 =====
  {
    log.push('\n===== 场景 10：脱敏（诊断上报 / 导出） =====');
    const fake = async (url) => {
      if (String(url).includes('VerificationV2')) {
        return mockResp({ status: 200, body: realVerifyBody({ u_co_name: 'SECRET-CO-10-NAME-XX', u_sso_token: 'SECRET-SSO-10' }), setCookies: [] });
      }
      return mockResp({ status: 404, body: {} });
    };
    const { J, ls, sb } = buildSandbox(fake);
    ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-10', jar: '', jd: 'J', ua: 'UA' }));
    await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '666666' });

    const LS = sb.window.LocalStore;
    const rawDump = LS.dump();
    const red = LS.dump({ redact: true });
    const rawStr = JSON.stringify(rawDump);
    const redStr = JSON.stringify(red);

    // 10b：会话 cookie 原文在"会话记录"里必须消失
    //   注意：diag:sms 诊断记录是第三方原始报文，按设计会保留 cookie（见 10f），
    //   所以这里只断言 s: 会话记录这一路，别把诊断记录的残留算进来。
    const redSessOnly = JSON.stringify(Object.keys(red).filter((k) => k.indexOf('s:') === 0).map((k) => red[k]));
    ok(rawStr.indexOf('SECRET-SSO-10') >= 0, '10a 不脱敏时确实含会话 cookie 原文（对照组）');
    ok(redSessOnly.indexOf('SECRET-SSO-10') < 0, '10b ★ 会话记录里的 cookie 原文已被隐去', redSessOnly.slice(0, 120));
    ok(redStr.indexOf('10541341') >= 0, '10c 脱敏后仍保留 coid（排查要用）', '10541341');
    const sessKey = Object.keys(red).filter((k) => k.indexOf('s:') === 0)[0];
    const sess = JSON.parse(red[sessKey]);
    ok(sess.cookieKeys && sess.cookieKeys.indexOf('u_sso_token') >= 0, '10d 脱敏后保留 cookie 键名（含 u_sso_token）', sess.cookieKeys);
    ok(typeof sess.cookieLen === 'number' && sess.cookieLen > 0, '10e 脱敏后保留 cookie 长度', sess.cookieLen);

    // 10f：诊断记录 diag:sms 是"第三方原始报文"，里面必然残留 cookie —— 所以它必须不能出现在 report 里
    //      （report 由前端把 raw/jar 换成"长度+键名"，见 app.js buildReport；这里断言数据源确实含它，
    //       以保证"必须脱敏"这条约束不是空谈）
    const diagRaw = red['diag:sms'] || '';
    ok(diagRaw.indexOf('SECRET-SSO-10') >= 0, '10f 诊断原始记录确实含 cookie（所以前端上报时必须过滤）');

    // 10g：前端上报文本的过滤器本身 —— 长串一律替换
    const SCR = (s) => String(s == null ? '' : s).replace(/[A-Za-z0-9_\-+/=]{40,}/g, (m) => '[长串已隐去 ' + m.length + ' 字]');
    const scrubbed = SCR('gotCookie=u_id=1; u_sso_token=SECRET-SSO-10AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    ok(scrubbed.indexOf('SECRET-SSO-10') < 0, '10g ★ 上报过滤器能吃掉长 token', scrubbed.slice(-40));
    ok(SCR('{"code":10013,"msg":"验证码错误"}') === '{"code":10013,"msg":"验证码错误"}', '10h 过滤器不影响正常短文本');
  }

  // ===== 场景 11：查询时鉴权失效必须"说出来"，绝不能装作"没搜到" =====
  //   ★★ 这是用户反复反馈「登录上去立马失效」的核心回归点 ★★
  //   旧代码：settleByDeadline 把每路的 {__err} catch 成对象，合并循环里
  //          `if (!Array.isArray(list)) return;` 直接静默跳过 →
  //          四路全挂时返回 {ok:true, items:[]}，界面上和"这个货号不存在"一模一样。
  //   新代码：收集 errs[]，全挂时返回 {ok:false, code:'AUTH_REQUIRED', error:'登录态已失效：…'}
  //          并写一条 step='search' 的诊断记录。下面把这个契约钉死。
  {
    log.push('\n===== 场景 11：查询鉴权失效必须显式报错（不再静默空结果）=====');

    // 11a：登录成功，但随后所有业务请求都返回"未登录重定向/无权限"
    {
      // 一个"会失效"的 fetch：登录链路正常，业务接口一律返回登录重定向
      const fake = async (url) => {
        const u = String(url);
        if (u.includes('VerificationV2')) {
          return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
        }
        if (u.includes('ItemApi') || u.includes('item') || u.includes('pageList')) {
          // 模拟服务端判定未登录：返回登录页 HTML（parseJsonResp 会抛 isAuthError）
          return mockResp({ status: 200, body: '<html><head><title>用户登录</title></head><body>login.aspx</body></html>' });
        }
        return mockResp({ status: 404, body: { code: -1 } });
      };
      const { J, ls } = buildSandbox(fake);
      await call(J, 'POST', '/api/config', { uid: '18213826', coid: '10541341' });
      ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-11', jar: '', jd: 'J', ua: 'UA' }));
      const lg = await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '777777' });
      ok(lg.obj.ok === true, '11a-1 登录成功（前置条件）', JSON.stringify(lg.obj).slice(0, 80));

      const r = await call(J, 'POST', '/api/search', { kw: '800532', mode: 'both' });
      ok(r.obj.ok === false, '11a-2 ★ 查询鉴权失效 → ok:false（以前是 ok:true + 空列表）', 'ok=' + r.obj.ok);
      ok(r.status === 401, '11a-3 ★ 返回 401 让前端能识别重新登录', 'HTTP ' + r.status);
      ok(r.obj.code === 'AUTH_REQUIRED', '11a-4 ★ code 为 AUTH_REQUIRED', 'code=' + r.obj.code);
      ok(/登录态已失效/.test(String(r.obj.error || '')), '11a-5 错误文案说明是登录态问题', String(r.obj.error).slice(0, 60));

      // 11a-6/7：必须留下 search 诊断记录（这是我们唯一能拿到的现场）
      const d = await call(J, 'GET', '/api/diag/sms');
      const list = (d.obj && d.obj.list) || [];
      const rec = list.filter((x) => x.step === 'search')[0];
      ok(!!rec, '11a-6 ★ 留下了 step=search 的诊断记录', list.map((x) => x.step).join(','));
      ok(rec && rec.errCount === rec.modeCount && rec.modeCount >= 1, '11a-7 记录里写明"几路全挂"', rec && (rec.errCount + '/' + rec.modeCount));
      ok(rec && rec.allAuth === true, '11a-8 记录标记 allAuth=true（便于快速定性）', rec && String(rec.allAuth));
      ok(rec && typeof rec.err === 'string' && rec.err.length > 0, '11a-9 记录了错误原文（定因用）', rec && String(rec.err).slice(0, 50));
      ok(rec && rec.kw === '800532', '11a-10 记录了查询关键词', rec && rec.kw);
    }

    // 11b：反向断言 —— 没搜到（业务成功但空列表）必须仍是 ok:true，
    //      否则修复本身会造成"搜什么都报错"的新故障
    {
      const fake = async (url) => {
        const u = String(url);
        if (u.includes('VerificationV2')) {
          return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
        }
        // 业务正常：返回合法 JSON、code:0、空数据
        return mockResp({ status: 200, body: { code: 0, data: { list: [], total: 0, hasNext: false } }, setCookies: [] });
      };
      const { J, ls } = buildSandbox(fake);
      await call(J, 'POST', '/api/config', { uid: '18213826', coid: '10541341' });
      ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-11B', jar: '', jd: 'J', ua: 'UA' }));
      await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '888888' });
      const r = await call(J, 'POST', '/api/search', { kw: 'NOT-EXIST-999', mode: 'both' });
      ok(r.obj.ok === true, '11b-1 ★ 真的没搜到 → 仍是 ok:true（不能误报错误）', 'ok=' + r.obj.ok);
      ok(Array.isArray(r.obj.items) && r.obj.items.length === 0, '11b-2 空结果正常返回空列表');
    }

    // 11c：传输层失败（fetch 直接 reject，就是真机上那句 `Failed to fetch`）
    //      ★ 必须与"鉴权失效"分开：前者该查网络，后者该重登，给错引导用户白折腾。
    {
      const fake = async (url) => {
        const u = String(url);
        if (u.includes('VerificationV2')) {
          return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
        }
        // 业务请求：模拟网络层直接抛错（浏览器里就是 Failed to fetch）
        return Promise.reject(new Error('Failed to fetch'));
      };
      const { J, ls } = buildSandbox(fake);
      await call(J, 'POST', '/api/config', { uid: '18213826', coid: '10541341' });
      ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-11C', jar: '', jd: 'J', ua: 'UA' }));
      await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '999999' });
      const r = await call(J, 'POST', '/api/search', { kw: '800532', mode: 'both' });
      ok(r.obj.ok === false, '11c-1 网络失败 → ok:false', 'ok=' + r.obj.ok);
      ok(r.obj.code === 'NETWORK_ERROR', '11c-2 ★ 标为 NETWORK_ERROR，不是 AUTH_REQUIRED', 'code=' + r.obj.code);
      ok(r.status === 502, '11c-3 ★ 状态码 502（区别于鉴权的 401）', 'HTTP ' + r.status);
      ok(/网络请求失败/.test(String(r.obj.error || '')), '11c-4 文案说明是网络问题', String(r.obj.error).slice(0, 60));
      ok(!/登录态/.test(String(r.obj.error || '')), '11c-5 ★ 不误导用户去重新登录', String(r.obj.error).slice(0, 60));
      // 诊断必须记下这两条关键信息
      const d = await call(J, 'GET', '/api/diag/sms');
      const rec = ((d.obj && d.obj.list) || []).filter((x) => x.step === 'search')[0];
      ok(!!rec, '11c-6 留下 search 诊断记录');
      ok(rec && rec.allNet === true, '11c-7 ★ 记录里 allNet=true', rec && String(rec.allNet));
      ok(rec && rec.netErrs === rec.modeCount, '11c-8 记录网络失败路数', rec && (rec.netErrs + '/' + rec.modeCount));
    }

    // 11d：cfg 丢了 coid 时必须从会话回填（否则业务 URL 带着空 owner_coid 发出去）
    //      ★ 这是 `Failed to fetch` 最可能的真因：归属公司为空 → 服务端读不到租户 → 连接被拖死。
    {
      const seen = [];
      const fake = async (url) => {
        const u = String(url);
        if (u.includes('VerificationV2')) {
          return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
        }
        seen.push(u);
        return mockResp({ status: 200, body: { code: 0, data: { list: [], total: 0 } }, setCookies: [] });
      };
      const { J, ls, sb } = buildSandbox(fake);
      ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-11D', jar: '', jd: 'J', ua: 'UA' }));
      await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
      // ★ 故意把 cfg 的 coid 抹掉，模拟"cfg 丢了归属公司"
      const cfgRaw = JSON.parse(ls.getItem('jstk.cfg') || '{}');
      delete cfgRaw.coid;
      // LocalStore 有内存缓存，测试也必须走它的写入接口；直接改 localStorage
      // 会留下旧缓存，导致这个用例假失败。
      await sb.LocalStore.set('cfg', JSON.stringify(cfgRaw));

      const r = await call(J, 'POST', '/api/search', { kw: '800532', mode: 'both' });
      ok(r.obj.ok === true, '11d-1 ★ cfg 缺 coid 时仍能查询（从会话回填）', 'ok=' + r.obj.ok);
      const backfilled = JSON.parse(ls.getItem('jstk.cfg') || '{}');
      ok(backfilled.coid === '10541341', '11d-2 ★ 回填后的 coid 已落盘', backfilled.coid);
      // 发出去的 URL 里 owner_co_id / authorize_co_id 必须非空
      // ⚠ 参数名是 owner_co_id / authorize_co_id（co 与 id 之间有下划线），
      //   写正则时别漏掉那个下划线 —— 我第一版写成 owner_coid 结果一个都匹配不到。
      const bizUrls = seen.filter((u) => /ItemApi/i.test(u));
      const bad = bizUrls.filter((u) => /owner_co_id=(&|$)/.test(u) || /authorize_co_id=(&|$)/.test(u));
      ok(bizUrls.length > 0, '11d-3 确实发出了业务请求', bizUrls.length + ' 个');
      ok(bad.length === 0, '11d-4 ★ 没有任何 URL 带着空的 owner_co_id', bad.length + ' 个空值');
      ok(bizUrls.some((u) => /owner_co_id=10541341/.test(u)), '11d-5 ★ URL 里带上了正确的 coid', '10541341');
      ok(bizUrls.every((u) => /authorize_co_id=10541341/.test(u)), '11d-6 ★ authorize_co_id 也全部带上', '10541341');
    }

    // 12：★★ 请求流水日志（第八轮新增）—— 用户要的「日志」。
    //     核心契约：**查询链路上任何失败都必须留下现场**，尤其要覆盖
    //     以前完全黑盒的三种情况：① 传输层失败（Failed to fetch / 超时）
    //     ② requireSession 提前 return ③ 搜索 deadline 超时。
    {
      // 12a：成功的查询也要有完整流水（含实际 URL、状态码、响应摘要）
      {
        const seen = [];
        const fake = async (url) => {
          const u = String(url);
          if (u.includes('VerificationV2')) return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
          seen.push(u);
          return mockResp({ status: 200, body: { code: 0, data: { datas: [{ sku_id: 'S1', sku_code: '800532', name: '测试货品', orderable: 7 }] } }, setCookies: [] });
        };
        const { J, ls } = buildSandbox(fake);
        ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-12A', jar: '', jd: 'J', ua: 'UA' }));
        await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
        await call(J, 'POST', '/api/diag/reqlog/clear', {});
        const r = await call(J, 'POST', '/api/search', { kw: '800532', mode: 'both' });
        ok(r.obj.ok === true, '12a-1 查询成功', 'ok=' + r.obj.ok);
        const lg = await call(J, 'GET', '/api/diag/reqlog');
        const list = (lg.obj && lg.obj.list) || [];
        ok(list.length > 0, '12a-2 ★ 成功查询后日志非空', list.length + ' 条');
        ok(list.some((x) => x.kind === 'search-start'), '12a-3 ★ 有 search-start 起点记录');
        ok(list.some((x) => x.kind === 'search-done'), '12a-4 ★ 有 search-done 收尾记录');
        ok(list.some((x) => x.kind === 'search-params'), '12a-5 ★ 有 search-params（含 coid/URL）');
        const prm = list.filter((x) => x.kind === 'search-params')[0];
        ok(prm && prm.curCoid === '10541341', '12a-6 ★ 参数记录里 coid 正确', prm && prm.curCoid);
        ok(prm && /owner_co_id=10541341/.test(String(prm.url || '')), '12a-7 ★ 参数记录里有实际 URL', prm && String(prm.url).slice(-50));
        const doneRec = list.filter((x) => x.kind === 'done')[0];
        ok(!!doneRec, '12a-8 ★ 每个 outbound 请求都有 done 记录');
        ok(doneRec && doneRec.status === 200, '12a-9 记录里含状态码', doneRec && doneRec.status);
        ok(doneRec && typeof doneRec.ms === 'number', '12a-10 记录里含耗时');
        ok(doneRec && String(doneRec.body || '').length > 0, '12a-11 ★ 记录里含响应摘要片段');
      }

      // 12b：★★ 传输层失败必须留下 transport 记录 —— 这正是 `Failed to fetch` 那一类。
      //      以前它只冒到前端变成一句字符串，日志里什么都没有。
      {
        const fake = async (url) => {
          if (String(url).includes('VerificationV2')) return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
          return Promise.reject(new Error('Failed to fetch'));
        };
        const { J, ls } = buildSandbox(fake);
        ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-12B', jar: '', jd: 'J', ua: 'UA' }));
        await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
        await call(J, 'POST', '/api/diag/reqlog/clear', {});
        await call(J, 'POST', '/api/search', { kw: '800532', mode: 'both' });
        const lg = await call(J, 'GET', '/api/diag/reqlog');
        const list = (lg.obj && lg.obj.list) || [];
        const tr = list.filter((x) => x.kind === 'transport');
        ok(tr.length > 0, '12b-1 ★★ 传输层失败留下了 transport 记录（这是 Failed to fetch 的现场）', tr.length + ' 条');
        ok(tr[0] && tr[0].errType === 'NETWORK', '12b-2 ★ 失败类型标为 NETWORK', tr[0] && tr[0].errType);
        ok(tr[0] && /Failed to fetch/i.test(String(tr[0].err || '')), '12b-3 ★ 保留了浏览器原始报错', tr[0] && String(tr[0].err).slice(0, 40));
        ok(tr[0] && tr[0].ms !== undefined, '12b-4 记录了耗时（用来区分超时/秒断）');
        const fl = list.filter((x) => x.kind === 'search-fail')[0];
        ok(!!fl, '12b-5 ★ 搜索层也留了结论记录');
        ok(fl && fl.verdict === 'NETWORK_ERROR', '12b-6 ★ 结论判定为 NETWORK_ERROR', fl && fl.verdict);
      }

      // 12c：★★ 搜索超时必须留痕 —— 以前 partial 路径是**完全静默**的：
      //      lists 被置空、errs 恒空，界面上和"真的没搜到"一模一样。
      {
        const fake = async (url) => {
          const u = String(url);
          if (u.includes('VerificationV2')) return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
          // 业务请求：永不 resolve —— 逼出 deadline 超时
          return new Promise(() => {});
        };
        const { J, ls } = buildSandbox(fake);
        ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-12C', jar: '', jd: 'J', ua: 'UA' }));
        await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
        await call(J, 'POST', '/api/diag/reqlog/clear', {});
        const r = await call(J, 'POST', '/api/search', { kw: '800532', mode: 'both' });
        const lg = await call(J, 'GET', '/api/diag/reqlog');
        const list = (lg.obj && lg.obj.list) || [];
        const to = list.filter((x) => x.kind === 'search-timeout');
        ok(to.length > 0, '12c-1 ★★ 搜索超时留下了记录（以前完全静默）', to.length + ' 条');
        ok(to[0] && to[0].deadline > 0, '12c-2 记录了 deadline 值', to[0] && to[0].deadline);
        ok(r.obj.partial === true || r.obj.ok === true, '12c-3 超时仍按 partial 语义返回', 'partial=' + r.obj.partial);
      }

      // 12d：日志必须脱敏 —— 绝不能让 cookie / token 原文进入可外发的日志
      {
        const fake = async (url) => {
          const u = String(url);
          if (u.includes('VerificationV2')) return mockResp({ status: 200, body: realVerifyBody(), setCookies: ['u_sso_token=SECRETTOKEN1234567890; Path=/'] });
          return mockResp({ status: 200, body: { code: 0, data: { datas: [] } }, setCookies: [] });
        };
        const { J, ls } = buildSandbox(fake);
        ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-12D', jar: '', jd: 'J', ua: 'UA' }));
        await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
        await call(J, 'POST', '/api/search', { kw: '800532', mode: 'both' });
        const lg = await call(J, 'GET', '/api/diag/reqlog');
        const blob = JSON.stringify((lg.obj && lg.obj.list) || []);
        ok(blob.indexOf('SECRETTOKEN1234567890') < 0, '12d-1 ★★ 日志里没有 token 原文', '已检查');
        // url 里只保留参数结构（长值折叠成 [lenN]）
        ok(blob.indexOf('u_sso_token=') < 0 || /\[len\d+\]/.test(blob), '12d-2 ★ URL 里的长参数被折叠', '已检查');
      }

      // 12e：清空日志接口有效
      {
        const fake = async (url) => {
          if (String(url).includes('VerificationV2')) return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
          return mockResp({ status: 200, body: { code: 0, data: { datas: [] } }, setCookies: [] });
        };
        const { J, ls } = buildSandbox(fake);
        ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-12E', jar: '', jd: 'J', ua: 'UA' }));
        await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
        const before = await call(J, 'GET', '/api/diag/reqlog');
        ok(((before.obj && before.obj.list) || []).length > 0, '12e-1 清空前有记录');
        await call(J, 'POST', '/api/diag/reqlog/clear', {});
        const after = await call(J, 'GET', '/api/diag/reqlog');
        ok(((after.obj && after.obj.list) || []).length === 0, '12e-2 ★ 清空后记录为 0');
      }

      // ===== 13：★★★ 会话 cookie 池（第八轮的**决定性修复**）=====
      // 真机日志证据：业务请求带着含 u_sso_token 的 cookie，服务端却回
      //   {"code":-1,"msg":"未登录"}
      // 早先逆向 erp321 实测记录过：**鉴权 = u_sso_token + p_50 + u_json 三件套**，
      // 单独给 u_sso_token 无效。老代码的 httpReq 只挑 u_sso_token 存、其余全丢，
      // 于是 p_50 / u_json 永远攒不齐 → 恒判未登录。
      // 修复 = 把"令牌池"升级为"cookie 池"，所有会话类 cookie 一律吸收合并。

      // 13a：服务端后续响应下发的 p_50 / u_json 必须被吸收，并真的带进业务请求
      {
        const seen = [];
        let bizCount = 0;
        const fake = async (url) => {
          const u = String(url);
          if (u.includes('VerificationV2')) {
            return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
          }
          seen.push({ url: u, cookie: null });
          bizCount++;
          // ★ 第一次业务请求：服务端用 Set-Cookie 下发 p_50 / u_json（模拟真实行为）
          if (bizCount === 1) {
            return mockResp({
              status: 200,
              body: { code: 0, data: { datas: [] } },
              setCookies: ['p_50=P50VALUE', 'u_json=JSONVALUE', 'acw_tc=WAFNOISE'],
            });
          }
          return mockResp({ status: 200, body: { code: 0, data: { datas: [] } }, setCookies: [] });
        };
        const { J, ls, fetchCalls } = buildSandbox(fake);
        ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-13A', jar: '', jd: 'J', ua: 'UA' }));
        await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
        // 第一次搜索 → 吸收 p_50/u_json
        await call(J, 'POST', '/api/search', { kw: '800532', mode: 'name' });
        // 看看 cookie 池里有没有
        const jarRaw = ls.getItem('jstk.cookie:jar');
        const jar = jarRaw ? JSON.parse(jarRaw) : {};
        ok(jar.p_50 === 'P50VALUE', '13a-1 ★★ p_50 被吸收进 cookie 池', jar.p_50);
        ok(jar.u_json === 'JSONVALUE', '13a-2 ★★ u_json 被吸收进 cookie 池', jar.u_json);
        ok(jar.acw_tc === undefined, '13a-3 ★ WAF 噪音(acw_tc)未被吸收', String(jar.acw_tc));
        // 第二次搜索 → 发出的 cookie 必须带上 p_50 / u_json
        await call(J, 'POST', '/api/search', { kw: '800532', mode: 'name' });
        const lg = await call(J, 'GET', '/api/diag/reqlog');
        const prms = ((lg.obj && lg.obj.list) || []).filter((x) => x.kind === 'search-params');
        const last = prms[0];
        ok(last && last.hasP50 === true, '13a-4 ★★ 后续搜索带上了 p_50', last && String(last.hasP50));
        ok(last && last.hasUJson === true, '13a-5 ★★ 后续搜索带上了 u_json', last && String(last.hasUJson));
        ok(last && /p_50/.test(String(last.cookieKeys || '')), '13a-6 ★ cookieKeys 里能看到 p_50', last && String(last.cookieKeys).slice(0, 80));
      }

      // 13b：诊断接口必须能一眼看出"鉴权三件套齐没齐"
      {
        const fake = async (url) => {
          const u = String(url);
          if (u.includes('VerificationV2')) return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
          return mockResp({ status: 200, body: { code: 0, data: { datas: [] } }, setCookies: ['p_50=P', 'u_json=J', 'u_sso_token=TOK'] });
        };
        const { J, ls } = buildSandbox(fake);
        ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-13B', jar: '', jd: 'J', ua: 'UA' }));
        await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
        await call(J, 'POST', '/api/search', { kw: '800532', mode: 'name' });
        const d = await call(J, 'GET', '/api/diag/auth');
        ok(d.obj.authReady === true, '13b-1 ★★ 诊断报告 authReady=真（三件套齐全）', String(d.obj.authReady));
        ok(d.obj.hasP50 === true, '13b-2 诊断里有 p_50 标记');
        ok(d.obj.hasUJson === true, '13b-3 诊断里有 u_json 标记');
        ok(typeof d.obj.mergedKeys === 'string' && d.obj.mergedKeys.length > 0, '13b-4 ★ 报出实际发出的 cookie 键名', String(d.obj.mergedKeys).slice(0, 80));
      }

      // 13c：★★ 重新登录必须清空 cookie 池（否则死会话的 p_50/u_json 会污染新会话）
      {
        const fake = async (url) => {
          if (String(url).includes('VerificationV2')) return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
          return mockResp({ status: 200, body: { code: 0, data: { datas: [] } }, setCookies: [] });
        };
        const { J, ls } = buildSandbox(fake);
        // 预置一个"上个会话"的 cookie 池
        ls.setItem('jstk.cookie:jar', JSON.stringify({ p_50: 'DEAD-P50', u_json: 'DEAD-JSON' }));
        ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-13C', jar: '', jd: 'J', ua: 'UA' }));
        await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
        const jarRaw = ls.getItem('jstk.cookie:jar');
        const jar = jarRaw ? JSON.parse(jarRaw) : {};
        ok(jar.p_50 !== 'DEAD-P50', '13c-1 ★★ 登录后旧会话的 p_50 已清除', String(jar.p_50));
        ok(jar.u_json !== 'DEAD-JSON', '13c-2 ★★ 登录后旧会话的 u_json 已清除', String(jar.u_json));
      }

      // 13d：★★ 传输层失败必须自动重试一次（真机日志里"瞬间全断"的场景）
      //     ⚠ 用 mode:'name'（单路），所以 1 次逻辑请求 = 最多 2 次 fetch。
      //       第一版我写了 `attempts > 2` 是错的 —— 单路不可能有 3 次。
      //       正确判据：**第一次仍失败、第二次成功** → 恰好 2 次 fetch 且查询成功。
      //     ★ 第十轮：登录后多了一个 bootstrap GET ——
      //       它也走 fetch，必须单独分支，否则会把计数撑爆（这个坑差点再踩）。
      //     ★ 第十二轮：bootstrap 的 URL 从 `www.erp321.com/` 改成了
      //       `apiweb|api.erp321.com/.../GetShops`（前者在 WebView 里 CORS 全灭，
      //       从没走通过）。这里用 isBootstrap() 同时匹配新旧形态，避免再因 URL
      //       变更而误判。
      {
        let attempts = 0;
        const fake = async (url) => {
          const u = String(url);
          if (u.includes('VerificationV2')) return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
          if (isBootstrap(u)) return mockResp({ status: 200, body: '<html>bootstrap</html>', setCookies: [] });
          attempts++;
          // 第 1 次直接抛 Failed to fetch，重试（第 2 次）恢复
          if (attempts <= 1) return Promise.reject(new Error('Failed to fetch'));
          return mockResp({ status: 200, body: { code: 0, data: { datas: [{ sku_id: 'S9', sku_code: '800532', name: 'X', orderable: 1 }] } }, setCookies: [] });
        };
        const { J, ls } = buildSandbox(fake);
        ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-13D', jar: '', jd: 'J', ua: 'UA' }));
        await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
        const r = await call(J, 'POST', '/api/search', { kw: '800532', mode: 'name' });
        ok(attempts === 2, '13d-1 ★★ 传输层失败恰好重试一次（共 2 次 fetch）', '尝试 ' + attempts + ' 次');
        ok(r.obj.ok === true, '13d-2 ★★ 重试后查询成功', 'ok=' + r.obj.ok);
        ok((r.obj.items || []).length === 1, '13d-3 ★★ 重试拿到了真实结果', (r.obj.items || []).length + ' 条');
      }

      // 13e：鉴权错误**绝不重试**（重试只会加重风控，且没有意义）
      {
        let bizAttempts = 0;
        const fake = async (url) => {
          const u = String(url);
          if (u.includes('VerificationV2')) return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
          // ★ 第十轮：bootstrap GET 不算业务尝试（best-effort，返回什么都无所谓）
          // ★ 第十二轮：用 isBootstrap 匹配新旧 URL 形态
          if (isBootstrap(u)) return mockResp({ status: 200, body: '<html>bootstrap</html>', setCookies: [] });
          bizAttempts++;
          return mockResp({ status: 200, body: { code: -1, msg: '未登录' }, setCookies: [] });
        };
        const { J, ls } = buildSandbox(fake);
        ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-13E', jar: '', jd: 'J', ua: 'UA' }));
        await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
        await call(J, 'POST', '/api/search', { kw: '800532', mode: 'name' });
        // 鉴权错误只应尝试 1 次（+ 可能的一次现有自愈补打，但绝不因 isNetError 重试）
        ok(bizAttempts <= 2, '13e-1 ★ 鉴权错误不做额外重试', bizAttempts + ' 次');
      }

      // ===== 14：★★★ 第十轮 —— 循环依赖根治（用户报「还是失败 仔细从头检查一下」的修复）=====
      // 第九轮的池子靠"后续响应 Set-Cookie"吸收 p_50/u_json，但被拒的响应（未登录）
      // **永远不会**补发这些 cookie → 池子永远空（真机诊断实证：cookie池键: 空）。
      // 修复 = 三个来源补齐：
      //   ① 根级 cookie 全键接收（原 COOKIE_KEY_RE 白名单把 p_50/u_json 丢在根级）
      //   ② 清池提前到验证请求之前（原 verify 后清，把登录自己吸收的抹掉）
      //   ③ 登录后 bootstrap GET www.erp321.com（第二个吸收来源）

      // 14a：登录响应根级 cookie 直接带三件套 → 必须原样进入会话与业务请求
      {
        let bizCookie = '';
        const fake = async (url, opts) => {
          const u = String(url);
          if (u.includes('VerificationV2')) {
            return mockResp({
              status: 200,
              body: realVerifyBody({ p_50: 'P50-ROOT', u_json: 'UJSON-ROOT', u_sso_token: 'TOK-ROOT' }),
              setCookies: [],
            });
          }
          if (isBootstrap(u)) return mockResp({ status: 200, body: '<html>bootstrap</html>', setCookies: [] });
          if (u.includes('GetPageListV2')) {
            bizCookie = ((opts || {}).headers || {}).cookie || '';
            return mockResp({ status: 200, body: { code: 0, data: { datas: [] } }, setCookies: [] });
          }
          return mockResp({ status: 404, body: {} });
        };
        const { J, ls } = buildSandbox(fake);
        ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-14A', jar: '', jd: 'J', ua: 'UA' }));
        const rv = await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
        ok(rv.obj.ok === true, '14a-0 登录成功（前置条件）', JSON.stringify(rv.obj).slice(0, 80));
        const sess = JSON.parse(ls.getItem('jstk.s:' + J.device) || '{}');
        ok(String(sess.cookie || '').indexOf('p_50=P50-ROOT') >= 0,
          '★ 14a-1 ★★ 根级 cookie 的 p_50 进入会话（白名单丢键 bug 已修）');
        ok(String(sess.cookie || '').indexOf('u_json=UJSON-ROOT') >= 0,
          '★ 14a-2 ★★ 根级 cookie 的 u_json 进入会话');
        ok(String(sess.cookie || '').indexOf('u_sso_token=TOK-ROOT') >= 0,
          '★ 14a-3 根级 cookie 的 u_sso_token 进入会话');
        await call(J, 'POST', '/api/search', { kw: '800532', mode: 'name' });
        ok(bizCookie.indexOf('p_50=P50-ROOT') >= 0 && bizCookie.indexOf('u_json=UJSON-ROOT') >= 0,
          '★ 14a-4 ★★ 业务请求的 cookie 头带上了完整三件套', String(bizCookie).slice(0, 120));
      }

      // 14b：bootstrap —— 登录响应没带的，从 ERP 入口页 Set-Cookie 补齐
      {
        const fake = async (url) => {
          const u = String(url);
          if (u.includes('VerificationV2')) return mockResp({ status: 200, body: realVerifyBody(), setCookies: [] });
          if (isBootstrap(u)) {
            return mockResp({ status: 200, body: '<html>erp entry</html>', setCookies: ['p_50=FROM-BOOTSTRAP', 'u_json=JFROM-BOOT', 'acw_tc=WAF-BOOT'] });
          }
          return mockResp({ status: 404, body: {} });
        };
        const { J, ls } = buildSandbox(fake);
        ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-14B', jar: '', jd: 'J', ua: 'UA' }));
        await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
        const jar = JSON.parse(ls.getItem('jstk.cookie:jar') || '{}');
        ok(jar.p_50 === 'FROM-BOOTSTRAP', '★ 14b-1 ★★ bootstrap 响应的 p_50 被吸收进池子', jar.p_50);
        ok(jar.u_json === 'JFROM-BOOT', '★ 14b-2 bootstrap 响应的 u_json 被吸收');
        ok(jar.acw_tc === undefined, '14b-3 bootstrap 同样不吸收 WAF 噪音');
        const sess = JSON.parse(ls.getItem('jstk.s:' + J.device) || '{}');
        ok(String(sess.cookie || '').indexOf('p_50=FROM-BOOTSTRAP') >= 0,
          '★ 14b-4 bootstrap 吸收项已并入会话 cookie');
      }

      // 14c：清池时序 —— 旧池清零发生在验证请求**之前**，本次登录自己的吸收必须存活
      //     （这正是第九轮"cookie池键: 空"的时序根因）
      {
        const fake = async (url) => {
          const u = String(url);
          if (u.includes('VerificationV2')) {
            return mockResp({ status: 200, body: realVerifyBody(), setCookies: ['p_50=NEW-P50', 'u_json=NEW-JSON', 'u_sso_token=NEW-TOK'] });
          }
          if (isBootstrap(u)) return mockResp({ status: 200, body: '<html>b</html>', setCookies: [] });
          return mockResp({ status: 404, body: {} });
        };
        const { J, ls } = buildSandbox(fake);
        // 预置上个死会话的残留
        ls.setItem('jstk.cookie:jar', JSON.stringify({ p_50: 'DEAD-P50', u_json: 'DEAD-JSON' }));
        ls.setItem('jstk.sso:tok', 'DEAD-TOK');
        ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-14C', jar: '', jd: 'J', ua: 'UA' }));
        await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
        const jar = JSON.parse(ls.getItem('jstk.cookie:jar') || '{}');
        ok(jar.p_50 === 'NEW-P50', '★ 14c-1 ★★ 本次验证响应吸收的 p_50 存活（清池不再抹掉它）', jar.p_50);
        ok(jar.u_json === 'NEW-JSON', '★ 14c-2 u_json 同理', jar.u_json);
        ok(jar.p_50 !== 'DEAD-P50' && jar.u_json !== 'DEAD-JSON', '14c-3 旧会话残留确已清零');
        ok(ls.getItem('jstk.sso:tok') === 'NEW-TOK', '★ 14c-4 令牌池同理：旧的清、新的留', ls.getItem('jstk.sso:tok'));
        const sess = JSON.parse(ls.getItem('jstk.s:' + J.device) || '{}');
        ok(String(sess.cookie || '').indexOf('u_sso_token=NEW-TOK') >= 0,
          '★ 14c-5 新令牌进入会话 cookie（提前清池的直接效果）');
      }
    }
  }

  // ===== 15：★★★ 第十四轮 —— 入库接口 ASP.NET 回调契约 =====
  // 真机报错：「入库接口响应异常（HTTP 200）」。
  // 根因：老 purchaseForm 是**凭空猜的** —— `__CALLBACKPARAM` 传空串、少 owner_co_id/
  //   authorize_co_id/__VIEWSTATE，服务端拿不到有效参数 → 回的不是 JSON（是页面 HTML）
  //   → JSON.parse 失败 → 抛该错。HTTP 200 说明网络层没问题，纯粹是报文形状不对。
  // 修法：照抄上游（线上真跑通的实现）的 ASP.NET 标准回调格式，并把 ServiceStack 的
  //   `0|{...}` 数字前缀剥掉、把两层结构（外层 IsSuccess + 内层 JSON 字符串 ReturnValue）
  //   里的 `datas` 抽出来。实测 89 条真实入库单。
  // 这一组用例锁的就是这个契约 —— 以后谁改回猜的形状，这里立刻红。
  {
    log.push('\n===== 场景 15：入库接口 ASP.NET 回调契约（第十四轮）=====');

    // 15a：purchaseForm 产出的表单必须带齐 ASP.NET 回调三要素
    {
      const { T } = buildSandbox(async () => mockResp({ status: 404, body: {} }));
      const cfg = { coid: '10541341', owner_co_id: '10541341', authorize_co_id: '10541341' };
      const qs = T.purchaseForm(cfg, 1, null, [
        { k: 'io_date', v: '2026-09-08 00:00:00', c: '>=' },
        { k: 'io_date', v: '2026-09-16 00:00:00', c: '<=' },
      ]);
      const p = new URLSearchParams(qs);
      ok(!!p.get('__CALLBACKPARAM'), '15a-1 ★★ 带 __CALLBACKPARAM（老实现是空串，服务端直接回 HTML）');
      ok(/LoadDataToJSON/.test(p.get('__CALLBACKPARAM') || ''), '15a-2 ★★ __CALLBACKPARAM 含 LoadDataToJSON', String(p.get('__CALLBACKPARAM')).slice(0, 90));
      ok(p.get('owner_co_id') === '10541341', '15a-3 ★★ 带 owner_co_id', p.get('owner_co_id'));
      ok(p.get('authorize_co_id') === '10541341', '15a-4 ★ 带 authorize_co_id', p.get('authorize_co_id'));
      ok(p.get('__VIEWSTATEGENERATOR') !== null, '15a-5 ★ 带 __VIEWSTATEGENERATOR');
      ok(p.get('__VIEWSTATE') !== null, '15a-6 ★ 带 __VIEWSTATE');
      ok(p.get('_jt_page_count_enabled') !== null, '15a-7 ★ 带 _jt_page_count_enabled');
      ok(p.get('__CALLBACKID') === 'JTable1', '15a-8 __CALLBACKID=JTable1', p.get('__CALLBACKID'));
      ok(p.get('_jt_page_size') === '100', '15a-9 ★ 列表页 size=100（白名单内，90+ 单不被截断）', p.get('_jt_page_size'));
      // Args[1] 必须是 filters **数组**（不是对象），这是上游实测形状
      let args = null;
      try { args = JSON.parse(p.get('__CALLBACKPARAM')).Args; } catch (e) { args = null; }
      ok(Array.isArray(args) && args.length === 3, '15a-10 ★★ Args=[page, filtersJSON, "{}"] 三段', JSON.stringify(args).slice(0, 60));
      let farr = null;
      try { farr = JSON.parse(args[1]); } catch (e) { farr = null; }
      ok(Array.isArray(farr) && farr.length === 2 && farr[0].k === 'io_date' && farr[0].c === '>=',
        '15a-11 ★★ filters 是 [{k,v,c}] 数组（老实现传的是对象，服务端不认）', JSON.stringify(farr).slice(0, 90));
      // 老字段必须绝迹
      ok(p.get('_jt_search_json') === null, '15a-12 ★ 老字段 _jt_search_json 已清除');
      ok(p.get('io_date_begin') === null, '15a-13 ★ 老字段 io_date_begin 已清除');
    }

    // 15b：明细表单用 io_id 定位，不分页
    {
      const { T } = buildSandbox(async () => mockResp({ status: 404, body: {} }));
      const cfg = { coid: '10541341', owner_co_id: '10541341', authorize_co_id: '10541341' };
      const p = new URLSearchParams(T.purchaseForm(cfg, 1, 'IO-9527', null));
      ok(p.get('io_id') === 'IO-9527', '15b-1 ★ 明细表单带 io_id', p.get('io_id'));
      ok(p.get('wms_co_id') === '10541341', '15b-2 ★ 明细表单带 wms_co_id', p.get('wms_co_id'));
      ok(p.get('_jt_page_size') === '250', '15b-3 明细页 size=250', p.get('_jt_page_size'));
      ok(/LoadDataToJSON/.test(p.get('__CALLBACKPARAM') || ''), '15b-4 ★ 明细也走同一回调协议');
    }

    // 15c：parseAspxResp 剥 `0|` 前缀 + 抽 datas（内层是 JSON 字符串）
    {
      const { T } = buildSandbox(async () => mockResp({ status: 404, body: {} }));
      const inner = JSON.stringify({ dp: { PageSize: 100, DataCount: 2 }, datas: [{ io_id: 'IO-1' }, { io_id: 'IO-2' }] });
      const outer = JSON.stringify({ IsSuccess: true, ExceptionMessage: '', ReturnValue: inner, TotalCount: 0 });
      const r = T.parseAspxResp(200, '0|' + outer, { get: () => null });
      ok(Array.isArray(r.datas) && r.datas.length === 2, '15c-1 ★★ 从两层结构抽出 datas（ReturnValue 是 JSON 字符串）', (r.datas || []).length + ' 条');
      ok(r.datas[0].io_id === 'IO-1', '15c-2 行数据可读', r.datas[0] && r.datas[0].io_id);
      ok(r.raw && r.raw.IsSuccess === true, '15c-3 外层原样保留');
    }

    // 15d：无 `0|` 前缀的裸 JSON 同样能解
    {
      const { T } = buildSandbox(async () => mockResp({ status: 404, body: {} }));
      const inner = JSON.stringify({ datas: [{ io_id: 'IO-9' }] });
      const outer = JSON.stringify({ IsSuccess: true, ReturnValue: inner });
      const r = T.parseAspxResp(200, outer, { get: () => null });
      ok(Array.isArray(r.datas) && r.datas.length === 1, '15d-1 ★ 无数字前缀也能解析', (r.datas || []).length + ' 条');
    }

    // 15e：★ 回归——业务接口回 HTML 一律按登录态失效处理。
    //     ★★ 第十五轮修正：原来这里断言的是「抛入库接口响应异常」，那个断言
    //     **把 bug 锁死了** —— 用户看到的报错正是这句。业务接口（搜索/入库）都是
    //     JSON 契约，返回 HTML 只可能是被踢到登录页，必须报 AUTH_REQUIRED + 引导重登，
    //     而不是吐一句技术黑话。这个断言现在守的是**正确的行为**。
    {
      const { T } = buildSandbox(async () => mockResp({ status: 404, body: {} }));
      let err = null;
      try { T.parseAspxResp(200, '<!DOCTYPE html><html><head><title>采购入库单</title></head><body>x</body></html>', { get: () => null }); }
      catch (e) { err = e; }
      ok(!!err && err.isAuthError === true, '15e-1 ★★ 回 HTML → 判为登录态失效（不再吐「响应异常」黑话）', err && err.message);
      ok(!!err && /登录/.test(err.message), '15e-2 ★ 文案指向登录态', err && err.message);
    }

    // 15f：IsSuccess:false 必须把服务端的话带出来，且登录类文案要升级为鉴权错误
    {
      const { T } = buildSandbox(async () => mockResp({ status: 404, body: {} }));
      let err = null;
      try { T.parseAspxResp(200, JSON.stringify({ IsSuccess: false, ReturnValue: '查询条件格式错误' }), { get: () => null }); }
      catch (e) { err = e; }
      ok(!!err && /查询条件格式错误/.test(err.message), '15f-1 IsSuccess:false 透出服务端文案', err && err.message);
      ok(!!err && !err.isAuthError, '15f-2 ★ 业务失败不误判为鉴权失败');

      let err2 = null;
      try { T.parseAspxResp(200, JSON.stringify({ IsSuccess: false, ReturnValue: 'token失效' }), { get: () => null }); }
      catch (e) { err2 = e; }
      ok(!!err2 && err2.isAuthError === true, '15f-3 ★ 服务端说 token 失效 → 标鉴权错误（前端可引导重登）');
    }

    // 15g：★ 端到端 —— /api/purchase/list 走通全链路并映射字段
    //   ⚠ 判定顺序必须是「先验入库域名，再验 bootstrap」：入库接口本身就打在
    //     www.erp321.com 上，而 isBootstrap 也匹配这个域名 —— 顺序反了的话
    //     入库请求会被当成 bootstrap 吃掉，测试只会看到"空列表"这种误导性结果。
    {
      const LIST_BODY = '0|' + JSON.stringify({
        IsSuccess: true, ExceptionMessage: '', TotalCount: 0,
        ReturnValue: JSON.stringify({
          dp: { PageSize: 100, DataCount: 1 },
          datas: [{ io_id: 'IO-777', receiver_name_en: '某某供应商', created: '2026-09-14 10:20:31', io_date: '2026-09-14', status: '已入库' }],
        }),
      });
      let sentCookie = '';
      let sentBody = '';
      const fake = async (url, opts) => {
        const u = String(url);
        if (u.includes('VerificationV2')) return mockResp({ status: 200, body: realVerifyBody({ u_sso_token: 'TOK-15' }), setCookies: [] });
        // ★ 入库走的是 www.erp321.com/app/scm/purchasein/... —— 必须先于 bootstrap 判定
        if (u.indexOf('/app/scm/purchasein') >= 0) {
          sentCookie = ((opts || {}).headers || {}).cookie || '';
          sentBody = String((opts || {}).body || '');
          return mockResp({ status: 200, body: LIST_BODY, setCookies: [] });
        }
        if (isBootstrap(u)) return mockResp({ status: 200, body: '<html>b</html>', setCookies: [] });
        return mockResp({ status: 404, body: {} });
      };
      const { J, ls } = buildSandbox(fake);
      ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-15G', jar: '', jd: 'J', ua: 'UA' }));
      await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
      const r = await call(J, 'GET', '/api/purchase/list?days=7', {});
      ok(r.obj.ok === true, '15g-1 ★★ 入库列表端到端走通', JSON.stringify(r.obj).slice(0, 100));
      ok((r.obj.list || []).length === 1, '15g-2 ★ 拿到 1 条', (r.obj.list || []).length + ' 条');
      const row = (r.obj.list || [])[0] || {};
      ok(row.ioId === 'IO-777', '15g-3 ★ 字段映射 ioId', row.ioId);
      ok(row.supplier === '某某供应商', '15g-4 ★ 字段映射 supplier（receiver_name_en）', row.supplier);
      ok(row.ioDate === '2026-09-14', '15g-5 ★ 字段映射 ioDate', row.ioDate);
      ok(row.status === '已入库', '15g-6 ★ 字段映射 status', row.status);
      ok(/LoadDataToJSON/.test(sentBody), '15g-7 ★★ 真发出去的报文含 LoadDataToJSON');
      ok(/io_date/.test(sentBody), '15g-8 ★★ 真发出去的报文含 io_date 过滤（北京时间日界）');
      ok(sentCookie.indexOf('u_sso_token=TOK-15') >= 0, '15g-9 ★ 入库请求带上了令牌（否则必「未登录」）', String(sentCookie).slice(0, 80));
    }

    // 15h：★ 端到端 —— /api/purchase/detail 字段映射 + 图片 URL 清洗
    {
      const DET_BODY = '0|' + JSON.stringify({
        IsSuccess: true,
        ReturnValue: JSON.stringify({
          datas: [{
            name: '测试商品A', properties_value: '红色;M', qty: 5, stock_enabled_qty: 128,
            pic: '`https://img.erp321.com/a.jpg`', pic_big: 'https://img.erp321.com/a_big.jpg',
          }],
        }),
      });
      const fake = async (url) => {
        const u = String(url);
        if (u.includes('VerificationV2')) return mockResp({ status: 200, body: realVerifyBody({ u_sso_token: 'TOK-15H' }), setCookies: [] });
        if (u.indexOf('/app/scm/purchasein') >= 0) return mockResp({ status: 200, body: DET_BODY, setCookies: [] });
        if (isBootstrap(u)) return mockResp({ status: 200, body: '<html>b</html>', setCookies: [] });
        return mockResp({ status: 404, body: {} });
      };
      const { J, ls } = buildSandbox(fake);
      ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-15H', jar: '', jd: 'J', ua: 'UA' }));
      await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
      const r = await call(J, 'GET', '/api/purchase/detail/' + encodeURIComponent('IO-777'), {});
      ok(r.obj.ok === true, '15h-1 ★★ 入库明细端到端走通', JSON.stringify(r.obj).slice(0, 100));
      const it = (r.obj.items || [])[0] || {};
      ok(it.skuName === '测试商品A', '15h-2 ★ 字段映射 skuName（name）', it.skuName);
      ok(it.props === '红色;M', '15h-3 ★ 字段映射 props', it.props);
      ok(it.inQty === 5, '15h-4 ★ 字段映射 inQty（qty）', it.inQty);
      ok(it.existingQty === 128, '15h-5 ★ 字段映射 existingQty（stock_enabled_qty）', it.existingQty);
      ok(it.pic === 'https://img.erp321.com/a.jpg', '15h-6 ★★ 图片 URL 清洗掉反引号（老实现会把反引号拼进 img src → 图片裂）', it.pic);
      ok(it.picBig === 'https://img.erp321.com/a_big.jpg', '15h-7 ★ picBig 映射', it.picBig);
    }

    // 15i：★ 入库失败必须是「失败」，绝不能被当成"空的成功列表"
    //     （第九轮同类事故：全路搜索失败却返回空数组，用户以为"没库存"）
    {
      const fake = async (url) => {
        const u = String(url);
        if (u.includes('VerificationV2')) return mockResp({ status: 200, body: realVerifyBody({ u_sso_token: 'TOK-15I' }), setCookies: [] });
        if (u.indexOf('/app/scm/purchasein') >= 0) return mockResp({ status: 200, body: '<html>login page</html>', setCookies: [] });
        if (isBootstrap(u)) return mockResp({ status: 200, body: '<html>b</html>', setCookies: [] });
        return mockResp({ status: 404, body: {} });
      };
      const { J, ls } = buildSandbox(fake);
      ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-15I', jar: '', jd: 'J', ua: 'UA' }));
      await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
      const r = await call(J, 'GET', '/api/purchase/list?days=7', {});
      ok(r.obj.ok === false, '15i-1 ★★ 回 HTML 时 ok=false（不是"空的成功"）', JSON.stringify(r.obj).slice(0, 90));
      ok(r.obj.code === 'AUTH_REQUIRED', '15i-2 ★★ 判为 AUTH_REQUIRED（引导重登，而不是技术黑话）', r.obj.code);
      ok(!('list' in r.obj), '15i-3 ★ 失败时不返回 list 字段（防止前端渲染空列表）');
    }

    // 15j：★ 服务端把你弹去登录页（302 + Location）必须判成鉴权失效，而不是"响应不是 JSON"
    //     这是第十五轮补的盲区：httpReqOnce 原先只收 location/content-type 两个头，
    //     而 mock 的 Headers 没有 forEach —— aspx 自定义头根本流不到 looksLikeLoginRedirect，
    //     于是这类失效在单测里永远看不见（假绿）。现在两头都补齐了。
    {
      const fake = async (url) => {
        const u = String(url);
        if (u.includes('VerificationV2')) return mockResp({ status: 200, body: realVerifyBody({ u_sso_token: 'TOK-15J' }), setCookies: [] });
        if (u.indexOf('/app/scm/purchasein') >= 0) {
          return mockResp({
            status: 302, body: '', setCookies: [],
            headers: { 'Location': 'https://www.erp321.com/login.aspx?returnUrl=%2fapp', 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        if (isBootstrap(u)) return mockResp({ status: 200, body: '<html>b</html>', setCookies: [] });
        return mockResp({ status: 404, body: {} });
      };
      const { J, ls } = buildSandbox(fake);
      ls.setItem('jstk.m:' + PHONE, JSON.stringify({ sentAt: Date.now(), cid: 'CID-15J', jar: '', jd: 'J', ua: 'UA' }));
      await call(J, 'POST', '/api/auth/sms/verify', { phone: PHONE, code: '111111' });
      const r = await call(J, 'GET', '/api/purchase/list?days=7', {});
      ok(r.obj.ok === false, '15j-1 被弹去登录页 → ok=false', JSON.stringify(r.obj).slice(0, 90));
      ok(r.obj.code === 'AUTH_REQUIRED', '15j-2 ★★ 判为 AUTH_REQUIRED（不是笼统的"响应异常"）', r.obj.code);
      ok(/登录/.test(String(r.obj.error || '')), '15j-3 ★ 文案指向登录态', r.obj.error);
    }
  }

  // ===== 16：冷启动自动恢复入库会话 =====
  // 场景：商品登录态仍有效，但旧 ASP.NET_SessionId 已过期。
  // 期望：首次入库查询自动清旧 SessionId、访问 www 重新签发、持久化新值并完成查询。
  {
    log.push('\n===== 场景 16：入库冷启动自动恢复 =====');
    const LIST_BODY = '0|' + JSON.stringify({
      IsSuccess: true,
      ReturnValue: JSON.stringify({
        datas: [{ io_id: 'IO-COLD', receiver_name_en: '冷启动供应商', created: '2026-09-27 10:00:00', io_date: '2026-09-27', status: '已入库' }],
      }),
    });
    const calls = [];
    const fake = async (url, opts) => {
      const u = String(url);
      const method = String((opts && opts.method) || 'GET').toUpperCase();
      const cookie = String(((opts || {}).headers || {}).cookie || '');
      if (u === 'https://www.erp321.com/') {
        calls.push({ type: 'home', cookie });
        return mockResp({ status: 200, body: '<html>erp home</html>', setCookies: ['ASP.NET_SessionId=NEW-COLD'] });
      }
      if (u.indexOf('/app/scm/purchasein/purchasein.aspx') >= 0) {
        const valid = cookie.indexOf('ASP.NET_SessionId=NEW-COLD') >= 0;
        const body = method === 'POST' && String((opts || {}).body || '').indexOf('LoadDataToJSON') >= 0
          ? (valid ? LIST_BODY : '')
          : (valid
              ? '<!DOCTYPE html><html><head><title>采购入库单</title></head><body>' + new Array(20).join('有效入库页面') + '</body></html>'
              : '<!DOCTYPE html><html><head><title></title></head><body><div>异常描述</div><span>用户未登录</span></body></html>');
        calls.push({ type: method === 'POST' ? 'list' : 'page', cookie, valid });
        return mockResp({ status: 200, body: body, setCookies: [] });
      }
      return mockResp({ status: 404, body: {} });
    };
    const { J, ls, sb } = buildSandbox(fake);
    const oldCookie = 'u_cid=C16; u_co_id=10541341; u_sso_token=TOK-16; ASP.NET_SessionId=OLD-DEAD';
    sb.LocalStore.set('s:' + J.device, JSON.stringify({
      type: 'sms', account: '冷启动测试', phone: PHONE,
      uid: '10541341', coid: '10541341', cookie: oldCookie, ssoToken: 'TOK-16',
      loginAt: Date.now(), expiresAt: Date.now() + 86400000,
    }));
    sb.LocalStore.set('cfg', JSON.stringify({
      uid: '10541341', coid: '10541341', owner_co_id: '10541341', authorize_co_id: '10541341',
      pageSize: 200, shops: [],
    }));

    const r1 = await call(J, 'GET', '/api/purchase/list?days=7', {});
    ok(r1.obj.ok === true, '16-1 旧 SessionId 失效后首次查询自动恢复成功', JSON.stringify(r1.obj).slice(0, 100));
    const listCalls1 = calls.filter((x) => x.type === 'list');
    ok(listCalls1.length === 1 && listCalls1[0].cookie.indexOf('ASP.NET_SessionId=NEW-COLD') >= 0,
      '16-2 重试时已改发服务端新签发的 SessionId');
    const sessionAfter = JSON.parse(ls.getItem('jstk.s:' + J.device) || '{}');
    ok(String(sessionAfter.cookie || '').indexOf('ASP.NET_SessionId=NEW-COLD') >= 0,
      '16-3 新 SessionId 已持久化到本地会话');
    ok(String(sessionAfter.cookie || '').indexOf('OLD-DEAD') < 0,
      '16-4 旧 SessionId 已被清除，不会污染下一次查询');

    const callsBeforeSecond = calls.length;
    const r2 = await call(J, 'GET', '/api/purchase/list?days=7', {});
    const listCalls2 = calls.slice(callsBeforeSecond).filter((x) => x.type === 'list');
    ok(r2.obj.ok === true && listCalls2.length === 1 && listCalls2[0].cookie.indexOf('NEW-COLD') >= 0,
      '16-5 下一次查询直接复用恢复后的会话，不再携带旧 SessionId');
  }

  log.push('\n===== 结果 =====');
  log.push('通过 ' + (log.filter((l) => l.startsWith('✅')).length) + ' 项，失败 ' + fails + ' 项');
  log.push(fails === 0 ? '===== 全部通过 =====' : '===== 有 ' + fails + ' 项未通过 =====');

  const out = log.join('\n');
  console.log(out);
  fs.writeFileSync(path.join(ROOT, '参考', '_unit_sms.txt'), out, 'utf8');
  process.exit(fails === 0 ? 0 : 1);
})();
