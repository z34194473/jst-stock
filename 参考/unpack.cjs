const fs = require('fs');
const path = require('path');

const APK = 'E:\\WorkBuddySpaces\\聚水潭库存App\\聚水潭库存-v1.0-debug.apk';
const OUT = path.join(__dirname, '_unpack');

function readZip(file) {
  const buf = fs.readFileSync(file);
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('no EOCD');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const cmtLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    entries.push({ name, method, compSize, localOff });
    off += 46 + nameLen + extraLen + cmtLen;
  }
  return { buf, entries };
}
function extract(all, entry) {
  const { buf } = all;
  const lo = entry.localOff;
  const nameLen = buf.readUInt16LE(lo + 26);
  const extraLen = buf.readUInt16LE(lo + 28);
  const start = lo + 30 + nameLen + extraLen;
  const raw = buf.slice(start, start + entry.compSize);
  if (entry.method === 0) return raw;
  return require('zlib').inflateRawSync(raw);
}

const all = readZip(APK);
const targets = [
  'assets/public/vendor/api-core.js',
  'assets/public/app.js',
  'assets/public/app.css',
  'assets/public/index.html',
  'assets/capacitor.config.json',
];
if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });
const log = [];
for (const t of targets) {
  const e = all.entries.find((x) => x.name === t);
  if (!e) { log.push('MISSING ' + t); continue; }
  const data = extract(all, e);
  fs.writeFileSync(path.join(OUT, t.replace(/\//g, '_')), data);
  log.push('FOUND ' + t + '  ' + data.length + ' B');
}

const core = fs.readFileSync(path.join(OUT, 'assets_public_vendor_api-core.js'), 'utf8');
const app = fs.readFileSync(path.join(OUT, 'assets_public_app.js'), 'utf8');
const css = fs.readFileSync(path.join(OUT, 'assets_public_app.css'), 'utf8');
const appHtml = fs.existsSync(path.join(OUT, 'assets_public_index.html'))
  ? fs.readFileSync(path.join(OUT, 'assets_public_index.html'), 'utf8') : '';

function chk(label, cond, extra) {
  log.push((cond ? 'OK   ' : 'FAIL ') + label + (extra !== undefined ? '  -> ' + extra : ''));
}
// 统计重复函数
// ⚠ 第九轮把原来的 httpReq 拆成了「httpReq 重试壳 + httpReqOnce 单次实现」，
//   所以 `^async function httpReq` 会同时匹配到两个 —— 那不是重复定义，是有意拆分。
//   断言必须锚定左括号，否则前缀匹配会把 httpReqOnce 也算进来（这个坑踩过一次）。
const cnt = (s, re) => (s.match(re) || []).length;
log.push('');
log.push('---- 第五轮修复核验 ----');
chk('只有 1 个 httpReq（精确匹配，排除 httpReqOnce）', cnt(core, /^async function httpReq\(/gm) === 1, cnt(core, /^async function httpReq\(/gm));
chk('只有 1 个 ssoLoad', cnt(core, /^async function ssoLoad/gm) === 1, cnt(core, /^async function ssoLoad/gm));
chk('只有 1 个 ssoSave', cnt(core, /^async function ssoSave/gm) === 1, cnt(core, /^async function ssoSave/gm));
chk('只有 1 个 ssoClear 定义', cnt(core, /^async function ssoClear/gm) === 1, cnt(core, /^async function ssoClear/gm));
chk('只有 1 个 fetchDeviceFingerprint', cnt(core, /^async function fetchDeviceFingerprint/gm) === 1);
chk('★ 登录成功后有 ssoClear', /await ssoClear\(\);/.test(core));
chk('★ ssoToken 非粘滞写法', core.indexOf("ssoToken: ssoTok || ''") >= 0);
chk('★ netFetch 传输层', core.indexOf('function netFetch()') >= 0);
chk('★ 补打重试（sku）', core.indexOf('tokBefore') >= 0);
chk('★ 死代码 p.ok 已删', core.indexOf('if (!p.ok) return { ok: false, error: p.error') < 0);
chk('保留 coid 顶替 uid', core.indexOf('ids.uid || ids.coid') >= 0);
chk('保留 SMS_ONLY', core.indexOf('SMS_ONLY') >= 0);
chk('保留根级 cookie 优先', core.indexOf('根级 cookie 最优先') >= 0);
chk('app.js 无 auth-tabs', app.indexOf('auth-tabs') < 0);
chk('app.js 短信表单在', app.indexOf('btn-sms-login') >= 0);
chk('app.css 无 .auth-tab 规则', css.indexOf('.auth-tab {') < 0 && css.indexOf('.auth-tabs {') < 0);

log.push('');
log.push('---- 第六轮修复核验（搜索失败必须说出来）----');
// ① settleByDeadline 必须把 isAuthError 标志带出来，不能只压成字符串
chk('★ settleByDeadline 带出 isAuth 标志', core.indexOf('isAuth: !!(e && e.isAuthError)') >= 0);
// ② 搜索路径必须写诊断（这是以前完全没有的观测点）
chk('★ 搜索失败写 step=search 诊断', core.indexOf("step: 'search'") >= 0);
chk('★ 部分失败写 search-partial', core.indexOf("step: 'search-partial'") >= 0);
// ③ 全路失败必须返回 AUTH_REQUIRED，不能装作"没搜到"
//    ⚠ 第七轮把这里改成了三分支（鉴权 / 网络 / 其它），原先的裸字符串断言已过时 ——
//      断言要跟着契约走，但也不能松到"包含 AUTH_REQUIRED 就行"，
//      否则网络失败被误报成鉴权失败时它照样通过，等于白测。
chk('★ 全路失败三分支（鉴权/网络/其它）', core.indexOf("code: allAuth ? 'AUTH_REQUIRED' :") >= 0 && core.indexOf("allNet ? 'NETWORK_ERROR' : null") >= 0);
chk('★ 鉴权失败才回 AUTH_REQUIRED', core.indexOf("code: allAuth ? 'AUTH_REQUIRED' : (allNet ? 'NETWORK_ERROR' : null)") >= 0);
chk('★ 记录 authErrs 计数', core.indexOf('authErrs: authErrs') >= 0);
// ④ 登录页 HTML 必须被识别为失效（以前漏掉，降级成"响应不是 JSON"）
chk('★ 登录页 HTML 判为失效', core.indexOf('doctype|html|head') >= 0 && core.indexOf('login|passport|sso|登录') >= 0);
// ⑤ 前端不能再把用户引导到"去绑定 erp321"（对已登录用户是死胡同）。
//    ⚠ 断言必须只看**用户可见字符串**：注释里会解释性地提到"去绑定"三个字，
//      早期版本的裸 indexOf 会被注释误伤（这个坑踩过一次）。
const appNoComments = app.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
chk('★ 前端不再引导去绑定（仅看代码，不含注释）', appNoComments.indexOf('去绑定') < 0);
chk('★ 前端引导去设置重新登录', appNoComments.indexOf('去设置重新登录') >= 0);

log.push('');
log.push('---- 第七轮修复核验（Failed to fetch = 传输层，不是鉴权）----');
// ① 传输层失败必须在 httpReq 里就被打上标志 —— 这是整条链路的源头。
//    浏览器抛的 `Failed to fetch` 在此之前只是一个普通 Error，一路传上去谁也认不出来。
chk('★ httpReq 标记 isNetError', core.indexOf('err.isNetError = true') >= 0);
chk('★ httpReq 区分超时', core.indexOf('err.isTimeout = aborted') >= 0);
chk('★ httpReq 保留原始报错', core.indexOf('err.rawError = raw') >= 0);
// ② ★★ 本轮真正的根因：jstPost/jstGet 重新包装时把标志位丢了。
//    出过的事故：外层文案变成「请求失败: 网络请求失败：Failed to fetch」（双层包装），
//    就是因为这里 `throw new Error('请求失败: ' + e.message)` 一句话吃掉了所有标志。
chk('★ jstPost 透传 isNetError', cnt(core, /if \(e && e\.isNetError\) err\.isNetError = true;/g) >= 2);
chk('★ jstPost 透传 isAuthError', cnt(core, /if \(e && e\.isAuthError\) err\.isAuthError = true;/g) >= 2);
chk('★ jstPost 透传 isTimeout', cnt(core, /if \(e && e\.isTimeout\) err\.isTimeout = true;/g) >= 2);
// ③ 标志位要一路穿过 settleByDeadline
chk('★ settleByDeadline 带出 isNet 标志', core.indexOf('isNet: !!(e && e.isNetError)') >= 0);
// ④ 搜索汇总要能把"网络失败"和"鉴权失败"分开报
chk('★ 搜索统计 netErrs', core.indexOf('netErrs: netErrs') >= 0);
chk('★ 搜索判定 allNet', core.indexOf('allNet: allNet') >= 0);
chk('★ 网络失败回 NETWORK_ERROR', core.indexOf("'NETWORK_ERROR'") >= 0);
chk('★ 网络失败文案不误导重登', core.indexOf('网络请求失败：') >= 0);
// ⑤ ★★ 最有价值的观测点：把**实际发出去的 URL**记进诊断。
//    coid 拼错/为空这类问题以前只能靠猜，现在一眼可见。
chk('★ 诊断记录实际请求 URL', core.indexOf('url: String(J.skuPageList(cfg) ||') >= 0);
chk('★ 诊断记录当前 coid', core.indexOf('curCoid: String((cfg && cfg.coid) ||') >= 0);
// ⑥ ★★ 根因修复：cfg.coid 缺失时从会话回填并落盘。
//    以前是 `if (!cfg.coid) return {err}` —— 死胡同，用户只看到"查询失败"，
//    而 URL 里带着空的 owner_co_id 发出去，erp321 直接把连接拖死。
chk('★ coid 缺失时从会话回填', core.indexOf('cfg.coid = sessCoid') >= 0);
chk('★ 回填后持久化 setConfig', core.indexOf('await setConfig({ coid: sessCoid })') >= 0);
chk('★ owner/authorize 保证非空', core.indexOf('if (!cfg.owner_co_id) cfg.owner_co_id = cfg.coid') >= 0);
// ⑦ 路由：502 = 网络层，401 = 鉴权层。两者绝不能混。
chk('★ /api/search 网络失败回 502', core.indexOf("r.code === 'NETWORK_ERROR' ? 502") >= 0);
chk('★ /api/search 鉴权失败回 401', core.indexOf("r.code === 'AUTH_REQUIRED' ? 401") >= 0);
// ⑧ 前端要给出网络专属引导，而不是继续把用户往"重新登录"上带
chk('★ 前端区分 NETWORK_ERROR 分支', appNoComments.indexOf("r.code === 'NETWORK_ERROR'") >= 0);
chk('★ 前端明说重登没用', appNoComments.indexOf('重新登录没用') >= 0);
chk('★ 前端提供重试入口', appNoComments.indexOf('重试一次') >= 0);

log.push('');
log.push('---- 第八轮修复核验（请求流水日志）----');
// ① 日志基础设施必须在包里
chk('★ 有 reqLogPush', core.indexOf('async function reqLogPush') >= 0);
chk('★ 有 reqLogList', core.indexOf('async function reqLogList') >= 0);
chk('★ 日志上限常量', core.indexOf('const REQ_MAX') >= 0);
// ② httpReq 是唯一出口，成功与失败都要记录
chk('★ transport 失败写日志', core.indexOf("kind: 'transport'") >= 0);
chk('★ 成功请求写 done 日志', core.indexOf("kind: 'done'") >= 0);
chk('★ URL 脱敏折叠长参数', core.indexOf('[len') >= 0);
// ③ 搜索链路四个盲区都要补上
chk('★ 搜索开始就记录', core.indexOf("kind: 'search-start'") >= 0);
chk('★ requireSession 失败记录', core.indexOf("kind: 'search-abort'") >= 0);
chk('★ 参数记录（含 coid/URL）', core.indexOf("kind: 'search-params'") >= 0);
chk('★ 超时记录（原盲区）', core.indexOf("kind: 'search-timeout'") >= 0);
chk('★ 搜索失败结论记录', core.indexOf("kind: 'search-fail'") >= 0);
chk('★ 搜索成功收尾记录', core.indexOf("kind: 'search-done'") >= 0);
// ④ dispatch 兜底异常也要留痕
chk('★ dispatch 捕获异常并记录', core.indexOf("kind: 'search-throw'") >= 0);
chk('★ 门禁拦截也留痕', core.indexOf("kind: 'search-gate'") >= 0);
// ⑤ 路由与前端入口
chk('★ /api/diag/reqlog 路由', core.indexOf("'/api/diag/reqlog'") >= 0);
chk('★ /api/diag/reqlog/clear 路由', core.indexOf("'/api/diag/reqlog/clear'") >= 0);
chk('★ 内核暴露 diagNote', core.indexOf('diagNote: function') >= 0);
chk('★ 前端 catch 上报异常', appNoComments.indexOf('diagNote') >= 0);
// ⑥ 前端 UI：按钮 + 上报文本必须带上请求流水
chk('★ 前端有「看请求日志」按钮', appNoComments.indexOf('btn-diag-reqlog') >= 0);
chk('★ 上报文本包含请求流水', appNoComments.indexOf('请求流水') >= 0);
chk('★ 上报文本也拉取 reqlog', appNoComments.indexOf("get('/api/diag/reqlog')") >= 0);
// ⑦ 脱敏：日志记录本身不写 token 原文（只写键名）
chk('★ 日志只记 Set-Cookie 键名', core.indexOf('setCookieKeys') >= 0);

log.push('');
log.push('---- 第九轮修复核验（未登录 = cookie 缺 p_50/u_json）----');
// ① ★★ 本轮决定性修复：会话 cookie 池（不只是令牌）
chk('★★ 有 cookie 池 jarLoad', core.indexOf('async function jarLoad') >= 0);
chk('★★ 有 jarAbsorb 吸收', core.indexOf('async function jarAbsorb') >= 0);
chk('★★ 有 jarMergeInto 合并', core.indexOf('function jarMergeInto') >= 0);
chk('★★ 有 jarClear', core.indexOf('async function jarClear') >= 0);
// ② ★★ 吸收白名单必须含 p_50 / u_json（鉴权三件套）
chk('★★ 吸收白名单含 p_50 与 u_json', core.indexOf('p_50$|u_json$') >= 0);
// ③ 每次响应都要吸收（不能只挑令牌）
chk('★ httpReq 调用了 jarAbsorb', core.indexOf('await jarAbsorb(setCookies)') >= 0);
// ④ requireSession 必须把池子并进发出去的 cookie
chk('★ requireSession 合并 cookie 池', core.indexOf('jarMergeInto(cookieOut, jar)') >= 0);
// ⑤ 重登/登出必须清池（防死会话污染）
chk('★ 登录成功后清 cookie 池', core.indexOf('await jarClear();') >= 0);
// ⑥ 诊断要能看出三件套齐没齐
chk('★ 诊断报 authReady', core.indexOf('authReady:') >= 0);
chk('★ 诊断报 hasP50', core.indexOf('hasP50:') >= 0);
chk('★ 诊断报 hasUJson', core.indexOf('hasUJson:') >= 0);
chk('★ 诊断报 mergedKeys', core.indexOf('mergedKeys:') >= 0);
// ⑦ 搜索参数记录要带上 cookie 键名与缺项标记
chk('★ search-params 记 cookieKeys', core.indexOf('cookieKeys: outKeys.join') >= 0);
// ⑧ 传输层失败自动重试一次
chk('★ 有 httpReqOnce 拆分', core.indexOf('async function httpReqOnce') >= 0);
chk('★ 传输层重试循环', core.indexOf('if (!(e && e.isNetError) || i === attempts - 1) throw e') >= 0);
chk('★ 重试带退避', core.indexOf('setTimeout(r, 600)') >= 0);
chk('★ 只有 1 个 httpReqOnce', cnt(core, /^async function httpReqOnce/gm) === 1, cnt(core, /^async function httpReqOnce/gm));
// ⑨ 前端要展示三件套
chk('★ 前端展示鉴权项齐全', appNoComments.indexOf('鉴权项齐全') >= 0);
chk('★ 前端展示缺项告警', appNoComments.indexOf('缺p_50') >= 0);

log.push('');
log.push('---- 第十轮修复核验（循环依赖根治：被拒响应永远不会补发 cookie）----');
// ★ 背景：第九轮的池子靠"后续响应 Set-Cookie"吸收 p_50/u_json，但服务端对每个
//   业务请求都回「未登录」，被拒的响应永远不会 Set-Cookie 这些键 → 池子永远空。
//   真机诊断实证：`鉴权项齐全: 否  p_50:缺  u_json:缺  cookie池键: 空`。
// ① ★★ 根级 cookie 必须全键接收（原 COOKIE_KEY_RE 白名单把 p_50/u_json 丢在根级）
chk('★★ 根级 cookie 全键接收', core.indexOf('take(j.cookie, true)') >= 0);
chk('★★ 已废除硬编码 10 键白名单', core.indexOf("const keys = ['u_id', 'u_co_id'") < 0);
chk('★★ 会话 cookie 改为全键并集', core.indexOf('Object.keys(bodyCookie).forEach') >= 0);
// （收窄：`keys.forEach((k) =>` 在 computeShopIds 店铺映射里是合法代码。
//   断言改为：全文件唯一一次出现必须位于 computeShopIds 之后 —— 登录白名单循环不得复活）
const kfFirst = core.indexOf('keys.forEach((k) =>');
const kfLast = core.lastIndexOf('keys.forEach((k) =>');
const posShopIds = core.indexOf('function computeShopIds');
chk('★ 旧白名单循环已删（keys.forEach 仅存在于 computeShopIds）', kfFirst > 0 && kfFirst === kfLast && posShopIds > 0 && kfFirst > posShopIds, 'kf@' + kfFirst + ' shopIds@' + posShopIds);
// ② ★★ 清池时序：必须在验证请求**之前**（原来 verify 后清，把登录自己吸收的抹掉）
const posVerifyReq = core.indexOf("loginHttpPost(LOGIN_API + 'VerificationV2'");
chk('★★ 清池提前到验证请求之前', posVerifyReq > 0 && core.indexOf('await ssoClear();') < posVerifyReq && core.indexOf('await jarClear();') < posVerifyReq, 'verifyReq@' + posVerifyReq);
chk('★ 失败路径也清池（防污染重试）', core.indexOf('失败尝试在往返中吸收到的 cookie 属于') >= 0);
// ③ ★★ 登录后 bootstrap：第二个 cookie 来源（ERP 入口页 Set-Cookie）
// ③ ★★ bootstrap 换域名（第十轮打的是 `'https://www.erp321.com/'` 裸字面量，
//    第十一轮实测该域名在 WebView 里 CORS 全灭，已改为打可达域名的 GetShops。
//    所以这里的"存在性"断言锚定 GetShops，而不是那个已经废弃的入口页 URL。
chk('★★ 有 bootstrap 请求（GetShops 入口）', core.indexOf('CompanyInfo/GetShops') >= 0);
chk('★★ bootstrap 防挂起竞速', core.indexOf('Promise.race') >= 0 && core.indexOf('setTimeout(res, 8000)') >= 0);
chk('★ bootstrap 写诊断', core.indexOf("step: 'bootstrap'") >= 0);
// ④ 四路搜索错峰（WAF 突发缓解）
chk('★ 四路搜索错峰出发', core.indexOf('STAGGER_MS') >= 0 && core.indexOf('i * STAGGER_MS') >= 0);
// ⑤ 前端必须把"登录响应到底带了哪些键"亮出来（截断假象的根治）
chk('★ 前端渲染根级cookie键', appNoComments.indexOf('根级cookie键') >= 0);
chk('★ 前端渲染验证Set-Cookie键', appNoComments.indexOf('验证Set-Cookie键') >= 0);
chk('★ 前端渲染新吸收进cookie池', appNoComments.indexOf('新吸收进cookie池') >= 0);

log.push('');
log.push('---- 第十一轮修复核验（CORS 现实：bootstrap 换域名）----');
// ★ 背景：`www.erp321.com` 在 WebView 里不返回任何 CORS 头，
//   从 `https://localhost` 发起必然是 Failed to fetch —— 打它等于白打。
//   真机实证：`cookie池键: 空`（bootstrap 从未走通）。
chk('★ bootstrap 已放弃 www.erp321.com', core.indexOf("'https://www.erp321.com/'") < 0);
chk('★★ bootstrap 打可达的 apiweb GetShops', core.indexOf('apiweb.erp321.com/webapi/ItemApi/CompanyInfo/GetShops') >= 0);
chk('★★ bootstrap 有 api.erp321.com 兜底', core.indexOf('api.erp321.com/erp/webapi/ItemApi/CompanyInfo/GetShops') >= 0);
chk('★ bootstrap 有 bootTargets 循环', core.indexOf('bootTargets') >= 0);
chk('★ bootstrap 仍是单次尝试（httpReqOnce）', cnt(core, /httpReqOnce\('GET', bootTargets\[bi\]/g) >= 1);
chk('★ bootstrap 失败不阻断登录', core.indexOf('不影响登录') >= 0);

log.push('');
log.push('---- 第十二轮修复核验（真正根因：api.erp321.com 家族带 token 才算登录）----');
// ★ 背景（15+ 次实测锁定）：
//   `api.erp321.com` 家族（GetShops/userOpSetting/syncLock/stockEnable...）在
//   发出 cookie **缺 u_sso_token** 时回 `{"act":0,"code":-1,"msg":"未登录"}`，约 33~39ms；
//   而 `apiweb` 的 GetPageListV2 同条件回 `token失效`（act:1）—— 报错文案不同，
//   所以用户的 `未登录` 只可能来自前者。修法是让这三条路由也走 requireSession，
//   把令牌池并进发出去的 cookie。
chk('★★ /api/shops 走 requireSession', cnt(core, /requireSession\(device\)/g) >= 3, cnt(core, /requireSession\(device\)/g));
chk('★★ 三条路由不再裸调 resolveSession', cnt(core, /const sess = await resolveSession\(device\)/g) === 0, cnt(core, /const sess = await resolveSession\(device\)/g));
chk('★ api-core 内不再直连 resolveSession(device)', cnt(core, /resolveSession\(device\)/g) === 0, cnt(core, /resolveSession\(device\)/g));
// SKU 请求体回归上游形状（page.currentPage + pageAction）
chk('★ SKU 请求体含 page.currentPage', core.indexOf('currentPage: page || 1') >= 0);
chk('★ SKU 请求体含 pageAction', core.indexOf('pageAction: 1') >= 0);
chk('★ verifyErpCookie 同步用新形状', core.indexOf('page: { currentPage: 1, pageSize: 1, pageAction: 1 }') >= 0);
// 新诊断字段：下一份真机日志就能看出"发出去的 cookie 到底有什么"
chk('★★ done 日志记 reqCookieKeys', core.indexOf('reqCookieKeys:') >= 0);
chk('★★ done 日志记 reqCookieLen', core.indexOf('reqCookieLen:') >= 0);
chk('★★ done 日志记 hasTokHeader', core.indexOf('hasTokHeader:') >= 0);
chk('★ 前端渲染 reqCookieKeys 诊断', appNoComments.indexOf('reqCookieKeys') >= 0);

log.push('');
log.push('---- 第十三轮修复核验（真正根因：WebView 的 CORS 把请求掐死）----');
// ★ 背景（Node 直连 9/9 成功、App 里全失败，用 OPTIONS 预检实测锁定）：
//   `apiweb.erp321.com`（搜索）与 `www.erp321.com`（采购）的 CORS 白名单是**精确匹配**，
//   只认 `https://src.erp321.com` / `https://apiweb.erp321.com` 自己人。
//   App 页面跑在 `https://localhost`（Capacitor androidScheme）→ 预检不返回 ACAO →
//   浏览器层直接掐断 → `Failed to fetch`（请求根本没发出去）。
//   只有 `api.erp321.com` 恰好白名单了 `https://localhost`，所以它"能通"。
//   → 修法：打开 CapacitorHttp，让 fetch 走**原生网络栈**（不受同源策略约束）。
const cfgJson = fs.readFileSync(path.join(OUT, 'assets_capacitor.config.json'), 'utf8');
chk('★★ CapacitorHttp 已启用（走原生栈绕过 CORS）', /"CapacitorHttp"[\s\S]{0,80}"enabled"\s*:\s*true/.test(cfgJson));
chk('★★ 保留 androidScheme=https', cfgJson.indexOf('"androidScheme": "https"') >= 0 || cfgJson.indexOf('"androidScheme":"https"') >= 0);
chk('★ allowNavigation 保留 erp321', cfgJson.indexOf('*.erp321.com') >= 0);
// 原生栈不支持 redirect / AbortSignal —— 传了会让请求全挂，必须已移除
// ⚠ 断言必须**剔除注释**再查：解释性注释里会写 "不能再传 redirect: 'manual'"
//   这类字样，裸 indexOf 会被自己的注释误伤（这个坑踩过一次）。
const coreNoComments = core.replace(/^\s*\/\/[^\n]*$/gm, '');
chk('★★ 已移除 redirect: manual（原生栈不支持）', coreNoComments.indexOf("redirect:") < 0, coreNoComments.indexOf('redirect:'));
chk('★★ 已移除 redirect: "manual"', coreNoComments.indexOf('redirect: "manual"') < 0);
// 网络栈形态诊断：下一份日志能直接看出请求走没走出去
chk('★★ 有 fetchMode 诊断函数', core.indexOf('function fetchMode') >= 0);
chk('★★ 有 transport-mode 流水', core.indexOf("kind: 'transport-mode'") >= 0);
chk('★★ 诊断接口回 fetchMode', core.indexOf('fetchMode: fetchMode()') >= 0);
chk('★ 诊断接口回 origin', core.indexOf('origin: (typeof location') >= 0);
chk('★ 前端渲染网络栈', appNoComments.indexOf('网络栈') >= 0);

log.push('');
log.push('---- 第十四轮修复核验（入库接口：ASP.NET 回调契约）----');
// ★ 背景：真机报「入库接口响应异常（HTTP 200）」。
//   根因 = 老 purchaseForm 是凭空猜的：`__CALLBACKPARAM` 传空串、少
//   owner_co_id/authorize_co_id/__VIEWSTATE → 服务端拿不到有效参数，回的不是 JSON
//   （页面 HTML）→ JSON.parse 失败 → 抛这句。HTTP 200 说明网络层没问题，是报文形状不对。
//   修法 = 照抄上游（线上真跑通的实现）的 ASP.NET 标准回调格式。实测拿回 89 条真实入库单。
chk('★★ purchaseForm 带 __CALLBACKPARAM', core.indexOf("p.append('__CALLBACKPARAM'") >= 0);
chk('★★ __CALLBACKPARAM 走 LoadDataToJSON', core.indexOf("Method: 'LoadDataToJSON'") >= 0);
chk('★★ purchaseForm 带 owner_co_id', core.indexOf("p.append('owner_co_id'") >= 0);
chk('★★ purchaseForm 带 authorize_co_id', core.indexOf("p.append('authorize_co_id'") >= 0);
chk('★ purchaseForm 带 __VIEWSTATE', core.indexOf("p.append('__VIEWSTATE'") >= 0);
chk('★ purchaseForm 带 __VIEWSTATEGENERATOR', core.indexOf("p.append('__VIEWSTATEGENERATOR'") >= 0);
chk('★ purchaseForm 带 _jt_page_count_enabled', core.indexOf("p.append('_jt_page_count_enabled'") >= 0);
chk('★ purchaseForm 带 __CALLBACKID', core.indexOf("p.append('__CALLBACKID'") >= 0);
// filters 必须是 [{k,v,c}] 数组（塞进 Args[1]）—— 老实现传的是对象，服务端不认
chk('★★ filters 是 [{k,v,c}] 数组形状', core.indexOf("k: 'io_date'") >= 0 && core.indexOf("c: '>='") >= 0 && core.indexOf("c: '<='") >= 0);
chk('★ 老字段 _jt_search_json 已清除', core.indexOf('_jt_search_json') < 0);
chk('★ 老字段 io_date_begin 已清除', core.indexOf('io_date_begin') < 0);
// parseAspxResp 必须把两层结构里的 datas 抽出来（ReturnValue 是 JSON 字符串）
chk('★★ parseAspxResp 返回 { raw, datas }', core.indexOf('return { raw: j, datas:') >= 0);
chk('★★ parseAspxResp 剥 0| 数字前缀', core.indexOf('/^\\d+\\|/') >= 0 || core.indexOf('/^[0-9]+\\|/') >= 0);
chk('★★ parseAspxResp 解内层 JSON 字符串', core.indexOf('if (typeof inner === \'string\')') >= 0);
// 字段映射必须对齐前端期望的键名
chk('★★ 列表映射 ioId', core.indexOf('ioId: String(row.io_id') >= 0);
chk('★ 列表映射 supplier/ioDate/status', core.indexOf('receiver_name_en') >= 0 && core.indexOf('ioDate: row.io_date') >= 0);
chk('★★ 明细映射 skuName', core.indexOf('skuName: it.name') >= 0);
chk('★ 明细映射 inQty/existingQty', core.indexOf('inQty: it.qty') >= 0 && core.indexOf('existingQty: it.stock_enabled_qty') >= 0);
// 图片 URL 清洗（老实现会把反引号带进 img src → 图片裂）
chk('★★ 图片 URL 清洗函数', core.indexOf('function cleanUrl') >= 0 || core.indexOf('const cleanUrl = (v)') >= 0);
// 入库日界按北京时间（+8h），否则"上限"退化成今天 00:00，把当天入库单全过滤掉
chk('★★ 入库日界按北京时间 +8h', core.indexOf('const CN = 8 * 3600 * 1000') >= 0);
chk('★ 入库请求带 Referer（否则被拦）', core.indexOf('purchasein/purchasein.aspx') >= 0);

log.push('');
log.push('---- 第十五轮修复核验（业务接口回 HTML = 登录态失效，不再吐技术黑话）----');
// ★ 背景：第十四轮把入库报文改对了，但发现另一条更根本的问题 ——
//   `looksLikeLoginRedirect` 只在 HTML 正文里含 "login" 字样时才判失效，
//   而 erp321 回登录页有时是纯 `<html><head><meta>` 跳转壳，字面上不含 "login"，
//   于是掉进 JSON.parse 失败分支，对外吐「入库接口响应异常（HTTP 200）」——
//   用户看到的正是这句。业务接口（搜索/入库）都是 JSON 契约，返回 HTML 只可能是被踢出门。
chk('★★ 业务接口回 HTML 一律判登录态失效', core.indexOf('if (t.length < 20000 && /^\\s*<(!doctype|html|head)/i.test(t)) return true;') >= 0);
// httpReqOnce 必须把所有响应头透出来（原来只收 location/content-type 两个，
// 而 mock 的 Headers 连 forEach 都没有 → aspx 自定义头根本流不到登录判定，永远假绿）
chk('★★ 响应头全量透传（forEach）', core.indexOf('resp.headers.forEach') >= 0);
chk('★ 响应头键名统一小写', core.indexOf('String(k).toLowerCase()') >= 0);
// 内部函数暴露给单测（让报文级 bug 在单测里就能红灯，而不是等装机）
chk('★ 内核暴露 __test 供单测验证报文形状', core.indexOf('__test:') >= 0 && core.indexOf('purchaseForm: purchaseForm') >= 0);

log.push('');
log.push('---- 第十六轮核验（UI 升级：灯箱 v2 + 全套动效 + 明细缓存）----');
// ★ 背景：用户确认「完全可用」后要求 UI 打磨 —— 图片可放大（灯箱 v2）+ 配套动效 + 完整感。
chk('★★ 有灯箱 v2 模块（LB）', appNoComments.indexOf('var LB = (function') >= 0);
chk('★★ 灯箱支持双击缩放（zoomAt）', appNoComments.indexOf('function zoomAt') >= 0);
chk('★★ 灯箱支持双指捏合（pinch）', appNoComments.indexOf("G.mode = 'pinch'") >= 0);
chk('★★ 灯箱支持下滑关闭（跟手位移 + 速度判定 close）', appNoComments.indexOf("G.vy > 0.55") >= 0 && appNoComments.indexOf("'swipe'") >= 0);
chk('★★ 小图占位 → 大图无缝淡入', appNoComments.indexOf('pre.onload = function') >= 0);
chk('★★ 首次打开有操作提示（双指/双击/下滑）', appNoComments.indexOf('双指缩放 · 双击放大 · 下滑关闭') >= 0);
chk('★ 灯箱调用带小图占位参数（搜索+入库两处）', cnt(appNoComments, /lightbox\(im\.dataset\.big \|\| im\.src, im\.src\)/g) >= 2, cnt(appNoComments, /lightbox\(im\.dataset\.big \|\| im\.src, im\.src\)/g));
chk('★★ 全局图片 onload 淡入委托（捕获）', appNoComments.indexOf("document.addEventListener('load'") >= 0);
chk('★ 缩略图懒加载', appNoComments.indexOf('loading="lazy"') >= 0);
// 补缺失的 Tab 图标（此前 ico-sync/ico-purchase 没有 mask 定义 → 渲染成色块）
chk('★★ 补 #ico-sync 图标 mask', css.indexOf('#ico-sync::before') >= 0);
chk('★★ 补 #ico-purchase 图标 mask', css.indexOf('#ico-purchase::before') >= 0);
chk('★ 灯箱样式就位', css.indexOf('.lb-mask') >= 0 && css.indexOf('.lb-img') >= 0 && css.indexOf('.lb-close') >= 0);
chk('★ Tab 图标切换弹跳（tab-pop）', css.indexOf('@keyframes tab-pop') >= 0);
chk('★ 明细展开动画（detail-anim 只点谁谁动）', css.indexOf('.p-detail.detail-anim') >= 0 && css.indexOf('@keyframes item-in') >= 0);
chk('★ 按压缩放反馈', css.indexOf('.sku-row:active') >= 0 && css.indexOf('.btn-mini:active') >= 0);
chk('★★ 入库明细缓存（再展开不闪「加载明细…」）', appNoComments.indexOf('var detailCache = {}') >= 0 && appNoComments.indexOf('detailCache[ioId] = items') >= 0);
chk('★ 缓存命中直接渲染明细（无 loading 闪烁）', appNoComments.indexOf('else if (detailCache[row.ioId]) detailHtml = itemsHtml(detailCache[row.ioId])') >= 0);
chk('★ 切 Tab 回顶部', appNoComments.indexOf('main.scrollTop = 0') >= 0);
chk('★ 设置页版本页脚', appHtml.indexOf('app-foot') >= 0 && appHtml.indexOf('本机直连 erp321') >= 0);

fs.writeFileSync(path.join(__dirname, '_unpack.txt'), log.join('\r\n'), 'utf8');
console.log(log.join('\n'));
