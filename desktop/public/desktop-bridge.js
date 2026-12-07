/* 聚水潭库存 · 桌面网页版 —— 传输层桥接
 * ------------------------------------------------------------------
 * 这一层只做一件事：把发往 erp321 的 fetch 改道到同源 /gw 代理。
 *
 * 为什么不能直接 fetch：
 *   1. 浏览器禁止 JS 设置 `Cookie` 请求头 —— 而 erp321 的会话完全靠它；
 *   2. 浏览器禁止 JS 读取跨域响应的 `Set-Cookie` —— 而登录态就是从这里下发的；
 *   3. www.erp321.com 不返回 CORS 头，跨源请求会在浏览器层就被掐死。
 *   Capacitor 版靠原生 CapacitorHttp 拿到豁免权，纯浏览器没有，只能走同源代理。
 *
 * 关键约束：api-core.js 一行不改。
 *   它在 `netFetch()` 里取 `window.fetch`，所以只要在它第一次发请求之前
 *   把 window.fetch 换掉，所有逻辑（cookie 池、签名、重试、诊断）都原样生效。
 * ------------------------------------------------------------------ */
(function () {
  'use strict';

  document.documentElement.setAttribute('data-env', 'desktop');

  // 站点可能挂在子路径下（例如 /jst/），代理地址必须跟着走
  var BASE = (function () {
    var p = location.pathname;
    if (p.charAt(p.length - 1) !== '/') p = p.replace(/[^/]*$/, '');
    return p;
  })();
  var GW = BASE + 'gw';

  var PROXY_SUFFIX = ['erp321.com', 'jd.com'];

  function needProxy(u) {
    try {
      var h = new URL(u, location.href).hostname.toLowerCase();
      for (var i = 0; i < PROXY_SUFFIX.length; i++) {
        var s = PROXY_SUFFIX[i];
        if (h === s || h.slice(-(s.length + 1)) === '.' + s) return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  var rawFetch = window.fetch ? window.fetch.bind(window) : null;

  // ---- 用普通对象伪造 Headers：api-core 只用到 get / getSetCookie / forEach ----
  function fakeHeaders(obj) {
    var map = {};
    Object.keys(obj || {}).forEach(function (k) {
      map[String(k).toLowerCase()] = obj[k];
    });
    var sc = map['set-cookie'];
    if (!sc) sc = [];
    else if (!Array.isArray(sc)) sc = [sc];

    return {
      get: function (k) {
        var v = map[String(k).toLowerCase()];
        if (v === undefined) return null;
        return Array.isArray(v) ? v.join(', ') : String(v);
      },
      getAll: function (k) {
        var v = map[String(k).toLowerCase()];
        if (v === undefined) return [];
        return Array.isArray(v) ? v.slice() : [v];
      },
      has: function (k) {
        return Object.prototype.hasOwnProperty.call(map, String(k).toLowerCase());
      },
      getSetCookie: function () {
        return sc.slice();
      },
      forEach: function (cb, thisArg) {
        Object.keys(map).forEach(function (k) {
          cb.call(thisArg, map[k], k, map);
        });
      },
      keys: function () {
        return Object.keys(map)[Symbol.iterator]();
      },
      values: function () {
        return Object.keys(map).map(function (k) { return map[k]; })[Symbol.iterator]();
      },
      entries: function () {
        return Object.keys(map).map(function (k) { return [k, map[k]]; })[Symbol.iterator]();
      }
    };
  }

  function collectHeaders(input, init) {
    var out = {};
    function absorb(h) {
      if (!h) return;
      try {
        if (typeof h.forEach === 'function' && !Array.isArray(h)) {
          h.forEach(function (v, k) { out[k] = v; });
          return;
        }
      } catch (e) { /* ignore */ }
      if (Array.isArray(h)) {
        h.forEach(function (p) { if (p && p.length === 2) out[p[0]] = p[1]; });
        return;
      }
      Object.keys(h).forEach(function (k) { out[k] = h[k]; });
    }
    if (input && typeof input === 'object') {
      absorb(input.headers);
    }
    absorb(init && init.headers);
    return out;
  }

  function bodyToString(b) {
    if (b === undefined || b === null) return '';
    if (typeof b === 'string') return b;
    try {
      if (typeof URLSearchParams !== 'undefined' && b instanceof URLSearchParams) return b.toString();
    } catch (e) { /* ignore */ }
    try {
      if (typeof b === 'object' && typeof b.toString === 'function') return b.toString();
    } catch (e) { /* ignore */ }
    return '';
  }

  // 这些状态码不允许带响应体
  var NULL_BODY_STATUS = [101, 204, 205, 304];

  function buildResponse(j, absUrl) {
    var status = parseInt(j.s, 10) || 200;
    var hasBody = NULL_BODY_STATUS.indexOf(status) < 0;
    var resp;
    try {
      resp = new Response(hasBody ? String(j.b || '') : null, { status: status, statusText: '' });
    } catch (e) {
      resp = new Response(hasBody ? String(j.b || '') : null, { status: 200, statusText: '' });
    }
    var fh = fakeHeaders(j.h);
    try {
      Object.defineProperty(resp, 'headers', { value: fh, configurable: true, enumerable: true });
    } catch (e) { /* ignore */ }
    try {
      Object.defineProperty(resp, 'url', { value: absUrl, configurable: true, enumerable: true });
    } catch (e) { /* ignore */ }
    try {
      Object.defineProperty(resp, 'ok', {
        value: status >= 200 && status < 300,
        configurable: true,
        enumerable: true
      });
    } catch (e) { /* ignore */ }
    return resp;
  }

  if (rawFetch) {
    window.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : (input && input.url);
      if (!url || !needProxy(url)) return rawFetch(input, init);

      var abs;
      try {
        abs = new URL(url, location.href).href;
      } catch (e) {
        return rawFetch(input, init);
      }

      init = init || {};
      var method = String(init.method || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
      var headers = collectHeaders(typeof input === 'string' ? null : input, init);
      var bodyStr = bodyToString(init.body);

      var payload;
      try {
        payload = JSON.stringify({ u: abs, m: method, h: headers, b: bodyStr });
      } catch (e) {
        return Promise.reject(new Error('请求序列化失败：' + e.message));
      }

      var opt = {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: payload,
        credentials: 'same-origin',
        cache: 'no-store'
      };
      if (init.signal) opt.signal = init.signal;

      return rawFetch(GW, opt).then(function (r) {
        if (!r.ok) {
          return r.text().then(function (t) {
            throw new Error('代理不可用（HTTP ' + r.status + '）' + (t ? '：' + t.slice(0, 120) : ''));
          });
        }
        return r.json();
      }).then(function (j) {
        if (j && j.e) {
          var err = new Error('网络请求失败：' + j.e);
          err.isNetError = true;
          err.rawError = j.e;
          throw err;
        }
        return buildResponse(j, abs);
      });
    };
    try {
      Object.defineProperty(window.fetch, 'name', { value: 'jstProxyFetch' });
    } catch (e) { /* ignore */ }
  }

  // ───────────────────────── 桌面端快捷键 ─────────────────────────
  function clickTab(page) {
    var btn = document.querySelector('.tab[data-page="' + page + '"]');
    if (btn) btn.click();
  }

  document.addEventListener('keydown', function (e) {
    var mod = e.ctrlKey || e.metaKey;
    var tag = (e.target && e.target.tagName || '').toLowerCase();
    var typing = tag === 'input' || tag === 'textarea' || tag === 'select';

    // Ctrl/Cmd + 1..4 切页
    if (mod && !e.shiftKey && !e.altKey && /^[1-4]$/.test(e.key)) {
      var map = ['sync', 'purchase', 'history', 'settings'];
      clickTab(map[parseInt(e.key, 10) - 1]);
      e.preventDefault();
      return;
    }
    // Ctrl/Cmd + K 或 / 聚焦搜索框
    if ((mod && (e.key === 'k' || e.key === 'K')) || (e.key === '/' && !typing)) {
      clickTab('sync');
      var kw = document.getElementById('kw');
      if (kw) {
        kw.focus();
        kw.select();
        e.preventDefault();
      }
      return;
    }
    // Ctrl/Cmd + Enter 直接查询
    if (mod && e.key === 'Enter') {
      var b = document.getElementById('btn-search');
      if (b) {
        b.click();
        e.preventDefault();
      }
      return;
    }
    // Esc 关掉图片放大层
    if (e.key === 'Escape') {
      var lb = document.querySelector('.lb-close');
      if (lb && lb.offsetParent !== null) {
        lb.click();
      }
    }
  });

  // 桌面端把焦点环交给 CSS 的 :focus-visible，不要用鼠标点击就出环
  document.addEventListener('mousedown', function () {
    document.body.classList.add('using-mouse');
  }, true);
  document.addEventListener('keydown', function () {
    document.body.classList.remove('using-mouse');
  }, true);
})();
