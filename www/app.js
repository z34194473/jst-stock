// 聚水潭 · 手机工具 v3（1:1 桌面功能，全真实数据）
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };

  // ---------- 本地内核桥接（App 版：不再走网络，直接调本机 dispatch） ----------
  // 原网页版这里用 fetch(path) 打 Netlify 函数；
  // App 版把整段后端内核内嵌进 www/vendor/api-core.js，这里改成同进程调用。
  var LOCAL_DEVICE = 'local-device';
  function api(path, opts) {
    opts = opts || {};
    if (!window.JstApi || typeof window.JstApi.dispatch !== 'function') {
      return Promise.resolve({ ok: false, error: '本地内核未加载（api-core.js 缺失）' });
    }
    var method = (opts.method || 'GET').toUpperCase();
    var body = {};
    if (opts.body) { try { body = JSON.parse(opts.body); } catch (e) { body = {}; } }
    var url;
    try { url = new URL('https://local.jst' + path); }
    catch (e) { return Promise.resolve({ ok: false, error: '非法路径: ' + path }); }
    return window.JstApi.dispatch(method, url, body, LOCAL_DEVICE)
      .then(function (r) { return (r && r.obj) || { ok: false, error: '内核无响应' }; })
      .catch(function (e) {
        // ★★ 前端这一层的异常以前是**完全静默**的：直接变成一句字符串返回，
        //   日志里什么都没有。现在转发给内核记一条，保证任何失败都有现场。
        try {
          if (window.JstApi && typeof window.JstApi.diagNote === 'function') {
            window.JstApi.diagNote('ui-catch', { path: path, err: String((e && e.message) || e).slice(0, 200) });
          }
        } catch (e2) { /* ignore */ }
        return { ok: false, error: String((e && e.message) || e) };
      });
  }
  var get = function (p) { return api(p); };
  var post = function (p, d) { return api(p, { method: 'POST', body: JSON.stringify(d || {}) }); };
  var del = function (p) { return api(p, { method: 'DELETE' }); };

  // ---------- Tab ----------
  var tabs = document.querySelectorAll('.tab');
  var pages = document.querySelectorAll('.page');
  var TAB_ORDER = ['sync', 'purchase', 'history', 'settings'];
  function switchTab(name) {
    tabs.forEach(function (t) { t.classList.toggle('active', t.dataset.page === name); });
    pages.forEach(function (p) { p.classList.toggle('hidden', p.id !== 'page-' + name); });
    // ★ 悬浮胶囊 Tab 的滑动指示条：随激活项平移动画
    var ind = $('tab-indicator');
    if (ind) {
      var idx = TAB_ORDER.indexOf(name);
      if (idx >= 0) ind.style.transform = 'translateX(' + (idx * 100) + '%)';
    }
    var main = $('main');
    if (main) main.scrollTop = 0; // ★ 切页回顶部（丝滑细节：上一页的滚动位置不该带过去）
    if (name === 'settings') renderSettings();
    if (name === 'history') loadHistory();
    if (name === 'purchase') loadPurchase();
    if (name === 'sync') refreshState();
  }
  tabs.forEach(function (t) { t.addEventListener('click', function () { switchTab(t.dataset.page); }); });

  // ---------- 状态 ----------
  var state = { passed: true, needPass: false, erpBound: false, account: '', real: false, shared: false, fallback: false };
  var config = { shops: [] };
  var searchResult = null;         // { goodsName, items, linkedTip }
  var selectedSkuIds = new Set();
  var selectedShopIds = new Set();
  var selectedGoods = '';          // 多货号分组时当前选中的品（600293 / 600293-1）
  var searchKeyword = '';
  var isWorking = false;
  var fsTimer = null; var fsSeconds = 0; var fsSkuIds = [];

  // ---------- 绑定状态 ----------
  function refreshState() {
    return Promise.all([get('/api/app/status'), get('/api/auth/status')]).then(function (rs) {
      var a = rs[0] || {}, b = rs[1] || {};
      // App 单机版：没有访问口令，needPass 恒为 false
      state.needPass = false;
      state.passed = true;
      state.erpBound = !!b.loggedIn;
      state.fallback = false;
      state.shared = false;
      state.account = b.account || '';
      state.real = !!b.realCookie;
      $('app-sub').textContent = !state.erpBound ? '未登录 · 请用手机号验证码登录'
        : (state.real ? '已登录 · ' + state.account : '已登录（未接入真实数据）');
      var hb = $('header-badge');
      if (hb) {
        hb.hidden = false;
        hb.textContent = state.erpBound ? (state.account || '已登录') : '未登录';
      }
      return state;
    }).catch(function () { return state; });
  }

  function showStatus(msg, type) {
    var el = $('status');
    if (!el) return;
    el.className = 'status show ' + (type || '');
    el.textContent = msg;
  }

  // ---------- 错误提示：★ 错误常驻不自动消失（用户要求） ----------
  //   ok=true  → 保留原有的 4 秒自动淡出
  //   ok=false → 一直留在页面上，可选中复制，只能点「知道了」关掉
  //   另加"覆盖保护"：错误弹出后 8 秒内的短暂状态更新不允许把它顶掉。
  var lastErrAt = 0;
  var STATUS_ERR_HOLD_MS = 8000;
  function flash(el, msg, ok) {
    if (!el || !el.classList) return;
    var isErr = !ok;
    if (isErr) lastErrAt = Date.now();
    else if (lastErrAt && Date.now() - lastErrAt < STATUS_ERR_HOLD_MS && el.classList.contains('err')) return;
    el.className = 'status show ' + (ok ? 'ok' : 'err');
    el.innerHTML = '';
    el.appendChild(document.createTextNode(String(msg == null ? '' : msg)));
    if (isErr) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'status-dismiss';
      b.textContent = '知道了';
      b.addEventListener('click', function () { el.classList.remove('show'); lastErrAt = 0; });
      el.appendChild(b);
    }
  }

  // ---------- 搜索 ----------
  function doSearch(kwOverride) {
    var kw = kwOverride != null ? kwOverride : ($('kw').value || '').trim();
    var mode = $('mode').value;
    if (!kw) { showStatus('请输入关键词', 'err'); return; }
    searchKeyword = kw;
    selectedSkuIds.clear();
    selectedShopIds.clear();
    showStatus('正在查询 "' + kw + '" (' + modeLabel(mode) + ')...');
    // ★ 骨架屏占位：查询期间显示 shimmer 骨架，代替干巴巴的文字 loading
    var resultBox = $('result');
    if (resultBox) resultBox.innerHTML = skeletonHtml();
    post('/api/search', { kw: kw, mode: mode }).then(function (r) {
      if (!r.ok) {
        showStatus(r.error || '查询失败', 'err');
        // ★ 不同失败原因要给不同的下一步，混在一起引导等于没引导：
        //   · AUTH_REQUIRED → 已登录也可能发生，去设置重新登录（不是"去绑定"，那是死胡同）
        //   · NETWORK_ERROR → 是传输层失败（Failed to fetch / 超时），重登没用，该查网络
        //   · 其它         → 原样显示，不硬塞引导
        var hint = '';
        if (r.code === 'AUTH_REQUIRED' || r.code === 'DEVICE_REQUIRED') {
          hint = '<br>请到「设置 → 重新登录」用验证码再登一次（通常登一次即可长期有效）。' +
            '<br><a href="javascript:switchTab(\'settings\')">去设置重新登录 →</a>';
        } else if (r.code === 'NETWORK_ERROR') {
          hint = '<br>这是网络层失败（请求没送达或被中断），<b>不是登录问题</b>，重新登录没用。' +
            '<br>请检查：① 手机能正常上网 ② 是否连了需要认证的 Wi-Fi ③ 稍后重试一次。' +
            '<br><a href="javascript:doSearch(\'' + String(kw).replace(/'/g, '') + '\')">重试一次 →</a>';
        }
        $('result').innerHTML = hint ? '<div class="err-card">' + esc(r.error || '查询失败') + hint + '</div>' : '';
        renderSyncPanel();
        return;
      }
      searchResult = r;
      (r.items || []).forEach(function (it) { if (it.skuId) selectedSkuIds.add(it.skuId); });
      (r.autoShopIds || []).forEach(function (id) { selectedShopIds.add(String(id)); });
      // 把服务端耗时显示出来：便于判断"是链路慢还是逻辑慢"，也便于对比换托管前后的差异
      if (r.partial) showStatus('查询超时降级：结果可能不全（' + ((r.elapsedMs || 0) / 1000).toFixed(1) + 's）', 'err');
      else showStatus('查询完成：' + (r.items || []).length + ' 个规格 · 服务端耗时 ' + ((r.elapsedMs || 0) / 1000).toFixed(1) + 's');
      renderResult();
    });
  }
  function modeLabel(m) {
    return ({ name: '按货号', iid: '按款式编码', remark: '按备注', spuCode: '按商品编码', both: '四种同时' })[m] || m;
  }

  // ---------- 规格解析：从 properties_value 拆出 颜色 / 码段 / 身高提示 ----------
  // 线上真实写法（erp321 properties_value 原文）：
  //   "粉紫色 ;100(建议身高90-100cm) "   ← 颜色;码段(身高提示)  —— 主流写法
  //   "米咖色 · 160码"                   ← 颜色与码段挤在同一段
  //   "灰色;90"                          ← 最简
  //   "黑色;XL" / "均码"                 ← 字母码 / 均码
  // 老实现只认 /(\d+)\s*码/：遇到 "100(建议身高90-100cm)" 抓不到码段，
  //   specMain 于是只剩颜色，buildLowEx 退回字面量 '码段'，
  //   缺货提示变成「黑白条码段 码段 码段---0」。这里改成逐段解析。
  // ⚠ 顺序即优先级，四条硬约束（都用真实数据验证过）：
  //   ① 段首数字必须先于「数字+cm」：否则 "100(建议身高90-100cm)" 会被尾部的
  //      "100cm" 抢走，前半段 "100(建议身高90" 反被当成颜色。
  //   ② 数字规则必须排除后面紧跟字母："2XL" 不能被读成 "2码"。
  //   ③ "160码" 允许出现在段中：兼容 "米咖色 · 160码" 这种颜色码段同段写法。
  //   ④ 字母码放最后兜底，避免 "黑色" 里的字母被误判。
  var SIZE_TOKEN = [
    /^(\d{1,3}(?:\.\d+)?)\s*码/,                                     // 160码（段首）
    /^(\d{1,3}(?:\.\d+)?)(?![0-9A-Za-z])/,                           // 100 / 100(建议身高…)
    /(\d{1,3}(?:\.\d+)?)\s*码/,                                      // 米咖色 · 160码
    /(\d{1,3}(?:\.\d+)?)\s*(?:cm|CM|厘米|公分)/,                      // 100cm / 100厘米
    /(?:^|[^0-9.])(\d{1,3}(?:\.\d+)?)(?![0-9A-Za-z])/,                // 段中独立数字
    /(?:^|[^A-Za-z])((?:[2-6]XL)|(?:X{0,3}[SML])|均码|通码|单码|F码)(?![A-Za-z])/i, // XL / XXL / 2XL / 均码
    /^((?:[2-6]XL)|(?:X{0,3}[SML])|F|均码|通码|单码|F码)$/i,           // 整段就是一个码（含单字母 F）
  ];
  var SIZE_UNIT = /^\s*(?:码|码数|cm|CM|厘米|公分|#)/;
  function findSizeToken(seg) {
    for (var i = 0; i < SIZE_TOKEN.length; i++) {
      var m = seg.match(SIZE_TOKEN[i]);
      if (!m) continue;
      var tok = String(m[1]);
      var at = seg.indexOf(tok, m.index);
      if (at < 0) at = m.index;
      return { code: tok, at: at, len: tok.length, order: i };
    }
    return null;
  }
  function cleanSeg(s) {
    return String(s || '')
      .replace(/^[\s·•\-—_:：,，、|]+/, '')
      .replace(/[\s·•\-—_:：,，、|]+$/, '')
      .trim();
  }
  function isHintSeg(s) { return /^[（(]/.test(String(s || '').trim()); }
  function parseSpec(it) {
    var raw = String(it.spec || it.props || '').trim();
    var out = { color: '', code: '', hint: '', extra: '' };
    if (!raw) return out;
    var segs = raw.split(/[;；|]/).map(function (x) { return x.trim(); })
      .filter(function (x) { return x; });
    if (!segs.length) segs = [raw];
    segs.forEach(function (seg) {
      var t = findSizeToken(seg);
      if (t) {
        if (!out.code) {
          out.code = t.code;
          var after = cleanSeg(seg.slice(t.at + t.len).replace(SIZE_UNIT, ''));
          var before = cleanSeg(seg.slice(0, t.at));
          if (isHintSeg(after)) out.hint = after.replace(/^[（(]|[）)]$/g, '').trim();
          var rest = cleanSeg(before + ' ' + after);
          if (rest && !isHintSeg(rest) && !out.color) out.color = rest;
        } else if (!out.extra) {
          out.extra = cleanSeg(seg);
        }
        return;
      }
      if (!out.color) { out.color = cleanSeg(seg); return; }
      if (!out.extra) out.extra = cleanSeg(seg);
    });
    return out;
  }
  // 主标题用：纯数字码补「码」字，其余原样（100 → 100码，2XL → 2XL，均码 → 均码）
  function codeLabel(code) {
    if (!code) return '';
    return /^\d+(?:\.\d+)?$/.test(code) ? (code + '码') : code;
  }
  function specMain(it) {
    var p = parseSpec(it);
    if (p.color && p.code) return p.color + ' · ' + codeLabel(p.code);
    if (p.code) return codeLabel(p.code);
    if (p.color) return p.color;
    return String(it.skuCode || it.name || '规格');
  }
  // 低库存预警示例：同颜色 + 同库存的码段合并一行（黑白条100 110 120---0），全部展开
  function buildLowEx(lowItems) {
    var groups = {};
    var order = [];
    lowItems.forEach(function (it) {
      var p = parseSpec(it);
      var color = p.color || '规格';
      var stock = it.stock || 0;
      var gk = color + '|' + stock;
      if (!groups[gk]) { groups[gk] = { color: color, stock: stock, codes: [] }; order.push(gk); }
      if (p.code) groups[gk].codes.push(p.code);
    });
    var out = [];
    order.forEach(function (gk) {
      var g = groups[gk];
      var seen = {};
      var uniq = [];
      g.codes.forEach(function (c) { if (!seen[c]) { seen[c] = 1; uniq.push(c); } });
      var nums = uniq.filter(function (c) { return /^\d/.test(c); });
      var others = uniq.filter(function (c) { return !/^\d/.test(c); });
      nums.sort(function (a, b) { return parseFloat(a) - parseFloat(b); });
      var codeStr = nums.concat(others).join(' ');
      out.push(g.color + codeStr + '---' + g.stock);
    });
    return out;
  }
  // 品分组键：优先 skuCode 的货号主体（含 -N 后缀视为不同品：600293 / 600293-1）；
  // 很多店铺不返回 sku_code，此时退回 i_id 尾部的数字（M-800200 → 800200），
  // 再退回商品名前 24 字 —— 否则同款会被商品名截断成互不相认的多个「品」。
  function goodsKeyOf(it) {
    var c = String(it.skuCode || '').trim();
    var m = c.match(/^\d+(?:-\d+)?/);
    if (m) return m[0];
    var iid = String(it.i_id || '').trim();
    var n = iid.match(/(\d+(?:-\d+)?)$/);
    if (n) return n[1];
    if (iid) return iid;
    return String(it.name || it.skuCode || '未命名').trim().slice(0, 24);
  }
  // 标签卡标题：优先数字货号，无货号时完整商品名（不截断）
  function goodsLabel(it) {
    var c = String(it.skuCode || '').trim();
    var m = c.match(/^\d+(?:-\d+)?/);
    if (m) return m[0];
    var iid = String(it.i_id || '').trim();
    var n = iid.match(/(\d+(?:-\d+)?)$/);
    if (n) return n[1];
    if (iid) return iid;
    return String(it.name || it.skuCode || '未命名').trim();
  }
  function renderResult() {
    var res = $('result');
    var r = searchResult;
    if (!r) { res.innerHTML = ''; renderSyncPanel(); return; }
    var allItems = r.items || [];
    // ★ 多货号分组：600293 / 600293-1 分开，先选品再看规格
    var groups = {};
    var order = [];
    allItems.forEach(function (it) {
      var k = goodsKeyOf(it);
      if (!groups[k]) { groups[k] = []; order.push(k); }
      groups[k].push(it);
    });
    if (!selectedGoods || !groups[selectedGoods]) selectedGoods = order[0] || '';
    var items = selectedGoods ? groups[selectedGoods] : [];
    var pickerHtml = order.length > 1
      ? '<div class="goods-picker">' + order.map(function (k) {
          var gitems = groups[k];
          var picIt = null;
          for (var i = 0; i < gitems.length; i++) { if (gitems[i].pic) { picIt = gitems[i]; break; } }
          var imgHtml = picIt
            ? '<img class="goods-thumb" src="' + esc(picIt.pic) + '" loading="lazy" decoding="async" alt="">'
            : '<div class="goods-thumb goods-thumb-empty"></div>';
          var nm = gitems[0] && gitems[0].name ? String(gitems[0].name) : k;
          return '<div class="goods-tab' + (k === selectedGoods ? ' active' : '') + '" data-key="' + esc(k) + '">' +
            imgHtml +
            '<div class="goods-key">' + esc(k) + '</div>' +
            (nm && nm !== k ? '<div class="goods-name-full">' + esc(nm) + '</div>' : '') +
            '<em>' + gitems.length + ' 规格</em></div>';
        }).join('') + '</div>'
      : '';
    // ★ 低库存预警阈值（设置页可调，默认 5）：≤ 阈值标红预警
    var thr = (config && Number(config.lowStockThr)) || 5;
    var lowItems = items.filter(function (x) { return (x.stock || 0) <= thr; });
    var total = items.reduce(function (s, x) { return s + (x.stock || 0); }, 0); // 真实库存求和
    // ★ 汇总标签卡 v3：提示置顶 + 总数左上 + 低库存示例全部展开（连续码段合并为 100-120--0）
    var exHtml;
    if (lowItems.length) {
      var exList = buildLowEx(lowItems);
      var chips = exList.map(function (x) {
        return '<span>' + esc(x) + '</span>';
      }).join('');
      exHtml = '<div class="tag-examples-c">' + chips + '</div>';
    } else {
      exHtml = '<div class="tag-examples-c"><em>全部规格库存充足</em></div>';
    }
    var tagHtml =
      '<div class="tag-card-c">' +
      '<div class="tag-top-tip">⚠ 以下规格库存 ≤ ' + thr + '，请及时补货</div>' +
      '<div class="tag-label-c">库存总数' + (items[0] ? ' · ' + esc(goodsLabel(items[0])) : '') + '</div>' +
      '<div class="tag-body-c">' +
      '<div class="tag-num-c">' + total + '</div>' + exHtml +
      '</div></div>';
    var warns = '';
    if (r.linkedTip) warns += '<div class="warn-tip">⚠ ' + esc(r.linkedTip) + '</div>';
    if (r.partialTip) warns += '<div class="warn-tip">⚠ ' + esc(r.partialTip) + '</div>';
    res.innerHTML = pickerHtml + tagHtml + warns +
      '<div class="result-card">' +
      '<div class="sel-line"><label><input type="checkbox" id="sel-all" checked> 全选</label>' +
      '<span class="sel-count">已选 <b id="sel-n">' + selectedSkuIds.size + '</b> / ' + items.length + '</span></div>' +
      items.map(function (it) {
        var chk = selectedSkuIds.has(it.skuId) ? 'checked' : '';
        var img = it.pic
          ? '<span class="img-wrap"><img class="sku-img" src="' + esc(it.pic) + '" data-big="' + esc(it.picBig || it.pic) + '" loading="lazy" decoding="async" alt=""><i class="zoom-badge" aria-hidden="true"></i></span>'
          : '<div class="sku-img sku-img-empty"></div>';
        var v = it.stock || 0;
        var cls = v <= thr ? ' low' : '';
        var specTxt = specMain(it);
        var subTxt = '';
        if (it.name && it.name !== String(it.spec || '')) subTxt = '<div class="sku-sub">' + esc(it.name) + '</div>';
        return '<div class="sku-row' + (chk ? ' on' : '') + '" data-sid="' + esc(it.skuId) + '">' +
          '<input type="checkbox" class="sku-chk" ' + chk + '>' + img +
          '<div class="sku-info"><div class="sku-name">' + esc(specTxt) + '</div>' + subTxt +
          (it.remark ? '<div class="sku-remark">📝 ' + esc(it.remark) + '</div>' : '') +
          '</div><div class="sku-stock' + cls + '">' + v + '</div></div>';
      }).join('') +
      '</div>';
    $('sel-all').addEventListener('change', function (e) {
      if (e.target.checked) items.forEach(function (it) { selectedSkuIds.add(it.skuId); });
      else items.forEach(function (it) { selectedSkuIds.delete(it.skuId); });
      renderResult();
    });
    res.querySelectorAll('.goods-tab').forEach(function (g) {
      g.addEventListener('click', function () {
        if (g.dataset.key === selectedGoods) return;
        selectedGoods = g.dataset.key;
        renderResult();
      });
    });
    res.querySelectorAll('.sku-row').forEach(function (row) {
      row.addEventListener('click', function (e) {
        if (e.target.classList.contains('sku-img') || e.target.closest('.img-wrap')) return; // 图点击放大
        var sid = row.dataset.sid;
        var cb = row.querySelector('.sku-chk');
        cb.checked = !cb.checked;
        if (cb.checked) selectedSkuIds.add(sid); else selectedSkuIds.delete(sid);
        row.classList.toggle('on', cb.checked);
        $('sel-n').textContent = selectedSkuIds.size;
        renderSyncPanel();
      });
    });
    // 图片放大已统一走 document 级事件委托（见下方 lightbox 委托），此处不再逐张绑定
    animateTotal();
    renderShopsPanel();
    renderSyncPanel();
  }

  // ---------- 店铺选择 ----------
  function renderShopsPanel() {
    var p = $('shop-panel');
    var shops = config.shops || [];
    if (!searchResult) { p.style.display = 'none'; return; }
    if (!shops.length) {
      p.innerHTML = '<div class="section-title" style="margin-top:10px;">店铺</div><div class="panel-note">未配置店铺：设置页「从 erp321 拉取店铺」</div>';
    } else {
      p.innerHTML = '<div class="section-title" style="margin-top:10px;">同步到店铺</div><div class="chip-wrap">' +
        shops.map(function (s) {
          var on = selectedShopIds.has(String(s.id));
          return '<span class="shop-chip' + (on ? ' active' : '') + '" data-id="' + s.id + '">' + esc(s.name) + '</span>';
        }).join('') + '</div>';
      p.querySelectorAll('.shop-chip').forEach(function (c) {
        c.addEventListener('click', function () {
          var id = String(c.dataset.id);
          if (selectedShopIds.has(id)) selectedShopIds.delete(id); else selectedShopIds.add(id);
          renderShopsPanel();
        });
      });
    }
    p.style.display = '';
  }

  function renderSyncPanel() {
    var sp = $('sync-panel');
    if (!searchResult || !selectedSkuIds.size) { sp.style.display = 'none'; return; }
    sp.innerHTML =
      '<div class="sync-box">' +
      '<button class="btn-primary" id="btn-sync" ' + (isWorking ? 'disabled' : '') + '>同步 ' + selectedSkuIds.size + ' 个SKU → ' + selectedShopIds.size + ' 个店铺</button>' +
      '<button class="btn-force" id="btn-force" ' + (isWorking ? 'disabled' : '') + '>强制同步</button>' +
      '<div id="fs-tip" class="fs-tip"></div></div>';
    sp.style.display = '';
    $('btn-sync').addEventListener('click', function () {
      if (!selectedShopIds.size) { showStatus('请至少选择一个店铺', 'err'); return; }
      doSync(false);
    });
    $('btn-force').addEventListener('click', function () {
      if (!selectedShopIds.size) { showStatus('请至少选择一个店铺', 'err'); return; }
      if (!confirm('强制同步会临时开启库存强制同步开关，15 秒后自动关闭。确定执行？')) return;
      doSync(true);
    });
  }

  function doSync(force) {
    var skuIds = Array.from(selectedSkuIds);
    var shopIds = Array.from(selectedShopIds);
    isWorking = true;
    renderSyncPanel();
    showStatus(force ? '🔧 正在开启强制同步...' : '正在同步 ' + skuIds.length + ' 个SKU...');
    var after = function (ok, msg) {
      isWorking = false;
      showStatus(msg, ok ? 'ok' : 'err');
      renderSyncPanel();
    };
    if (!force) {
      post('/api/sync', { skuIds: skuIds, shopIds: shopIds, kw: searchKeyword }).then(function (r) {
        after(r.ok, r.msg || r.error || '同步失败');
        if (r.ok) selectedSkuIds.clear();
      });
      return;
    }
    // 强制同步：open → 15s 倒计时 → close
    post('/api/force-sync/open', { skuIds: skuIds }).then(function (r) {
      if (!r.ok) { after(false, r.error || '开启强制同步失败'); return; }
      showStatus('🔧 强制同步已开启，正在同步...');
      post('/api/sync', { skuIds: skuIds, shopIds: shopIds, kw: searchKeyword }).then(function (sr) {
        if (!sr.ok) { closeFs(skuIds, function () { after(false, sr.error || '同步失败'); }); return; }
        fsSkuIds = skuIds;
        fsSeconds = 15;
        var tip = $('fs-tip');
        if (tip) tip.textContent = '已同步成功，强制开关 ' + fsSeconds + ' 秒后自动关闭';
        if (fsTimer) clearInterval(fsTimer);
        fsTimer = setInterval(function () {
          fsSeconds--;
          var t = $('fs-tip');
          if (t) t.textContent = '已同步成功，强制开关 ' + fsSeconds + ' 秒后自动关闭';
          if (fsSeconds <= 0) {
            clearInterval(fsTimer);
            fsTimer = null;
            closeFs(fsSkuIds, function () {
              after(true, '✅ 强制同步已完成并关闭');
              selectedSkuIds.clear();
            });
          }
        }, 1000);
      });
    });
  }

  function closeFs(skuIds, cb) {
    post('/api/force-sync/close', { skuIds: skuIds }).then(function () { cb && cb(); })
      .catch(function () { cb && cb(); });
  }

  // ---------- 粘贴 ID 查询 ----------
  $('btn-paste').addEventListener('click', function () {
    var btn = this;
    btn.disabled = true; btn.textContent = '读取中…';
    var done = function (t) {
      btn.disabled = false;
      btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="5" y="4" width="14" height="17" rx="2" stroke="currentColor" stroke-width="1.8"/><path d="M9 4.5 V3.5 a1.5 1.5 0 0 1 1.5-1.5 h3 A1.5 1.5 0 0 1 15 3.5 v1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M9.5 11 h5 M9.5 14.5 h5 M9.5 8 h2.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>粘贴ID';
      if (t) { $('kw').value = t; doSearch(t); }
      else { showStatus('剪贴板读取不到：请长按输入框粘贴', 'err'); }
    };
    if (navigator.clipboard && navigator.clipboard.readText) {
      navigator.clipboard.readText().then(done).catch(function () { done(null); });
    } else done(null);
  });
  $('btn-search').addEventListener('click', function () { doSearch(); });
  $('kw').addEventListener('keydown', function (e) { if (e.key === 'Enter') doSearch(); });
  // 输入框清空按钮：有关键词时显示，点击清空并聚焦
  var kwClear = $('kw-clear');
  if (kwClear) {
    $('kw').addEventListener('input', function () { kwClear.hidden = !this.value; });
    kwClear.addEventListener('click', function () {
      $('kw').value = ''; kwClear.hidden = true; $('kw').focus();
    });
  }

  // ---------- 采购入库 ----------
  var expandedIo = {};
  var purchaseCache = null;
  // ★ 明细缓存：点开过的单，收起再展开时直接回填，不再闪「加载明细…」也不再重复打接口
  var detailCache = {};
  function loadPurchase(force) {
    var box = $('purchase-list');
    if (!box) return;
    if (!force && purchaseCache && Date.now() - purchaseCache.at < 15000) { renderPurchase(purchaseCache.list); return; }
    var days = ($('pdays') && $('pdays').value) || 7;
    box.innerHTML = '<div class="loading">查询入库单…</div>';
    get('/api/purchase/list?days=' + days).then(function (r) {
      if (!r.ok) {
        // ★ 与搜索结果同一处理：鉴权失败不要引导"去绑定"（用户可能已登录）。
        //   AUTH_REQUIRED → 显示内联重登面板（输入验证码自动恢复，无需去设置页）
        if (r.code === 'AUTH_REQUIRED') {
          showReauth();
          box.innerHTML = '<div class="err-card">' + esc(r.error || '查询失败') + '</div>';
        } else {
          hideReauth();
          box.innerHTML = '<div class="err-card">' + esc(r.error || '查询失败') + '</div>';
        }
        purchaseCache = null;
        detailCache = {};
        return;
      }
      hideReauth();
      purchaseCache = { list: r.list || [], at: Date.now() };
      detailCache = {}; // 列表重新查过，明细按需重拉
      renderPurchase(r.list || []);
    });
  }
  function renderPurchase(list, animId) {
    var box = $('purchase-list');
    if (!list.length) { box.innerHTML = '<div class="empty">该时间段没有入库单</div>'; return; }
    box.innerHTML = list.map(function (row) {
      var open = !!expandedIo[row.ioId];
      var st = String(row.status || '');
      var stCls = st.indexOf('已入库') >= 0 ? 'p-done' : st.indexOf('待') >= 0 ? 'p-pend' : 'p-other';
      // ★ 已有缓存的明细直接渲染进 HTML（无 loading 闪烁）；没有的才放占位
      var detailHtml;
      if (!open) detailHtml = '';
      else if (detailCache[row.ioId]) detailHtml = itemsHtml(detailCache[row.ioId]);
      else detailHtml = '<div class="loading" style="padding:10px;">加载明细…</div>';
      return '<div class="p-row' + (open ? ' open' : '') + '" data-id="' + esc(row.ioId) + '">' +
        '<div class="p-row-main"><span class="p-arrow">' + (open ? '▾' : '▸') + '</span>' +
        '<span class="p-supplier">' + esc(row.supplier || '—') + '</span>' +
        '<span class="p-status ' + stCls + '">' + esc(st) + '</span></div>' +
        '<div class="p-row-sub">' +
        (row.created ? '<span>制单 ' + esc(row.created) + '</span>' : '') +
        (row.ioDate && row.ioDate !== row.created ? '<span>入库 ' + esc(row.ioDate) + '</span>' : '') +
        '</div>' +
        (open ? '<div class="p-detail' + (animId === row.ioId ? ' detail-anim' : '') + '" data-io="' + esc(row.ioId) + '">' + detailHtml + '</div>' : '') +
        '</div>';
    }).join('');
    box.querySelectorAll('.p-row').forEach(function (row) {
      // 展开且有缓存的明细：直接绑定图片事件
      var id = row.dataset.id;
      if (expandedIo[id] && detailCache[id]) bindDetailImgs(row.querySelector('.p-detail'));
      row.addEventListener('click', function (e) {
        if (e.target.closest('.p-detail') || e.target.closest('.p-img')) return;
        var id2 = row.dataset.id; if (!id2) return;
        expandedIo[id2] = !expandedIo[id2];
        renderPurchase((purchaseCache && purchaseCache.list) || [], expandedIo[id2] ? id2 : null);
        if (expandedIo[id2] && !detailCache[id2]) loadDetail(id2);
      });
    });
  }
  function itemsHtml(items) {
    return items.map(function (it) {
      var img = it.pic
        ? '<span class="img-wrap"><img class="p-img" src="' + esc(it.pic) + '" data-big="' + esc(it.picBig || it.pic) + '" loading="lazy" decoding="async" alt=""><i class="zoom-badge" aria-hidden="true"></i></span>'
        : '';
      return '<div class="p-item">' + img + '<div class="p-item-info">' +
        '<div class="p-item-sku">' + esc(it.skuName || '—') + '</div>' +
        (it.props ? '<div class="p-item-props">' + esc(it.props) + '</div>' : '') +
        '<div class="p-item-qty">入库 <b>' + esc(it.inQty) + '</b> · 仓库已有 <b>' + esc(it.existingQty) + '</b></div>' +
        '</div></div>';
    }).join('');
  }
  function bindDetailImgs(holder) {
    // 图片放大已统一走 document 级事件委托，无需逐张绑定（保留签名兼容调用点）
  }
  function loadDetail(ioId) {
    var holder = document.querySelector('.p-detail[data-io="' + ioId + '"]');
    if (!holder) return;
    get('/api/purchase/detail/' + encodeURIComponent(ioId)).then(function (r) {
      if (!r.ok) {
        if (r.code === 'AUTH_REQUIRED') showReauth();
        holder.innerHTML = '<div class="err">' + esc(r.error || '加载失败') + '</div>'; return;
      }
      var items = r.items || [];
      if (!items.length) { holder.innerHTML = '<div class="empty" style="padding:8px;">暂无明细</div>'; return; }
      detailCache[ioId] = items;
      holder.innerHTML = itemsHtml(items);
      bindDetailImgs(holder);
    });
  }
  $('btn-purchase-query').addEventListener('click', function () { loadPurchase(true); });

  // ---------- 入库会话过期 · 内联自动重登（不用去设置页） ----------
  // erp321 旧站（www 域）会话有独立时效，过期时入库被回"未登录"；
  // 同步查询（apiweb）不受影响。这里在入库页就地弹重登表单，
  // 输入验证码后自动恢复并重新查询 —— 少跳设置、少一步手动操作。
  function hideReauth() {
    var box = $('p-reauth');
    if (box) box.classList.add('hidden');
  }
  function showReauth() {
    var box = $('p-reauth');
    if (!box) return;
    box.classList.remove('hidden');
    // 自动预填上次登录手机号（从会话账号解析，留空可手填）
    if (!$('ra-phone').value) {
      get('/api/auth/status').then(function (st) {
        var ph = (st && (st.phone || st.account)) || '';
        if (/^1\d{10}$/.test(ph)) $('ra-phone').value = ph;
      }).catch(function () { /* ignore */ });
    }
    bindReauth(box);
  }
  function bindReauth(box) {
    if (box.dataset.bound) return;
    box.dataset.bound = '1';
    var sending = false;
    var btnSend = $('ra-send');
    var btnLogin = $('ra-login');
    var am = $('ra-msg');
    btnSend.addEventListener('click', function () {
      if (sending) return;
      var phone = ($('ra-phone').value || '').trim();
      if (!/^1\d{10}$/.test(phone)) { flash(am, '请输入正确的 11 位手机号', false); return; }
      sending = true;
      btnSend.disabled = true; btnSend.textContent = '发送中…';
      var realUa = ''; try { realUa = navigator.userAgent || ''; } catch (e) { /* ignore */ }
      var cachedEid = ''; try { cachedEid = localStorage.getItem('jst_jd_eid') || ''; } catch (e) { /* ignore */ }
      post('/api/auth/sms/send', { phone: phone, eid: cachedEid, ua: realUa }).then(function (r) {
        sending = false;
        startCountdown(btnSend, 60);
        flash(am, r.ok ? (r.msg || '验证码已发送') : (r.error || '发送失败'), !!r.ok);
      });
    });
    btnLogin.addEventListener('click', function () {
      var phone = ($('ra-phone').value || '').trim();
      var code = ($('ra-code').value || '').trim();
      if (!phone || !code) { flash(am, '请填写手机号和验证码', false); return; }
      btnLogin.disabled = true; btnLogin.textContent = '登录中…';
      post('/api/auth/sms/verify', { phone: phone, code: code }).then(function (r) {
        btnLogin.disabled = false; btnLogin.textContent = '登录并重新查询';
        if (r.ok) {
          flash(am, '登录成功，正在恢复入库…', true);
          hideReauth();
          refreshState().then(function () { loadPurchase(true); });
        } else flash(am, (r.error || '登录失败') + (r.debug ? '（' + JSON.stringify(r.debug).slice(0, 120) + '）' : ''), false);
      });
    });
  }

  // ---------- 历史 ----------
  function loadHistory() {
    get('/api/history').then(function (r) {
      var box = $('history-list');
      var list = (r.ok && r.list) || [];
      if (!list.length) { box.innerHTML = '<div class="empty">暂无记录</div>'; return; }
      box.innerHTML = list.map(function (h) {
        return '<div class="hist-row">' +
          '<div class="hist-kw">' + esc(h.item || '') + (h.forceSync ? ' <span class="tag">强制</span>' : '') + (h.success ? '' : ' <span class="tag tag-err">失败</span>') + '</div>' +
          '<div class="hist-name">' + esc(h.skuCount || 0) + ' 个SKU → ' + esc(h.shops || '') + '</div>' +
          '<div class="hist-meta">' + esc(h.time || '') + (h.error ? ' · ' + esc(h.error) : '') + '</div>' +
          '</div>';
      }).join('');
    });
  }
  $('btn-clear-history').addEventListener('click', function () {
    if (!confirm('清空全部记录？')) return;
    del('/api/history').then(function () { loadHistory(); });
  });

  // ---------- 设置 ----------
  function renderAuthBox() {
    var box = $('auth-box');
    // App 单机版：登录态只在本机，没有"全团队共用登录"，也没有共享态维护入口
    box.innerHTML = '<div class="card" id="personal-card"><div class="panel-note">读取登录状态…</div></div>';
    renderPersonalLogin($('personal-card'));
  }

  // 用户登录：只保留手机验证码一种方式（2026-09-15 按用户要求下线粘贴 Cookie）
  function renderPersonalLogin(box) {
    if (state.erpBound) {
      box.innerHTML = '<div class="panel-note" style="margin-top:8px;">已绑定：' + esc(state.account || '本机账号') + '</div>' +
        '<button class="btn-mini" id="btn-unbind" style="margin-top:8px;">退出登录</button>';
      $('btn-unbind').addEventListener('click', function () {
        if (!confirm('退出登录？本机保存的会话会被清除。')) return;
        post('/api/auth/logout', {}).then(function () { refreshState().then(loadConfig); box.innerHTML = ''; });
      });
      return;
    }
    // ★ 2026-09-15：按用户要求下线「粘贴 Cookie」登录，只保留短信验证码 —— 不再有 tab 切换
    box.innerHTML =
      '<div id="auth-form" style="margin-top:8px;"></div>' +
      '<div class="status" id="auth-msg"></div>';
    var f = $('auth-form');
    f.innerHTML =
      '<div class="panel-note">用你的 erp321 绑定手机号登录，登录后即可直接查询</div>' +
      '<label class="field-label">手机号</label>' +
      '<input class="field" id="s-phone" placeholder="11 位手机号" inputmode="numeric">' +
      '<div class="add-shop-row"><input class="field" id="s-code" placeholder="验证码" inputmode="numeric" style="flex:1;">' +
      '<button class="btn-mini" id="btn-send-sms">获取验证码</button></div>' +
      '<button class="btn-primary" id="btn-sms-login" style="margin-top:8px;">登 录</button>';
    bindSmsForm();
  }

  // 采集京东设备指纹 j_d_3（eid）：加载京东 td.js → getJdEid() → 服务端下发 eid。
  // 每人/每设备专属真实指纹，登录才稳定；结果缓存到 localStorage，首次约 1~3 秒。
  function ensureJdEid(cb) {
    var cached = null;
    try { cached = localStorage.getItem('jst_jd_eid'); } catch (e) { /* ignore */ }
    if (cached && cached.length >= 32) { cb(cached); return; }
    var done = false;
    var s = null;
    var timer = null;
    function finish(v) {
      if (done) return; done = true;
      if (timer) clearTimeout(timer);
      if (s && s.parentNode) s.parentNode.removeChild(s);
      if (v && v.length >= 32) { try { localStorage.setItem('jst_jd_eid', v); } catch (e) { /* ignore */ } cb(v); }
      else cb(null);
    }
    try {
      s = document.createElement('script');
      s.src = '//gias.jd.com/js/td.js';
      s.async = true;
      s.onload = function () {
        try {
          if (window.getJdEid) { window.getJdEid(function (eid) { finish(eid); }); }
          else finish(null);
        } catch (e) { finish(null); }
      };
      s.onerror = function () { finish(null); };
      timer = setTimeout(function () { finish(null); }, 8000);
      document.head.appendChild(s);
    } catch (e) { finish(null); }
  }

  function bindSmsForm() {
    var am = $('auth-msg');
    var sending = false;
    $('btn-send-sms').addEventListener('click', function () {
      if (sending) return;
      var phone = ($('s-phone').value || '').trim();
      if (!/^1\d{10}$/.test(phone)) { flash(am, '请输入正确的 11 位手机号', false); return; }
      sending = true;
      var b = this; b.disabled = true; b.textContent = '发送中…';
      var realUa = '';
      try { realUa = navigator.userAgent || ''; } catch (e) { /* ignore */ }
      var cachedEid = '';
      try { cachedEid = localStorage.getItem('jst_jd_eid') || ''; } catch (e) { /* ignore */ }
      // ★ 京东 eid 经实测并非必填（服务端只校验 cid+手机号+验证码）。
      //   以前为了等第三方脚本卡最多 8 秒、失败还弹警告，纯属自找麻烦 —— 改成不阻塞，后台静默采一次备用。
      ensureJdEid(function () { /* 采到自动写 localStorage，下次直接复用 */ });
      post('/api/auth/sms/send', { phone: phone, eid: cachedEid, ua: realUa }).then(function (r) {
        sending = false;
        // 无论成功失败都进冷却（服务端有限流窗口，防止反复点触发风控）
        startCountdown(b, 60);
        if (r.ok) { flash(am, r.msg || '验证码已发送', true); }
        else flash(am, r.error || '发送失败', false);
      });
    });
    $('btn-sms-login').addEventListener('click', function () {
      var phone = ($('s-phone').value || '').trim();
      var code = ($('s-code').value || '').trim();
      if (!phone || !code) { flash(am, '请填写手机号和验证码', false); return; }
      post('/api/auth/sms/verify', { phone: phone, code: code }).then(function (r) {
        if (r.ok) {
          flash(am, '登录成功，现在可以直接查询了', true);
          loadConfig().then(refreshState);
        } else flash(am, (r.error || '登录失败') + (r.debug ? '（' + JSON.stringify(r.debug).slice(0, 200) + '）' : ''), false);
      });
    });
  }
  function startCountdown(btn, sec) {
    var n = sec || 60;
    btn.disabled = true;
    var iv = setInterval(function () {
      n--;
      btn.textContent = n + 's';
      if (n <= 0) { clearInterval(iv); btn.disabled = false; btn.textContent = '重新获取'; }
    }, 1000);
  }

  function loadConfig() {
    return get('/api/config').then(function (r) {
      if (r.ok) {
        config = r.config;
        $('cfg-uid').value = config.uid || '';
        $('cfg-coid').value = config.coid || '';
        $('cfg-owner').value = config.owner_co_id || '';
        $('cfg-auth').value = config.authorize_co_id || '';
        $('cfg-pageSize').value = config.pageSize || '';
        $('cfg-lowthr').value = config.lowStockThr || '';
        $('cfg-ignore').checked = config.ignore !== false;
        $('cfg-nozero').checked = !!config.noInventorySyncZero;
        $('cfg-ignskusetting').checked = config.isIgnoreCheckItemSkuSyncStockSetting !== false;
        $('cfg-filterType').value = config.filterType || '';
        renderShopsConfig(config.shops || []);
      }
    });
  }
  function renderShopsConfig(shops) {
    var box = $('cfg-shops');
    if (!shops.length) { box.innerHTML = '<div class="empty">未配置店铺</div>'; return; }
    box.innerHTML = shops.map(function (s, i) {
      return '<div class="shop-row">' + esc(s.name) + ' <span class="id">#' + esc(s.id) + '</span>' +
        '<button class="btn-del" data-i="' + i + '">删</button></div>';
    }).join('');
    box.querySelectorAll('.btn-del').forEach(function (b) {
      b.addEventListener('click', function () {
        var shops2 = (config.shops || []).slice();
        shops2.splice(Number(b.dataset.i), 1);
        post('/api/config', { shops: shops2 }).then(loadConfig);
      });
    });
  }
  function renderSettings() {
    renderAuthBox();
    initDiagPanel();
    if (!state.needPass) loadConfig();
  }
  $('btn-save-cfg').addEventListener('click', function () {
    post('/api/config', {
      uid: $('cfg-uid').value.trim(), coid: $('cfg-coid').value.trim(),
      owner_co_id: $('cfg-owner').value.trim() || $('cfg-coid').value.trim(),
      authorize_co_id: $('cfg-auth').value.trim() || $('cfg-coid').value.trim(),
      pageSize: Number($('cfg-pageSize').value) || 200,
      lowStockThr: Number($('cfg-lowthr').value) || 5,
    }).then(function (r) { flash($('cfg-status'), r.ok ? '参数已保存' : '保存失败', r.ok); loadConfig(); });
  });
  $('btn-fetch-shops').addEventListener('click', function () {
    var b = this; b.disabled = true; b.textContent = '拉取中…';
    get('/api/shops').then(function (r) {
      b.disabled = false; b.textContent = '从 erp321 拉取店铺';
      if (r.ok) { flash($('cfg-status'), '已拉取 ' + r.shops.length + ' 个店铺', true); loadConfig(); }
      else flash($('cfg-status'), r.error || '拉取失败', false);
    });
  });
  $('btn-add-shop').addEventListener('click', function () {
    var id = $('cfg-new-id').value.trim(), name = $('cfg-new-name').value.trim();
    if (!id || !name) { flash($('cfg-status'), '请填写店铺 ID 与名称', false); return; }
    var shops2 = (config.shops || []).concat([{ id: Number(id), name: name }]);
    post('/api/config', { shops: shops2 }).then(function (r) {
      if (r.ok) { $('cfg-new-id').value = ''; $('cfg-new-name').value = ''; loadConfig(); }
    });
  });
  // 本机数据：导出 / 清空（App 版新增，替代原来的"访问口令"区块）
  $('btn-export-data').addEventListener('click', function () {
    try {
      // 导出时抹掉 cookie 原文（redact），只留长度与账号标识，便于排查又不泄密
      var dump = window.JstApi.localStore.dump({ redact: true });
      var text = JSON.stringify(dump, null, 2);
      var okTip = function (okFlag) {
        flash($('cfg-status'), okFlag ? '本机数据已复制到剪贴板（Cookie 已脱敏）' : '复制失败：数据长度 ' + text.length + ' 字节，可改用「复制诊断」', okFlag);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { okTip(true); }).catch(function () { okTip(false); });
      } else okTip(false);
    } catch (e) { flash($('cfg-status'), '导出失败：' + String(e && e.message || e), false); }
  });
  $('btn-wipe-data').addEventListener('click', function () {
    if (!confirm('清空本机全部数据？包括登录态、配置、店铺与历史记录，且不可恢复。')) return;
    if (!confirm('再次确认：确定要清空吗？')) return;
    try {
      window.JstApi.localStore.wipe();
      flash($('cfg-status'), '已清空，请重新登录', true);
      setTimeout(function () { location.reload(); }, 800);
    } catch (e) { flash($('cfg-status'), '清空失败：' + String(e && e.message || e), false); }
  });

  // ---------- 登录诊断（新增）：把"为什么登不上"在手机上直接看清楚 ----------
  function initDiagPanel() {
    try {
      var authEl = $('d-auth'), logEl = $('d-log'), stEl = $('d-status');
      if (!authEl) return;
      function fmtAuth(o) {
        if (!o || !o.ok) return '读取失败';
        return [
          '会话: ' + (o.hasSession ? '有' : '无') + (o.type ? '（' + o.type + '）' : ''),
          '可用: ' + (o.usable ? '✅ 是' : '❌ 否'),
          'u_id: ' + (o.uid || '（缺）'),
          'u_co_id: ' + (o.coid || '（缺）'),
          'u_sso_token: ' + (o.hasSsoToken ? '有' : '（缺）'),
          'cookie 长度: ' + (o.cookieLen || 0),
          '含有的键: ' + (o.cookieKeys || '（空）'),
          // ★★ 第八轮：鉴权必需项是否齐全 —— erp321 要 u_sso_token + p_50 + u_json 三件套
          '—— 合并 cookie 池后 ——',
          '鉴权项齐全: ' + (o.authReady ? '✅ 是' : '❌ 否（这就是"未登录"的原因）'),
          'p_50: ' + (o.hasP50 ? '有' : '（缺）') + '   u_json: ' + (o.hasUJson ? '有' : '（缺）'),
          'cookie 池键: ' + (o.jarKeys || '（空）'),
          '实际发出键: ' + (o.mergedKeys || '（空）'),
          '实际长度: ' + (o.mergedLen || 0),
          // ★★ 第十三轮：网络栈形态 —— 这是"请求到底走没走出去"的总开关。
          //   webview = 会被 erp321 的 CORS 掐死（Failed to fetch）；native-capacitor = 绕过同源策略。
          '★网络栈: ' + (o.fetchMode === 'native-capacitor'
            ? '✅ 原生栈（已绕过 CORS）'
            : o.fetchMode === 'webview'
              ? '❌ WebView 栈（必被 CORS 拦死，改 cookie 无用）'
              : (o.fetchMode || '未知')),
          '页面 origin: ' + (o.origin || '（未知）'),
        ].join('\n');
      }
      function refreshDiagAuth() {
        get('/api/diag/auth').then(function (r) { authEl.textContent = fmtAuth(r); });
      }
      // ★ 剪贴板三重兜底：navigator.clipboard → execCommand('copy') → 提示手动长按
      //   实测 WebView 里 clipboard API 经常不可用（非安全上下文 / 权限被拒），
      //   以前只有第一种，一失败就只剩"请手动长按"，手机上体验很糟。
      function writeClipboard(text, cb) {
        var fallback = function () {
          try {
            var ta = document.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', '');
            ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
            document.body.appendChild(ta);
            ta.focus(); ta.select();
            try { ta.setSelectionRange(0, text.length); } catch (e2) { /* ignore */ }
            var okFlag = false;
            try { okFlag = document.execCommand('copy'); } catch (e2) { okFlag = false; }
            document.body.removeChild(ta);
            cb(!!okFlag);
          } catch (e) { cb(false); }
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function () { cb(true); }).catch(fallback);
        } else fallback();
      }
      $('btn-diag-auth').addEventListener('click', function () { refreshDiagAuth(); });
      // ★ 诊断记录默认只渲染"两行一封"的紧凑格式 —— 手机上可以长按直接选中复制。
      //   以前把服务端原始报文（几百字无空格）塞进 DOM，手机上根本没法滑动选择。
      function renderDiagLog() {
        get('/api/diag/sms').then(function (r) {
          var list = (r && r.list) || [];
          if (!list.length) { logEl.textContent = '暂无记录'; return; }
          logEl.textContent = list.map(function (it, i) {
            var lines = [];
            lines.push('#' + (i + 1) + ' ' + (it.at || '') + '　' + (it.step || ''));
            lines.push('  http=' + (it.http === undefined ? '-' : it.http) +
              '  biz=' + (it.bizCode === undefined ? '-' : it.bizCode));
            if (it.err) lines.push('  错误: ' + it.err);
            if (it.msg) lines.push('  服务端: ' + it.msg);
            if (it.cid !== undefined) lines.push('  cid: ' + (it.cid ? '有(' + String(it.cid).length + '字)' : '(空)') + (it.cidSrc ? ' [' + it.cidSrc + ']' : ''));
            if (it.missing) lines.push('  缺失: ' + it.missing);
            if (it.cookieKeys !== undefined) lines.push('  响应可用cookie键: ' + (it.cookieKeys || '(无)'));
            if (it.jarShort !== undefined) lines.push('  发码返回cookie: ' + jarKeys(it.jarShort));
            if (it.respKeys) lines.push('  响应顶层键: ' + it.respKeys);
            if (it.dataKeys) lines.push('  data键: ' + it.dataKeys);
            if (it.dataDataKeys) lines.push('  data.data键: ' + it.dataDataKeys);
            // ★★ 第十轮：把"登录响应里到底带了哪些键"完整亮出来 ——
            //   之前 rootCookieKeys 后端记了但前端没渲染，400 字截断的 raw
            //   让人误以为"根级 cookie 只有 3 个键"。现在一眼可见。
            if (it.rootCookieKeys !== undefined) lines.push('  根级cookie键: ' + (it.rootCookieKeys || '(无)'));
            if (it.jarKeys !== undefined) lines.push('  验证Set-Cookie键: ' + (it.jarKeys || '(无)'));
            if (it.dataCookieKeys !== undefined) lines.push('  data.cookie键: ' + (it.dataCookieKeys || '(无)'));
            if (it.setCookieKeys !== undefined) lines.push('  Set-Cookie键: ' + (it.setCookieKeys || '(无)'));
            if (it.jarAdded !== undefined) lines.push('  新吸收进cookie池: ' + (it.jarAdded || '(无)'));
            if (it.location) lines.push('  跳转: ' + it.location);
            if (it.raw) lines.push('  原始(' + String(it.raw).length + '字,长串已隐去): ' + scr(it.raw).slice(0, 200));
            return lines.join('\n');
          }).join('\n\n');
        });
      }
      $('btn-diag-show').addEventListener('click', function () { renderDiagLog(); });

      // ★★ 请求流水日志（第八轮新增）：用户要的「日志」。
      //   和上面的诊断记录不同，它记的是**每一次真实发出的请求 + 每次搜索动作**，
      //   包括成功的请求。查询失败时这里一定有现场。
      function fmtReqLine(it, i) {
        var t = '';
        try { t = new Date(it.t).toLocaleTimeString('zh-CN', { hour12: false }); } catch (e) { t = ''; }
        var head = '#' + (i + 1) + ' ' + t + '　' + (it.kind || '?') + (it.id ? ' [' + it.id + ']' : '');
        var ls = [head];
        if (it.method || it.url) ls.push('  ' + (it.method || '') + ' ' + (it.url || ''));
        if (it.status !== undefined) ls.push('  http=' + it.status + '  ' + (it.ms === undefined ? '' : it.ms + 'ms') + (it.len === undefined ? '' : '  ' + it.len + '字'));
        else if (it.ms !== undefined) ls.push('  耗时=' + it.ms + 'ms');
        if (it.kind === 'search-start' || it.kind === 'search-done' || it.kind === 'search-fail')
          ls.push('  kw=' + (it.kw || '') + '  mode=' + (it.mode || '') + '  got=' + (it.got === undefined ? '-' : it.got));
        if (it.errType) ls.push('  类型: ' + it.errType);
        if (it.err) ls.push('  错误: ' + it.err);
        if (it.errs !== undefined) ls.push('  分路错误数: ' + it.errs + '/' + (it.modeCount === undefined ? '-' : it.modeCount));
        if (it.curCoid !== undefined) ls.push('  coid=' + (it.curCoid || '(空!)') + '  owner=' + (it.owner || '(空)') + '  authorize=' + (it.authorize || '(空)'));
        if (it.hasTok !== undefined) ls.push('  带令牌=' + (it.hasTok ? '是' : '否') + '  带cookie=' + (it.hasCookie ? '是' : '否'));
        if (it.setCookieKeys) ls.push('  响应Set-Cookie键: ' + (it.setCookieKeys || '(无)'));
        if (it.jarAdded) ls.push('  ★新吸收进cookie池: ' + it.jarAdded);
        if (it.cookieKeys) ls.push('  发出cookie键: ' + it.cookieKeys + (it.hasP50 === false ? ' 【缺p_50!】' : '') + (it.hasUJson === false ? ' 【缺u_json!】' : ''));
        // ★★ 第十二轮：这是锁定「未登录」根因的关键观测点 ——
        //   直接看**这一次请求真正发出去的那个 cookie 头**里有没有 u_sso_token。
        //   以前只能看到"会话/池子里有什么"，看不到"发出去了什么"，所以查了三轮都错。
        if (it.reqCookieKeys !== undefined) {
          var rk = String(it.reqCookieKeys || '');
          ls.push('  ★★请求cookie键(' + (it.reqCookieLen || 0) + '字): ' + (rk || '(空!)')
            + (rk.indexOf('u_sso_token') < 0 ? ' 【缺u_sso_token!】' : '')
            + (rk.indexOf('p_50') < 0 ? ' 【缺p_50!】' : '')
            + (rk.indexOf('u_json') < 0 ? ' 【缺u_json!】' : ''));
        }
        if (it.hasTokHeader !== undefined) ls.push('  带u_sso_token请求头: ' + (it.hasTokHeader ? '是' : '否'));
        if (it.body) ls.push('  响应: ' + scr(it.body).slice(0, 150));
        return ls.join('\n');
      }
      function renderReqLog() {
        get('/api/diag/reqlog').then(function (r) {
          var list = (r && r.list) || [];
          if (!list.length) { logEl.textContent = '暂无请求记录（查询一次后再看）'; return; }
          logEl.textContent = '—— 请求流水 ' + list.length + ' 条（最新在上）——\n\n' +
            list.slice(0, 25).map(fmtReqLine).join('\n\n');
        });
      }
      if ($('btn-diag-reqlog')) $('btn-diag-reqlog').addEventListener('click', function () { renderReqLog(); });
      if ($('btn-diag-reqclear')) $('btn-diag-reqclear').addEventListener('click', function () {
        post('/api/diag/reqlog/clear', {}).then(function () {
          logEl.textContent = '请求流水已清空';
          flash(stEl, '请求流水已清空', true);
        });
      });

      // ★ 上报文本：短、无换行噪声，适合粘贴 / 转发。每次点都重新拉一遍数据，保证是最新的。
      //   注意：诊断记录里存的 jar（发码响应的 Set-Cookie）可能含会话凭据，
      //   上报前必须换成"键名+长度"，否则等于把 cookie 原文发出去。
      function jarKeys(s) {
        var arr = String(s || '').split(';').map(function (x) { return x.split('=')[0].trim(); }).filter(Boolean);
        return arr.length ? arr.join(',') : '(无)';
      }
      function scr(s) { return String(s == null ? '' : s).replace(/[A-Za-z0-9_\-+/=]{40,}/g, function (m) { return '[长串已隐去 ' + m.length + ' 字]'; }); }
      function buildReport(cb) {
        var send = function (authObj, logList, reqList) {
          var lines = [];
          lines.push('【聚水潭库存App 诊断】');
          lines.push('时间: ' + new Date().toISOString());
          if (authObj) {
            lines.push('会话: ' + (authObj.hasSession ? '有(' + (authObj.type || '') + ')' : '无') +
              ' 可用:' + (authObj.usable ? '是' : '否'));
            lines.push('u_id: ' + (authObj.uid || '缺') + '  u_co_id: ' + (authObj.coid || '缺') +
              '  u_sso_token: ' + (authObj.hasSsoToken ? '有' : '缺'));
            lines.push('cookie长度: ' + (authObj.cookieLen || 0) + '  键: ' + (authObj.cookieKeys || '空'));
            // ★★ 第八轮：这三行是判断 `未登录` 的关键
            lines.push('鉴权项齐全: ' + (authObj.authReady ? '是' : '否') +
              '  p_50:' + (authObj.hasP50 ? '有' : '缺') + '  u_json:' + (authObj.hasUJson ? '有' : '缺'));
            lines.push('cookie池键: ' + (authObj.jarKeys || '空'));
            lines.push('实际发出键: ' + (authObj.mergedKeys || '空') + ' (长度 ' + (authObj.mergedLen || 0) + ')');
            // ★★ 第十三轮：这一行是排查"Failed to fetch"的第一现场
            lines.push('★网络栈: ' + (authObj.fetchMode || '未知') + '  origin: ' + (authObj.origin || '?'));
          } else lines.push('会话: 读取失败');
          lines.push('---- 诊断记录 ' + (logList || []).length + ' 条 ----');
          (logList || []).slice(0, 8).forEach(function (it, i) {
            lines.push('#' + (i + 1) + ' ' + (it.step || '') + ' http=' + (it.http === undefined ? '-' : it.http) +
              ' biz=' + (it.bizCode === undefined ? '-' : it.bizCode));
            if (it.err) lines.push('  err: ' + scr(it.err));
            if (it.msg) lines.push('  msg: ' + scr(it.msg));
            if (it.cid !== undefined) lines.push('  cid: ' + (it.cid ? '有(' + String(it.cid).length + '字)' : '(空)') + (it.cidSrc ? ' [' + it.cidSrc + ']' : ''));
            if (it.missing) lines.push('  缺失: ' + it.missing);
            if (it.cookieKeys !== undefined) lines.push('  响应可用cookie键: ' + (it.cookieKeys || '(无)'));
            if (it.jarShort !== undefined) lines.push('  发码返回cookie: ' + jarKeys(it.jarShort));
            if (it.jarLen !== undefined) lines.push('  发码返回cookie长度: ' + it.jarLen);
            if (it.respKeys) lines.push('  响应顶层键: ' + it.respKeys);
            if (it.dataKeys) lines.push('  data键: ' + it.dataKeys);
            if (it.dataDataKeys) lines.push('  data.data键: ' + it.dataDataKeys);
            // ★★ 第十轮：转发报告同样带上完整键名清单（只有键名，无值，不泄凭据）
            if (it.rootCookieKeys !== undefined) lines.push('  根级cookie键: ' + (it.rootCookieKeys || '(无)'));
            if (it.jarKeys !== undefined) lines.push('  验证Set-Cookie键: ' + (it.jarKeys || '(无)'));
            if (it.setCookieKeys !== undefined) lines.push('  Set-Cookie键: ' + (it.setCookieKeys || '(无)'));
            if (it.jarAdded !== undefined) lines.push('  新吸收进cookie池: ' + (it.jarAdded || '(无)'));
            // ★ 原始报文只保留"形状"：长度 + 非长串部分，绝不外发 cookie / token 原文
            if (it.raw) {
              var raw = scr(it.raw);
              lines.push('  raw(' + String(it.raw).length + '字,已隐去长串): ' + raw.slice(0, 240));
            }
          });
          // ★★ 请求流水（第八轮）：这是定位"查询为什么失败"最直接的部分。
          //   含实际 URL（可看出 coid 是否为空）、状态码、耗时、传给服务端的参数摘要。
          //   同样过 scr() 脱敏，绝不外发 cookie / token 值。
          lines.push('---- 请求流水 ' + (reqList || []).length + ' 条（最新在上）----');
          (reqList || []).slice(0, 20).forEach(function (it, i) {
            var t = '';
            try { t = new Date(it.t).toLocaleTimeString('zh-CN', { hour12: false }); } catch (e) { t = ''; }
            lines.push('#' + (i + 1) + ' ' + t + ' ' + (it.kind || '') + (it.id ? ' [' + it.id + ']' : ''));
            if (it.method || it.url) lines.push('  ' + (it.method || '') + ' ' + scr(it.url || '').slice(0, 160));
            if (it.status !== undefined) lines.push('  http=' + it.status + (it.ms === undefined ? '' : ' ' + it.ms + 'ms') + (it.len === undefined ? '' : ' ' + it.len + '字'));
            if (it.errType) lines.push('  失败类型: ' + it.errType);
            if (it.err) lines.push('  err: ' + scr(it.err).slice(0, 160));
            if (it.kw !== undefined && it.kw !== '') lines.push('  kw=' + it.kw + ' mode=' + (it.mode || '') + (it.got === undefined ? '' : ' got=' + it.got));
            if (it.errs !== undefined) lines.push('  分路错误 ' + it.errs + '/' + (it.modeCount === undefined ? '-' : it.modeCount));
            if (it.verdict) lines.push('  判定: ' + it.verdict);
            if (it.curCoid !== undefined) lines.push('  coid=' + (it.curCoid || '(空!)') + ' owner=' + (it.owner || '(空)') + ' authorize=' + (it.authorize || '(空)'));
            if (it.hasTok !== undefined) lines.push('  带令牌=' + (it.hasTok ? 'Y' : 'N') + ' 带cookie=' + (it.hasCookie ? 'Y' : 'N'));
            if (it.setCookieKeys) lines.push('  SetCookie键: ' + it.setCookieKeys);
            // ★★ 第十二轮：转发报告必须带上"实际发出去的 cookie 键清单"。
            //   这是唯一能直接证明 u_sso_token 到底有没有进请求头的字段。
            if (it.reqCookieKeys !== undefined) {
              var rk2 = String(it.reqCookieKeys || '');
              lines.push('  ★★请求cookie键(' + (it.reqCookieLen || 0) + '字): ' + (rk2 || '(空!)')
                + (rk2.indexOf('u_sso_token') < 0 ? ' 【缺u_sso_token!】' : '')
                + (rk2.indexOf('p_50') < 0 ? ' 【缺p_50!】' : '')
                + (rk2.indexOf('u_json') < 0 ? ' 【缺u_json!】' : ''));
            }
            if (it.hasTokHeader !== undefined) lines.push('  带u_sso_token请求头: ' + (it.hasTokHeader ? 'Y' : 'N'));
            if (it.body) lines.push('  响应: ' + scr(it.body).slice(0, 160));
            if (it.stack) lines.push('  stack: ' + scr(it.stack).slice(0, 200));
          });
          cb(lines.join('\n'));
        };
        Promise.all([get('/api/diag/auth'), get('/api/diag/sms'), get('/api/diag/reqlog')]).then(function (rs) {
          send(rs[0], (rs[1] && rs[1].list) || [], (rs[2] && rs[2].list) || []);
        }).catch(function () { send(null, [], []); });
      }

      $('btn-diag-copy').addEventListener('click', function () {
        $('d-log').textContent = '正在生成上报文本…';
        buildReport(function (text) {
          // DOM 里放"短行"版本，方便长按选中；完整文本走剪贴板
          $('d-log').textContent = '—— 上报文本（可长按选中复制）——\n' + text;
          writeClipboard(text, function (okFlag) {
            if (okFlag) flash(stEl, '完整诊断已复制到剪贴板', true);
            else flash(stEl, '复制失败：已在下方显示，长按选中即可（不长按也能发我）', false);
          });
        });
      });

      $('btn-diag-share').addEventListener('click', function () {
        $('d-log').textContent = '正在生成上报文本…';
        buildReport(function (text) {
          var short = text.length > 1200 ? text.slice(0, 1200) + '\n…(已截断，完整内容见剪贴板)' : text;
          writeClipboard(text, function () { /* 顺手入剪贴板，失败也无所谓 */ });
          var done = function (okFlag) {
            $('d-log').textContent = '—— 上报文本 ——\n' + short;
            flash(stEl, okFlag ? '已发送，直接选微信/QQ 发给我即可' : '分享不可用，已复制到剪贴板并显示在下方', okFlag);
          };
          if (navigator.share) {
            try { navigator.share({ title: '聚水潭库存App 登录诊断', text: short }).then(function () { done(true); }).catch(function () { done(false); }); }
            catch (e) { done(false); }
          } else done(false);
        });
      });

      refreshDiagAuth();
    } catch (e) { /* 诊断面板失败不影响主流程 */ }
  }

  // 高级同步选项（checkbox/input 变化即存）
  ['cfg-ignore', 'cfg-nozero', 'cfg-ignskusetting'].forEach(function (id) {
    $(id).addEventListener('change', function () {
      var d = {};
      d.ignore = $('cfg-ignore').checked;
      d.noInventorySyncZero = $('cfg-nozero').checked;
      d.isIgnoreCheckItemSkuSyncStockSetting = $('cfg-ignskusetting').checked;
      d.filterType = Number($('cfg-filterType').value) || 1;
      post('/api/config', d).then(function () {});
    });
  });
  $('cfg-filterType').addEventListener('change', function () {
    post('/api/config', { filterType: Number(this.value) || 1 }).then(function () {});
  });

  // ---------- 灯箱 v2（UI 升级轮）----------
  // 老版只是一个"黑底 + 点一下关"的裸 div，没有任何动效与手势。
  // 现在按原生相册的标准做：
  //   · 打开 = 背景淡入 + 图从 0.86 缩放浮起；关闭反向
  //   · 小图先占位（即点即见），大图后台加载完无缝淡入替换
  //   · 双击：以点击点为锚点放大 2.5×/还原
  //   · 双指捏合：1×–4×，锚定指间中点
  //   · 放大后单指拖拽平移（越界阻尼）
  //   · 1× 时下滑跟手关闭（背景随之下淡），松手按位移/速度判定
  //   · 首次打开给一条「双指缩放 · 双击放大 · 下滑关闭」提示，2.6s 后淡出
  var LB = (function () {
    var mask = null, img = null, btn = null, hint = null;
    var st = null;
    function ensure() {
      if (mask) return;
      mask = document.createElement('div');
      mask.className = 'lb-mask';
      mask.innerHTML =
        '<img class="lb-img" alt="" draggable="false">' +
        '<button class="lb-close" type="button" aria-label="关闭">✕</button>' +
        '<div class="lb-hint">双指缩放 · 双击放大 · 下滑关闭</div>';
      img = mask.querySelector('.lb-img');
      btn = mask.querySelector('.lb-close');
      hint = mask.querySelector('.lb-hint');
      document.body.appendChild(mask);
      st = { open: false, src: '', scale: 1, tx: 0, ty: 0, dim: 1 };
      btn.addEventListener('click', function (e) { e.stopPropagation(); close(); });
      // 桌面浏览器兜底（真机走 touch）；touch 流程里 preventDefault 会吞掉 click
      mask.addEventListener('click', function () { if (!('ontouchstart' in window)) close(); });
      mask.addEventListener('dblclick', function (e) {
        if ('ontouchstart' in window) return;
        doubleTap(e.clientX, e.clientY);
      });
      bindGestures();
      hintShown = false;
    }
    var hintShown = false;
    function imgSize() { return { w: img.offsetWidth, h: img.offsetHeight }; }
    function bounds(s) {
      var d = imgSize();
      return {
        x: Math.max(0, (d.w * s - window.innerWidth) / 2),
        y: Math.max(0, (d.h * s - window.innerHeight) / 2)
      };
    }
    function clampNum(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
    // 越界阻尼：界内 1:1 跟手，界外只跟 18%
    function overscroll(v, max) {
      if (max <= 0) return v * 0.18;
      if (v > max) return max + (v - max) * 0.18;
      if (v < -max) return -max + (v + max) * 0.18;
      return v;
    }
    function apply(anim) {
      if (anim) { mask.classList.add('lb-anim'); img.classList.add('lb-anim'); }
      else { mask.classList.remove('lb-anim'); img.classList.remove('lb-anim'); }
      img.style.transform = 'translate3d(' + st.tx.toFixed(1) + 'px,' + st.ty.toFixed(1) + 'px,0) scale(' + st.scale.toFixed(3) + ')';
      mask.style.opacity = String(clampNum(st.dim, 0, 1));
    }
    // 以视口点 (nx,ny) 为锚缩放到 target —— 指尖下的图像内容保持不动
    function zoomAt(nx, ny, target) {
      var cx = window.innerWidth / 2, cy = window.innerHeight / 2;
      var ix = (nx - cx - st.tx) / st.scale, iy = (ny - cy - st.ty) / st.scale;
      var s = clampNum(target, 1, 4);
      var b = bounds(s);
      st.scale = s;
      st.tx = clampNum(nx - cx - ix * s, -b.x, b.x);
      st.ty = clampNum(ny - cy - iy * s, -b.y, b.y);
      if (s <= 1.001) { st.tx = 0; st.ty = 0; }
      st.dim = 1;
    }
    function reset() { st.scale = 1; st.tx = 0; st.ty = 0; st.dim = 1; }
    function open(src, thumb) {
      if (!src) return;
      ensure();
      clearTimeout(G.tapTimer);
      st.src = src; st.open = true; reset();
      st.scale = 0.86; st.dim = 0; apply(false);
      mask.classList.add('lb-on');
      // 小图占位 → 大图后台加载 → 无缝淡入
      img.classList.remove('img-loaded');
      if (thumb && thumb !== src) {
        img.src = thumb;
        var pre = new Image();
        pre.onload = function () { if (st.open && st.src === src) img.src = src; };
        pre.src = src;
      } else {
        img.src = src;
      }
      if (!hintShown) {
        hintShown = true;
        hint.classList.add('show');
        setTimeout(function () { hint.classList.remove('show'); }, 2600);
      }
      // 双 rAF：等 display:flex 生效后再过渡到目标态（否则 transition 不会播）
      requestAnimationFrame(function () {
        requestAnimationFrame(function () { st.scale = 1; st.dim = 1; apply(true); });
      });
    }
    function close() {
      if (!st || !st.open) return;
      st.open = false;
      clearTimeout(G.tapTimer);
      st.scale = 0.92; st.dim = 0; apply(true);
      setTimeout(function () {
        if (!st.open) { mask.classList.remove('lb-on'); img.removeAttribute('src'); }
      }, 300);
    }
    function doubleTap(x, y) {
      if (!st || !st.open) return;
      if (st.scale > 1.05) { st.scale = 1; st.tx = 0; st.ty = 0; st.dim = 1; apply(true); }
      else { zoomAt(x, y, 2.5); apply(true); }
    }
    // ---- 手势 ----
    var G = { mode: '', sx: 0, sy: 0, btx: 0, bty: 0, bs: 1, dist: 1, ax: 0, ay: 0,
              moved: false, vy: 0, lastMy: 0, lastMt: 0, lastT: 0, lx: 0, ly: 0, tapTimer: null };
    function bindGestures() {
      mask.addEventListener('touchstart', function (e) {
        if (!st.open) return;
        clearTimeout(G.tapTimer); G.tapTimer = null; // 新触摸取消挂起的"单击关闭"
        if (e.touches.length === 1) {
          var t = e.touches[0];
          G.mode = st.scale > 1.02 ? 'pan' : 'swipe';
          G.sx = t.clientX; G.sy = t.clientY;
          G.btx = st.tx; G.bty = st.ty;
          G.moved = false; G.vy = 0; G.lastMy = t.clientY; G.lastMt = Date.now();
        } else if (e.touches.length >= 2) {
          var a = e.touches[0], b = e.touches[1];
          G.mode = 'pinch';
          G.dist = Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));
          G.mx = (a.clientX + b.clientX) / 2; G.my = (a.clientY + b.clientY) / 2;
          G.bs = st.scale; G.btx = st.tx; G.bty = st.ty;
          var cx = window.innerWidth / 2, cy = window.innerHeight / 2;
          G.ax = (G.mx - cx - st.tx) / st.scale; G.ay = (G.my - cy - st.ty) / st.scale;
        }
        apply(false);
      }, { passive: true });
      mask.addEventListener('touchmove', function (e) {
        if (!st.open || !G.mode) return;
        e.preventDefault();
        if (G.mode === 'pinch' && e.touches.length >= 2) {
          var a = e.touches[0], b = e.touches[1];
          var dist = Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));
          var mx = (a.clientX + b.clientX) / 2, my = (a.clientY + b.clientY) / 2;
          var s = clampNum(G.bs * dist / G.dist, 1, 4);
          var bb = bounds(s);
          st.scale = s;
          st.tx = clampNum(mx - window.innerWidth / 2 - G.ax * s, -bb.x, bb.x);
          st.ty = clampNum(my - window.innerHeight / 2 - G.ay * s, -bb.y, bb.y);
          st.dim = 1;
          apply(false);
        } else if (G.mode === 'pan' && e.touches.length === 1) {
          var t = e.touches[0];
          var dx = t.clientX - G.sx, dy = t.clientY - G.sy;
          if (Math.abs(dx) + Math.abs(dy) > 6) G.moved = true;
          var bb2 = bounds(st.scale);
          st.tx = overscroll(G.btx + dx, bb2.x);
          st.ty = overscroll(G.bty + dy, bb2.y);
          apply(false);
        } else if (G.mode === 'swipe' && e.touches.length === 1) {
          var t2 = e.touches[0];
          var dx2 = t2.clientX - G.sx, dy2 = t2.clientY - G.sy;
          if (Math.abs(dx2) + Math.abs(dy2) > 6) G.moved = true;
          var now = Date.now(), dt = Math.max(1, now - G.lastMt);
          G.vy = (t2.clientY - G.lastMy) / dt;
          G.lastMy = t2.clientY; G.lastMt = now;
          st.tx = dx2 * 0.25;                       // 水平轻阻尼
          st.ty = dy2 * (dy2 > 0 ? 1 : 0.35);       // 上滑基本不跟手
          st.scale = 1 - Math.min(0.12, Math.max(0, dy2) / 1200);
          st.dim = Math.max(0.25, 1 - Math.max(0, dy2) / 320);
          apply(false);
        }
      }, { passive: false });
      mask.addEventListener('touchend', function (e) {
        if (!st.open) return;
        if (G.mode === 'pinch') {
          if (e.touches.length === 1) { // 三指收两指/两指收一指 → 转平移
            var t0 = e.touches[0];
            G.mode = 'pan'; G.sx = t0.clientX; G.sy = t0.clientY;
            G.btx = st.tx; G.bty = st.ty;
            return;
          }
          G.mode = '';
          if (st.scale < 1.02) { st.scale = 1; st.tx = 0; st.ty = 0; }
          apply(true);
          return;
        }
        if ((G.mode === 'swipe' || G.mode === 'pan') && e.touches.length === 0) {
          var t = e.changedTouches[0];
          var now = Date.now();
          var mode = G.mode; G.mode = '';
          if (!G.moved) {
            if (now - G.lastT < 320 && Math.hypot(t.clientX - G.lx, t.clientY - G.ly) < 60) {
              // 双击
              G.lastT = 0; G.tapTimer = null;
              doubleTap(t.clientX, t.clientY);
            } else {
              G.lastT = now; G.lx = t.clientX; G.ly = t.clientY;
              if (mode === 'swipe') {
                // 单击延时判定：等第二击，没来就关
                G.tapTimer = setTimeout(function () { G.tapTimer = null; close(); }, 290);
              }
            }
            return;
          }
          if (mode === 'swipe') {
            if (st.ty > 110 || G.vy > 0.55) close();
            else { reset(); apply(true); }
          } else {
            var bb = bounds(st.scale);
            st.tx = clampNum(st.tx, -bb.x, bb.x);
            st.ty = clampNum(st.ty, -bb.y, bb.y);
            if (st.scale < 1.02) { st.scale = 1; st.tx = 0; st.ty = 0; }
            apply(true);
          }
        }
      }, { passive: true });
      mask.addEventListener('touchcancel', function () {
        G.mode = '';
        if (st.open) { reset(); apply(true); }
      }, { passive: true });
    }
    return { open: open, close: close, isOpen: function () { return !!(st && st.open); } };
  })();
  function lightbox(src, thumb) { LB.open(src, thumb); }

  // ---------- 图片放大（document 级事件委托，捕获阶段） ----------
  // 查询结果图（.sku-img）与入库明细图（.p-img）统一走这里：
  // 动态重渲染、缓存回填、异步加载后都无需重新绑定，任何时刻点图都能放大。
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var hit = null;
    if (t.closest('.img-wrap')) hit = t.closest('.img-wrap');
    else if (t.classList && (t.classList.contains('sku-img') || t.classList.contains('p-img'))) hit = t;
    if (!hit) return;
    var img = hit.tagName === 'IMG' ? hit : hit.querySelector('img');
    if (!img || img.classList.contains('img-failed')) return;
    var big = img.dataset && img.dataset.big;
    if (!big && !img.src) return;
    e.preventDefault(); e.stopPropagation();
    lightbox(big || img.src, img.src);
  }, true);

  // ---------- 图片加载淡入（全局一次性委托）----------
  // load 事件不冒泡，但捕获阶段能到 document —— 一条监听管住现在和未来的所有 <img>
  document.addEventListener('load', function (e) {
    var t = e.target;
    if (t && t.tagName === 'IMG' && t.classList) t.classList.add('img-loaded');
  }, true);

  // ---------- 图片加载失败兜底（全局委托）：藏住裂图、保留占位，布局不抖动 ----------
  document.addEventListener('error', function (e) {
    var t = e.target;
    if (t && t.tagName === 'IMG' && t.classList) {
      t.classList.add('sku-img-empty');
      t.classList.add('img-failed');
      t.style.visibility = 'hidden';
      t.style.opacity = 1;
    }
  }, true);

  // ---------- 骨架屏（查询中的 shimmer 占位） ----------
  function skeletonHtml(n) {
    n = n || 4;
    var rows = '';
    for (var i = 0; i < n; i++) {
      rows += '<div class="sk-row"><div class="sk-img skeleton"></div>' +
        '<div style="flex:1;"><div class="sk-l1 skeleton"></div><div class="sk-l2 skeleton"></div></div>' +
        '<div class="sk-r skeleton"></div></div>';
    }
    return '<div class="sk-card">' + rows + '</div>';
  }

  // ---------- 总库存数字滚动（一次性 rAF，全程只改文本，不触发重排） ----------
  function animateTotal() {
    var el = document.querySelector('.tag-num-c');
    if (!el) return;
    var target = parseInt(el.textContent.replace(/[^\d]/g, ''), 10);
    if (isNaN(target) || target > 999999) return;
    var dur = 420, t0 = null;
    function step(ts) {
      if (!t0) t0 = ts;
      var p = Math.min(1, (ts - t0) / dur);
      var ease = 1 - Math.pow(1 - p, 3);
      el.textContent = Math.round(target * ease);
      if (p < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }

  // ---------- 按钮波纹（轻量事件委托：pointerdown 注入 span，动画结束自清理） ----------
  if (window.PointerEvent) {
    document.addEventListener('pointerdown', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      var btn = t.closest('.btn-primary, .btn-mini, .btn-ghost, .btn-force, .btn-del, .shop-chip');
      if (!btn || btn.disabled) return;
      var rect = btn.getBoundingClientRect();
      var d = Math.max(rect.width, rect.height);
      var r = document.createElement('span');
      r.className = 'ripple';
      r.style.cssText = 'width:' + d + 'px;height:' + d + 'px;left:' +
        (e.clientX - rect.left - d / 2) + 'px;top:' + (e.clientY - rect.top - d / 2) + 'px;';
      btn.appendChild(r);
      setTimeout(function () { if (r.parentNode) r.parentNode.removeChild(r); }, 600);
    }, { passive: true });
  }

  // ---------- 启动 ----------
  refreshState().then(function () {
    if (!state.passed) { switchTab('settings'); return; }
    loadConfig();
    switchTab('sync');
    startPurchaseSessionResume();
  });

  // ---------- 入库会话冷启动恢复 ----------
  // www 域（入库）会话是服务端"空闲过期"：一段时间不访问就判未登录（http 200 空响应），
  // 而同步（apiweb + u_sso_token）长期有效，所以表现为"只有入库坏、cookie 没过期"。
  // ★ 用户明确不做后台轮询，而且 App 可能关闭一天以上。正确策略不是"保活"，
  //   而是每次冷启动 / 回到前台 / 进入入库页时用仍有效的登录态重建 www 会话。
  //   重建成功的 Cookie 由后端立即持久化，后续查询直接使用新 ASP.NET_SessionId。
  function startPurchaseSessionResume() {
    var lastRunAt = 0;
    var run = function () {
      if (!state.erpBound) return;
      var now = Date.now();
      if (now - lastRunAt < 3000) return;
      lastRunAt = now;
      get('/api/www/ping').catch(function () { /* 静默 */ });
    };
    run();
    window.addEventListener('focus', run);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) run();
    });
  }
})();
