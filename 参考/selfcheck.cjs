// 语法校验 + 静态自检脚本（Node 运行，不依赖任何第三方包）
// 用法: node 参考/selfcheck.cjs
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const files = [
  'www/vendor/local-store.js',
  'www/vendor/api-core.js',
  'www/app.js',
];

let fail = 0;
const log = [];

for (const rel of files) {
  const fp = path.join(ROOT, rel);
  const src = fs.readFileSync(fp, 'utf8');
  try {
    new vm.Script(src, { filename: rel });
    log.push('✅ 语法通过  ' + rel + '  (' + src.length + ' B)');
  } catch (e) {
    fail++;
    log.push('❌ 语法失败  ' + rel + '  →  ' + e.message);
  }
}

// ---- 静态检查：api-core 是否还残留线上平台专有引用 ----
const core = fs.readFileSync(path.join(ROOT, 'www/vendor/api-core.js'), 'utf8');
// 去掉注释行后再查（注释里提到这些名字是正常的"迁移说明"）
const coreCode = core.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
const banned = [
  ['@netlify/blobs', '仍引用 Netlify Blobs'],
  ['exports.handler', '仍保留 Netlify 函数入口'],
  ['FALLBACK_COOKIE', '仍保留写死的种子 Cookie'],
  ['publishSharedSession', '仍保留共享登录态广播'],
  ['getSharedSession', '仍保留共享登录态读取'],
  ['process.env', '引用了 Node 环境变量'],
  ['require(', '引用了 Node require（浏览器里不存在）'],
];
log.push('');
log.push('---- api-core.js 残留检查（已排除注释） ----');
for (const [needle, desc] of banned) {
  if (coreCode.indexOf(needle) >= 0) { fail++; log.push('❌ 发现 ' + needle + ' → ' + desc); }
  else log.push('✅ 已清除 ' + needle);
}

// ---- 静态检查：需要保留的关键逻辑 ----
const must = [
  ['LOGIN_UA', '登录 UA 一致性'],
  ['vdEncrypt', 'v_d_144 生成算法'],
  ['genVd', 'v_d_144 生成算法'],
  ['PADTS', 'x'],
];
log.push('');
log.push('---- api-core.js 关键逻辑保留检查 ----');
const keep = ['LOGIN_UA', 'vdEncrypt', 'genVd', 'REAL_JD', 'parseCookieIds', 'verifyErpCookie', 'mapLimit', 'settleByDeadline'];
for (const k of keep) {
  if (core.indexOf(k) >= 0) log.push('✅ 保留 ' + k);
  else { fail++; log.push('❌ 丢失 ' + k); }
}
// suffix 绝不能出现在验证请求体里
if (/suffix\s*:/.test(core)) { fail++; log.push('❌ 验证请求体出现 suffix —— 会导致登录必定失败！'); }
else log.push('✅ 验证请求未携带 suffix');

// ---- 静态检查：前端 api() 是否已切换为本地 dispatch ----
const app = fs.readFileSync(path.join(ROOT, 'www/app.js'), 'utf8');
log.push('');
log.push('---- app.js 换气口检查 ----');
if (app.indexOf('window.JstApi.dispatch') >= 0) log.push('✅ api() 已切到本地 dispatch');
else { fail++; log.push('❌ api() 仍在走网络 fetch'); }
// 排除注释后再查是否还有真实网络调用
const appCode = app.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
if (!/\bfetch\s*\(/.test(appCode)) log.push('✅ 已无 fetch( ) 网络调用残留');
else { fail++; log.push('❌ 仍有 fetch( ) 网络调用残留'); }
if (!appCode.includes('x-device-token')) log.push('✅ 已移除 x-device-token 请求头');
else { fail++; log.push('❌ 仍有 x-device-token 残留'); }

// ---- index.html 脚本顺序 ----
const html = fs.readFileSync(path.join(ROOT, 'www/index.html'), 'utf8');
log.push('');
log.push('---- index.html 脚本加载顺序 ----');
const iStore = html.indexOf('vendor/local-store.js');
const iCore = html.indexOf('vendor/api-core.js');
const iApp = html.indexOf('app.js');
if (iStore > 0 && iCore > iStore && iApp > iCore) log.push('✅ local-store → api-core → app 顺序正确');
else { fail++; log.push('❌ 脚本顺序错误: store=' + iStore + ' core=' + iCore + ' app=' + iApp); }

// ---- ID 交叉校验：app.js 里用到的 $('xxx') 必须都能在 index.html 里找到 ----
// （历史上踩过"socket 还在、插座已拆"的坑：HTML 删了元素但 JS 仍去取值 → 运行时报错）
log.push('');
log.push('---- DOM ID 交叉校验 ----');
const htmlIds = new Set();
(html.match(/\sid="([^"]+)"/g) || []).forEach((m) => htmlIds.add(m.replace(/\sid="|"/g, '')));
// 动态生成的 ID（出现在 app.js 的 innerHTML 模板里）也要认
const dynamicIds = new Set();
(appCode.match(/id="([^"]+)"/g) || []).forEach((m) => dynamicIds.add(m.replace(/id="|"/g, '')));
// 白名单：只在特定渲染分支里存在、由代码显式创建的元素
const allowMissing = new Set();

const usedIds = new Set();
(appCode.match(/\$\('([^']+)'\)/g) || []).forEach((m) => usedIds.add(m.replace(/\$\('|'\)/g, '')));

const missing = [];
usedIds.forEach((id) => {
  if (htmlIds.has(id)) return;
  if (dynamicIds.has(id)) return;
  if (allowMissing.has(id)) return;
  missing.push(id);
});
if (missing.length === 0) log.push('✅ app.js 引用的 ' + usedIds.size + ' 个 DOM ID 在 HTML 中全部存在');
else {
  fail += missing.length;
  log.push('❌ 以下 ID 在 HTML 中找不到（JS 会运行时报错）: ' + missing.join(', '));
}

log.push('');
log.push(fail === 0 ? '===== 全部通过 =====' : '===== 有 ' + fail + ' 项未通过 =====');

const out = log.join('\n');
console.log(out);
fs.writeFileSync(path.join(ROOT, '参考', '_selfcheck.txt'), out, 'utf8');
process.exit(fail === 0 ? 0 : 1);
