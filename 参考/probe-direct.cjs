// 直连探路：在本机验证「不经任何自建服务器，直接打 erp321」是否可行
// 用法：
//   node 参考/probe-direct.cjs                 → 只测域名连通性与延迟（无需 Cookie）
//   node 参考/probe-direct.cjs "<Cookie>"      → 带上 Cookie 测真实鉴权与查询
//
// 这一步的意义：在装 Android 工具链之前，先用最小代价证明"本机直连"成立。
const t0 = Date.now();

const COOKIE = (process.argv[2] || '').trim();

// erp321 各域名（与 www/vendor/api-core.js 的 J 工厂一致）
const HOSTS = [
  'apiweb.erp321.com',
  'api.erp321.com',
  'www.erp321.com',
  'pf.erp321.com',
  'src.erp321.com',
];

const log = [];
function line(s) { log.push(s); console.log(s); }

async function timed(label, url, opts) {
  const t = Date.now();
  try {
    const r = await fetch(url, Object.assign({
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    }, opts || {}));
    await r.text();
    const ms = Date.now() - t;
    line('  ' + label.padEnd(28) + '  HTTP ' + String(r.status).padEnd(4) + '  ' + ms + ' ms');
    return { status: r.status, ms };
  } catch (e) {
    const ms = Date.now() - t;
    const msg = String((e && e.message) || e);
    line('  ' + label.padEnd(28) + '  FAIL      ' + ms + ' ms  ' + msg.slice(0, 50));
    return { status: 0, ms, err: msg };
  }
}

(async function () {
  line('============================================================');
  line(' 聚水潭直连探路（本机 → erp321，不经任何中间服务器）');
  line(' 时间：' + new Date().toLocaleString('zh-CN'));
  line(' Cookie：' + (COOKIE ? '已提供（' + COOKIE.length + ' 字符）' : '未提供（只测连通性）'));
  line('============================================================');
  line('');

  line('【1】DNS / 连通性 / 延迟');
  const results = [];
  for (const h of HOSTS) {
    const url = 'https://' + h + (h === 'pf.erp321.com' ? '/login.aspx' : (h === 'src.erp321.com' ? '/' : '/'));
    results.push(Object.assign({ host: h }, await timed(h, url, {
      headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36' },
    })));
  }

  const okHosts = results.filter((r) => r.status > 0);
  const avg = okHosts.length ? Math.round(okHosts.reduce((s, r) => s + r.ms, 0) / okHosts.length) : 0;
  line('');
  line('  可达 ' + okHosts.length + '/' + results.length + ' 个域名；平均 ' + avg + ' ms');
  line('  （对比：绕 Netlify 美国机房实测 1113~1728 ms/请求）');
  line('');

  if (!COOKIE) {
    line('【2】真实鉴权与查询 —— 跳过（未提供 Cookie）');
    line('');
    line('  要测这一步：电脑登录 erp321 → F12 → Network → 任意请求的 Cookie 头整段复制');
    line('  然后：node 参考/probe-direct.cjs "<粘贴的Cookie>"');
    line('');
  } else {
    line('【2】真实鉴权 + SKU 查询（只读，不带任何写操作）');
    const ids = {};
    COOKIE.split(';').forEach((kv) => { const i = kv.indexOf('='); if (i > 0) ids[kv.slice(0, i).trim()] = kv.slice(i + 1).trim(); });
    const coid = ids.u_co_id || '';
    line('  Cookie 解析： u_id=' + (ids.u_id || '(缺)') + '  u_co_id=' + (coid || '(缺)') + '  u_sso_token=' + (ids.u_sso_token ? '有(' + ids.u_sso_token.length + '字符)' : '(缺)'));

    if (!coid) {
      line('  ❌ 缺少 u_co_id，无法继续');
    } else {
      // 2a. 只读探针：pageSize=1
      const probeUrl = 'https://apiweb.erp321.com/webapi/ItemApi/ItemSku/GetPageListV2?__from=web_component&owner_co_id=' + coid + '&authorize_co_id=' + coid;
      const t = Date.now();
      try {
        const r = await fetch(probeUrl, {
          method: 'POST',
          headers: {
            'accept': 'application/json',
            'content-type': 'application/json; charset=utf-8',
            'u_sso_token': ids.u_sso_token || '',
            'Referer': 'https://src.erp321.com/',
            'Origin': 'https://src.erp321.com',
            'user-agent': 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36',
            'cookie': COOKIE,
          },
          body: JSON.stringify({ data: { pageNumber: 1, pageSize: 1, queryFlds: ['sku_id'], filters: [] } }),
          signal: AbortSignal.timeout(20000),
        });
        const text = await r.text();
        const ms = Date.now() - t;
        let j = null; try { j = JSON.parse(text); } catch (e) { j = null; }
        const code = j && j.code !== undefined ? j.code : '(无)';
        line('  只读探针（pageSize=1）：HTTP ' + r.status + '  业务码 ' + code + '  ' + ms + ' ms');
        if (r.status === 200 && (code === 0 || code === 200 || code === '0')) {
          line('  ✅ 鉴权通过 —— 本机直连可用！');
        } else if (/token失效|登录失效|未登录|请登录|无效/.test(text)) {
          line('  ⚠ Cookie 已失效，请重新登录 erp321 再复制一次');
        } else {
          line('  响应片段：' + text.slice(0, 200));
        }
      } catch (e) {
        line('  只读探针失败：' + String((e && e.message) || e));
      }

      // 2b. 店铺列表（另一条链路，验证 api.erp321.com）
      const shopUrl = 'https://api.erp321.com/erp/webapi/ItemApi/CompanyInfo/GetShops?owner_co_id=' + coid + '&authorize_co_id=' + coid;
      try {
        const r = await fetch(shopUrl, {
          method: 'POST',
          headers: {
            'accept': 'application/json',
            'content-type': 'application/json; charset=utf-8',
            'u_sso_token': ids.u_sso_token || '',
            'Referer': 'https://src.erp321.com/',
            'Origin': 'https://src.erp321.com',
            'user-agent': 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36',
            'cookie': COOKIE,
          },
          body: JSON.stringify({ ip: '', uid: ids.u_id || '', coid: coid, data: {} }),
          signal: AbortSignal.timeout(20000),
        });
        const text = await r.text();
        let j = null; try { j = JSON.parse(text); } catch (e) { j = null; }
        const code = j && j.code !== undefined ? j.code : '(无)';
        const rows = (j && (j.data || j.Data)) || [];
        line('  店铺列表：HTTP ' + r.status + '  业务码 ' + code + '  返回 ' + (Array.isArray(rows) ? rows.length : '?') + ' 个店铺');
      } catch (e) {
        line('  店铺列表失败：' + String((e && e.message) || e));
      }
    }
    line('');
  }

  line('------------------------------------------------------------');
  line(' 总耗时 ' + (Date.now() - t0) + ' ms');
  line('');
  line(' 判定标准：');
  line('   · 域名可达 + 延迟明显低于 1000ms  → 本机直连成立，可以做 App');
  line('   · 只读探针返回业务码 0             → 鉴权链路通，App 里能查库存');
  line('------------------------------------------------------------');

  const fs = require('fs');
  const path = require('path');
  const out = log.join('\n');
  fs.writeFileSync(path.join(__dirname, '_probe_direct.txt'), out, 'utf8');
})();
