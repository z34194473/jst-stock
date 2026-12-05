// 功能自测：在 Node 里用最小 DOM/浏览器垫片跑通「本地内核」全链路
// 覆盖：本地存储 → 登录态 → 配置 → 路由 gate → 查询提示 → 历史 → 清空
// 用法: node 参考/selftest.cjs
// 注意：不发起真实网络请求（erp321 调用会因无网络/无 cookie 失败，属预期）
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const log = [];
let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; log.push('✅ ' + name + (extra ? '  → ' + extra : '')); }
  else { fail++; log.push('❌ ' + name + (extra ? '  → ' + extra : '')); }
}

// ---------- 最小浏览器垫片 ----------
const storeData = {};
const localStorageShim = {
  get length() { return Object.keys(storeData).length; },
  key: (i) => Object.keys(storeData)[i],
  getItem: (k) => (Object.prototype.hasOwnProperty.call(storeData, k) ? storeData[k] : null),
  setItem: (k, v) => { storeData[k] = String(v); },
  removeItem: (k) => { delete storeData[k]; },
};

const sandbox = {
  console,
  setTimeout, clearTimeout, setInterval, clearInterval,
  Promise, Object, Array, JSON, Math, Date, String, Number, Boolean, Set, Map, Error, RegExp, parseInt, isNaN,
  encodeURIComponent, decodeURIComponent, URLSearchParams,
  localStorage: localStorageShim,
  crypto: require('crypto').webcrypto,
  AbortController,
  AbortSignal,
  // 网络：一律拒绝，用来验证"无网时降级提示正确"，不真连 erp321
  fetch: () => Promise.reject(new Error('__NO_NETWORK__')),
  navigator: { userAgent: 'node-test' },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
// LocalStore 需要 window
vm.createContext(sandbox);

function run(rel) {
  const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  vm.runInContext(src, sandbox, { filename: rel });
}

log.push('===== 加载模块 =====');
run('www/vendor/local-store.js');
run('www/vendor/api-core.js');
ok(!!sandbox.LocalStore, 'LocalStore 已挂载');
ok(!!sandbox.JstApi && typeof sandbox.JstApi.dispatch === 'function', 'JstApi.dispatch 已挂载');

const J = sandbox.JstApi;
const LS = sandbox.LocalStore;

// ---------- 工具 ----------
function call(method, p, body) {
  return J.dispatch(method, new URL('https://local.jst' + p), body || {}, J.device);
}

(async function main() {
  log.push('');
  log.push('===== 1. 本地存储原语 =====');
  await LS.set('t1', 'hello');
  ok(await LS.get('t1') === 'hello', 'kvPut/kvGet 往返');
  await LS.del('t1');
  ok(await LS.get('t1') === null, 'kvDel 生效');
  ok(Object.prototype.hasOwnProperty.call(storeData, 'jstk.t1') === false, '命名空间前缀 jstk. 生效');

  log.push('');
  log.push('===== 2. 健康检查 / 路由 =====');
  let r = await call('GET', '/api/health');
  ok(r.status === 200 && r.obj.ok && r.obj.name === 'jst-stock-app-local', '/api/health 正常', r.obj.name);

  r = await call('GET', '/api/nonexistent');
  ok(r.status === 404, '未知路由返回 404');

  log.push('');
  log.push('===== 3. 口令门禁已彻底移除 =====');
  r = await call('GET', '/api/app/status');
  ok(r.status === 200 && r.obj.required === false && r.obj.loggedIn === true,
    '/api/app/status 恒为"无需口令"，前端不会被拦', JSON.stringify(r.obj));

  log.push('');
  log.push('===== 4. 未登录时应被拦住 =====');
  r = await call('POST', '/api/search', { kw: '800532', mode: 'both' });
  ok(r.status === 401 && r.obj.code === 'AUTH_REQUIRED', '未登录查询 → 401 AUTH_REQUIRED');

  r = await call('GET', '/api/shops');
  ok(r.status === 401, '未登录拉店铺 → 401');

  r = await call('GET', '/api/config');
  ok(r.status === 401, '未登录读配置 → 401');

  r = await call('GET', '/api/global/status');
  ok(r.status === 200 && r.obj.enabled === false && r.obj.source === 'local-only',
    '/api/global/status 固定返回"本机模式无共享态"', r.obj.source);

  log.push('');
  log.push('===== 5. 会话自检 =====');
  r = await call('GET', '/api/diag/session');
  ok(r.status === 200 && r.obj.mode === 'local-app' && r.obj.personal === null && r.obj.willUse === 'none',
    '/api/diag/session 报告本机无会话', JSON.stringify({ mode: r.obj.mode, willUse: r.obj.willUse, store: r.obj.store }));

  log.push('');
  log.push('===== 6. 写入一个"假会话"，验证登录态链路 =====');
  // 直接往存储里塞一个结构完整（含 u_id/u_co_id/u_sso_token）的会话
  const fakeCookie = 'u_id=18213826; u_co_id=10541341; u_cid=134333923373784339; u_sso_token=FAKE_FOR_TEST; u_name=test';
  await LS.set('s:' + J.device, JSON.stringify({
    type: 'cookie', source: 'manual', account: '测试账号',
    uid: '18213826', coid: '10541341', cookie: fakeCookie,
    loginAt: Date.now(), expiresAt: Date.now() + 86400000,
  }));

  r = await call('GET', '/api/auth/status');
  ok(r.status === 200 && r.obj.loggedIn === true && r.obj.uid === '18213826' && r.obj.coid === '10541341',
    '登录态识别正确', JSON.stringify({ loggedIn: r.obj.loggedIn, uid: r.obj.uid, coid: r.obj.coid }));
  ok(r.obj.shared === false && r.obj.fallback === false, 'shared / fallback 恒为 false（无团队共享态）');

  r = await call('GET', '/api/config');
  ok(r.status === 200 && r.obj.ok, '已登录后读配置 → 200');
  ok(r.obj.config.pageSize === 200, 'pageSize 默认 200', String(r.obj.config.pageSize));

  r = await call('POST', '/api/config', { uid: '18213826', coid: '10541341', shops: [{ id: 20701050, name: '测试店' }] });
  ok(r.status === 200 && r.obj.config.shops.length === 1, '写配置（含店铺）成功');

  log.push('');
  log.push('===== 7. 残缺会话应被判为不可用 =====');
  await LS.set('s:' + J.device, JSON.stringify({ type: 'sms', account: 'x', cookie: 'u_sso_token=ONLY_TOKEN', uid: '', coid: '' }));
  r = await call('GET', '/api/auth/status');
  ok(r.obj.loggedIn === false, '只有 u_sso_token、缺 u_id/u_co_id → 判为不可用（个人会话残缺）');

  // 还原成完整会话
  await LS.set('s:' + J.device, JSON.stringify({
    type: 'cookie', source: 'manual', account: '测试账号',
    uid: '18213826', coid: '10541341', cookie: fakeCookie,
    loginAt: Date.now(), expiresAt: Date.now() + 86400000,
  }));

  log.push('');
  log.push('===== 8. 过期会话应被自动清除 / 登出 =====');
  await LS.set('s:expired-test', JSON.stringify({ cookie: fakeCookie, uid: '1', coid: '2', expiresAt: Date.now() - 1000 }));
  r = await call('POST', '/api/auth/logout', {});
  ok(r.status === 200 && r.obj.ok, '登出接口正常');
  r = await call('GET', '/api/auth/status');
  ok(r.obj.loggedIn === false, '登出后会话即失效');

  // 后续用例需要登录态，重新写入
  await LS.set('s:' + J.device, JSON.stringify({
    type: 'cookie', source: 'manual', account: '测试账号',
    uid: '18213826', coid: '10541341', cookie: fakeCookie,
    loginAt: Date.now(), expiresAt: Date.now() + 86400000,
  }));

  log.push('');
  log.push('===== 9. 记录读写（per 本机） =====');
  await LS.set('u:' + J.device, JSON.stringify({
    history: [{ item: '800532', skuCount: 2, shops: '20701050', success: true, time: '2026-09-15 10:00' }],
    shopMap: { '800532': ['20701050'] },
  }));
  r = await call('GET', '/api/history');
  ok(r.status === 200 && r.obj.list.length === 1 && r.obj.list[0].item === '800532', '读历史记录');
  r = await call('DELETE', '/api/history');
  ok(r.status === 200 && r.obj.ok, '清空历史记录');
  r = await call('GET', '/api/history');
  ok(r.obj.list.length === 0, '清空后历史为空');

  log.push('');
  log.push('===== 10. 无网络时必须优雅降级（不抛未捕获异常） =====');
  await call('POST', '/api/config', { uid: '18213826', coid: '10541341' });

  // ★★ 2026-09-15 行为变更（断言已同步）★★
  //   旧行为：无网/鉴权失败时 searchInventory 把 settleByDeadline 的 {__err} **静默丢弃**，
  //          于是返回 {ok:true, items:[]} —— "查不到" 和 "没权限" 在界面上完全分不清。
  //          这正是用户反复反馈「登录上去立马失效」却拿不到任何线索的根因。
  //   新行为：所有分路都失败 → 明确 ok:false。无网时无鉴权语义，故 code 为空、
  //          error 为「查询失败：…」，前端会把原因显示出来而不是显示空列表。
  r = await call('POST', '/api/search', { kw: '800532', mode: 'both' });
  ok(r.obj.ok === false, '查询在无网时明确报错，不再假装成功返回空结果', 'ok=' + r.obj.ok);
  // ★ 无网 = 传输层失败 → 502/NETWORK_ERROR，绝不能混成 401/AUTH_REQUIRED
  //   （后者会让前端引导用户"重新登录"，而重登对网络问题毫无用处）。
  ok(r.status === 502, '无网查询返回 502（区分于鉴权的 401）', 'HTTP ' + r.status);
  ok(typeof r.obj.error === 'string' && r.obj.error.length > 0, '无网查询带可读错误文案', String(r.obj.error).slice(0, 60));
  ok(r.obj.code === 'NETWORK_ERROR', '★ 无网明确标为 NETWORK_ERROR', 'code=' + r.obj.code);
  ok(!/AUTH_REQUIRED/.test(String(r.obj.code || '')), '无网不等于鉴权失效（不误报 AUTH_REQUIRED）', 'code=' + r.obj.code);
  ok(typeof r.obj.elapsedMs === 'number' && r.obj.elapsedMs >= 0, '返回耗时字段 elapsedMs', r.obj.elapsedMs + ' ms');

  r = await call('GET', '/api/shops');
  ok(r.status === 400 && r.obj.ok === false && typeof r.obj.error === 'string',
    '拉店铺无网 → 400 且带可读错误', String(r.obj.error).slice(0, 60));

  r = await call('GET', '/api/purchase/list?days=7');
  ok(r.status === 400 || r.status === 401, '入库列表无网 → 走错误分支（不崩）', 'HTTP ' + r.status);

  r = await call('POST', '/api/auth/sms/send', { phone: '13800000000' });
  ok(r.status === 400 && /发送失败|失败/.test(r.obj.error || ''), '发码无网 → 可读错误', String(r.obj.error).slice(0, 40));

  log.push('');
  log.push('===== 11. 本地数据导出 / 清空 =====');
  const dump = LS.dump();
  ok(Object.keys(dump).length > 0, 'dump() 能导出数据', Object.keys(dump).join(', '));
  LS.wipe();
  const after = LS.dump();
  ok(Object.keys(after).length === 0, 'wipe() 清空全部本机数据');
  ok(Object.keys(storeData).filter((k) => k.indexOf('jstk.') === 0).length === 0, 'localStorage 内 jstk.* 已全部清除');

  log.push('');
  log.push('===== 结果 =====');
  log.push('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  log.push(fail === 0 ? '===== 全部通过 =====' : '===== 有失败项 =====');

  const out = log.join('\n');
  console.log(out);
  fs.writeFileSync(path.join(ROOT, '参考', '_selftest.txt'), out, 'utf8');
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  log.push('');
  log.push('❌ 未捕获异常：' + (e && e.stack ? e.stack : e));
  const out = log.join('\n');
  console.log(out);
  fs.writeFileSync(path.join(ROOT, '参考', '_selftest.txt'), out, 'utf8');
  process.exit(1);
});
