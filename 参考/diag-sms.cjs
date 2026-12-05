// 诊断发码接口的 Set-Cookie 到底能不能拿到
// 用法: node 参考/diag-sms.cjs <手机号>
const LOGIN_API = 'https://api.erp321.com/usercenter/AuthApi/WebLogin/';
const LOGIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';

function loginHeaders(extra) {
  const h = {
    'accept': 'application/json, text/plain, */*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'content-type': 'application/json;charset=UTF-8',
    'origin': 'https://pf.erp321.com',
    'referer': 'https://pf.erp321.com/',
    'user-agent': LOGIN_UA,
  };
  if (extra) Object.assign(h, extra);
  return h;
}

async function probe(label, redirectMode, phone) {
  const url = LOGIN_API + 'SendVerificationV2';
  const body = JSON.stringify({ data: { mobile: phone } });
  console.log('\n========== ' + label + '  (redirect: ' + JSON.stringify(redirectMode) + ') ==========');
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: loginHeaders({}),
      body: body,
      redirect: redirectMode,
    });
    console.log('  status      =', resp.status);
    console.log('  type        =', resp.type);
    console.log('  redirected  =', resp.redirected);
    console.log('  url         =', resp.url);
    console.log('  location    =', resp.headers.get('location'));
    console.log('  content-type=', resp.headers.get('content-type'));
    let sc = '';
    if (typeof resp.headers.getSetCookie === 'function') {
      const gs = resp.headers.getSetCookie();
      console.log('  getSetCookie() 条数 =', gs ? gs.length : 0);
      if (gs && gs.length) { gs.forEach((x, i) => console.log('    [' + i + ']', x)); sc = gs.map((x) => x.split(';')[0]).join('; '); }
    } else {
      console.log('  getSetCookie() 不存在');
    }
    const raw = resp.headers.get('set-cookie');
    console.log('  get(set-cookie) =', raw === null ? '(null)' : raw.slice(0, 200));
    if (!sc && raw) sc = raw.split(/,(?=[^;]+=)/).map((x) => x.split(';')[0]).join('; ');
    console.log('  >>> 合并后的 setCookies =', sc ? sc.slice(0, 300) : '(空)');
    const text = await resp.text();
    console.log('  body 长度   =', text.length);
    console.log('  body 内容   =', text.slice(0, 400));
    let j = null; try { j = JSON.parse(text); } catch (e) { j = null; }
    if (j) {
      console.log('  code        =', j.code);
      console.log('  msg         =', j.msg || j.message || '');
      console.log('  data        =', JSON.stringify(j.data).slice(0, 300));
    }
    return { status: resp.status, sc: sc, text: text };
  } catch (e) {
    console.log('  ❌ 抛异常:', String((e && e.message) || e));
    return null;
  }
}

(async function main() {
  const phone = process.argv[2];
  if (!phone) {
    console.log('用法: node 参考/diag-sms.cjs <11位手机号>');
    console.log('（会真的发送一条验证码短信，用于诊断）');
    process.exit(1);
  }
  console.log('注意：这会真的给 ' + phone + ' 发一条验证码短信。');
  console.log('对比两种 redirect 模式下能否读到 Set-Cookie。');

  // 关键对比：manual（当前 App 用的）vs follow（默认行为）
  await probe('模式 A：redirect=manual（App 当前实现）', 'manual', phone);
  await new Promise((r) => setTimeout(r, 3000));
  await probe('模式 B：redirect=follow（浏览器默认）', 'follow', phone);

  console.log('\n========== 判定 ==========');
  console.log('若 A 拿不到 set-cookie 而 B 拿得到 → 根因是 redirect:"manual"');
  console.log('若两者都拿不到 → 是 cid 不在 Set-Cookie 里，需另找来源');
})();
