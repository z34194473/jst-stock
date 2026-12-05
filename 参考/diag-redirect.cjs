// 安全探针：不發短信，只验证 redirect:"manual" 对 Set-Cookie 可读性的影响
// 用 erp321 登录页（会下发 j_d_3 / v_d_144 等 cookie）做对照
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';

async function probe(label, redirectMode) {
  const url = 'https://pf.erp321.com/login.aspx';
  console.log('\n===== ' + label + '  redirect=' + JSON.stringify(redirectMode) + ' =====');
  try {
    const resp = await fetch(url, { method: 'GET', headers: { 'user-agent': UA }, redirect: redirectMode });
    console.log('  status     =', resp.status);
    console.log('  type       =', resp.type);
    console.log('  redirected =', resp.redirected);
    console.log('  location   =', resp.headers.get('location'));
    let n = -1;
    if (typeof resp.headers.getSetCookie === 'function') {
      const gs = resp.headers.getSetCookie();
      n = gs ? gs.length : 0;
      console.log('  getSetCookie 条数 =', n);
      if (gs && gs.length) gs.slice(0, 6).forEach((x, i) => console.log('     [' + i + '] ' + x.split(';')[0]));
    } else {
      console.log('  getSetCookie() 方法不存在（老 WebView）');
      const raw = resp.headers.get('set-cookie');
      console.log('  get(set-cookie)  =', raw === null ? '(null)' : raw.slice(0, 150));
    }
    const t = await resp.text();
    console.log('  body 长度  =', t.length);
    return { status: resp.status, n: n, len: t.length };
  } catch (e) {
    console.log('  ❌', String((e && e.message) || e));
    return null;
  }
}

(async function () {
  console.log('对照实验：同一个 URL，只改 redirect 模式，看 Set-Cookie 可读性差异。');
  console.log('（不发送任何短信，只 GET 登录页）');
  const a = await probe('A  manual（App 当前实现）', 'manual');
  const b = await probe('B  follow（浏览器默认）', 'follow');
  const c = await probe('C  error', 'error');

  console.log('\n===== 结论 =====');
  console.log('A(manual):', JSON.stringify(a));
  console.log('B(follow):', JSON.stringify(b));
  console.log('C(error) :', JSON.stringify(c));
})();
