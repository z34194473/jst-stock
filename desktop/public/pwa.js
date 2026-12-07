/* 聚水潭库存 · 桌面/PWA 引导层
 *
 * 两件事：
 *   1. 注册 Service Worker（只在 HTTPS / localhost 下有效，HTTP 会静默跳过）
 *   2. 服务端会话同步：
 *      - 本机登录过 → 把 cookie 交给服务器托管
 *      - 本机没登录但服务器有会话 → 用服务器会话引导界面（cookie 用占位串，真实 cookie 由 /gw 注入）
 */
(function () {
  'use strict';

  var BASE = (function () {
    var p = location.pathname;
    if (/\/[^\/]*\.[a-z0-9]+$/i.test(p)) p = p.replace(/\/[^\/]*$/, '/');
    if (p.charAt(p.length - 1) !== '/') p += '/';
    return p;
  })();

  var K_DEV = 'jstk.s:local-device';
  var MANAGED = 'u_sso_token=managed';

  function ls(k) {
    try {
      return localStorage.getItem(k);
    } catch (e) {
      return null;
    }
  }
  function lsSet(k, v) {
    try {
      localStorage.setItem(k, v);
    } catch (e) {}
  }

  function readDev() {
    var raw = ls(K_DEV);
    if (!raw) return null;
    try {
      var o = JSON.parse(raw);
      return o && o.cookie ? o : null;
    } catch (e) {
      return null;
    }
  }

  function isRealCookie(c) {
    return !!c && c.length > 60 && /u_co_id=/.test(c) && c.indexOf(MANAGED) < 0;
  }

  function api(p, opt) {
    opt = opt || {};
    return fetch(BASE + p, {
      method: opt.method || 'GET',
      headers: opt.body ? { 'content-type': 'application/json' } : undefined,
      body: opt.body ? JSON.stringify(opt.body) : undefined,
      cache: 'no-store',
      credentials: 'same-origin',
    }).then(function (r) {
      return r.json();
    });
  }

  var pushed = null;
  var lastHad = false;

  function pushIfReal() {
    var dev = readDev();
    if (!dev || !isRealCookie(dev.cookie)) {
      lastHad = !!dev;
      return;
    }
    lastHad = true;
    if (pushed === dev.cookie) return;
    pushed = dev.cookie;
    api('api/session', { method: 'POST', body: { cookie: dev.cookie } })
      .then(function (j) {
        if (j && j.ok) {
          window.__jstServer = j.state;
          console.log('[jst] 服务端已接管会话，coid=' + (j.state && j.state.coid) +
                      ' www=' + (j.www && j.www.ok) + ' api=' + (j.api && j.api.ok));
        } else {
          pushed = null;
          console.warn('[jst] 服务端接管失败', j && j.error);
        }
      })
      .catch(function () {
        pushed = null;
      });
  }

  function bootstrap() {
    api('api/state')
      .then(function (st) {
        if (!st || !st.ok) return;
        window.__jstServer = st;
        var dev = readDev();
        if (st.loggedIn && !dev) {
          // 服务器有会话、本机没有 → 用占位会话让界面放行，真实 cookie 由 /gw 注入
          lsSet(
            K_DEV,
            JSON.stringify({
              cookie: 'u_co_id=' + st.coid + '; u_id=' + (st.uid || st.coid) + '; ' + MANAGED,
              coid: st.coid,
              uid: st.uid || '',
              account: st.account || '',
              type: 'server',
              loginAt: st.loginAt || Date.now(),
            })
          );
          lastHad = true;
          location.reload();
          return;
        }
        pushIfReal();
      })
      .catch(function () {});
  }

  // 本机登录/退出都会被 app.js 写到 localStorage，轮询捕捉变化
  setInterval(function () {
    var dev = readDev();
    if (!dev && lastHad && pushed) {
      // 用户主动退出了 → 同步清掉服务端会话
      pushed = null;
      lastHad = false;
      api('api/session', { method: 'DELETE' }).catch(function () {});
      return;
    }
    pushIfReal();
  }, 3000);

  // Service Worker：HTTP 下浏览器会直接拒绝，这里先判断协议
  if ('serviceWorker' in navigator) {
    if (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
      window.addEventListener('load', function () {
        navigator.serviceWorker
          .register(BASE + 'sw.js', { scope: BASE })
          .then(function (reg) {
            console.log('[jst] SW 已注册，scope=' + reg.scope);
          })
          .catch(function (e) {
            console.warn('[jst] SW 注册失败', e && e.message);
          });
      });
    } else {
      console.log('[jst] 当前是 HTTP，Service Worker 不可用（PWA 离线缓存需要 HTTPS）');
    }
  }

  // ── 设置页里的「服务器会话」卡片 ──────────────────────────
  function fmtTime(ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    function p(n) {
      return (n < 10 ? '0' : '') + n;
    }
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function ensureCard() {
    var page = document.getElementById('page-settings');
    if (!page) return null;
    var card = document.getElementById('srv-session-card');
    if (card && page.contains(card)) return card;
    card = document.createElement('div');
    card.className = 'card set-group';
    card.id = 'srv-session-card';
    card.innerHTML =
      '<div class="section-title">服务器会话 <span class="tag">自动续期</span></div>' +
      '<div class="panel-note" id="srv-line1">读取中…</div>' +
      '<div class="panel-note" id="srv-line2"></div>' +
      '<div class="add-shop-row" style="margin-top:10px;">' +
      '<button class="btn-mini btn-soft" id="srv-renew">立即续期</button>' +
      '<button class="btn-mini" id="srv-rebuild">强制重建入库会话</button>' +
      '</div>' +
      '<div class="panel-note" id="srv-line3" style="margin-top:8px;"></div>';
    page.appendChild(card);
    card.querySelector('#srv-renew').addEventListener('click', function () {
      doRenew('');
    });
    card.querySelector('#srv-rebuild').addEventListener('click', function () {
      doRenew('?drop=www&rebuild=1');
    });
    return card;
  }

  function paint(st) {
    var c = ensureCard();
    if (!c || !st) return;
    var l1 = c.querySelector('#srv-line1');
    var l2 = c.querySelector('#srv-line2');
    var l3 = c.querySelector('#srv-line3');
    if (!st.loggedIn) {
      l1.textContent = '未登录：先去上面「erp321 账号」用手机号验证码登录一次';
      l2.textContent = '';
      l3.textContent = '';
      return;
    }
    l1.textContent =
      '已登录 ' + (st.account || st.uid || '') + '（coid ' + st.coid + '）· cookie ' +
      st.cookieKeys.length + ' 项';
    var www = st.wwwOk === true ? '正常' : st.wwwOk === false ? '需重建' : '未探测';
    var api = st.apiOk === true ? '有效' : st.apiOk === false ? '已失效' : '未探测';
    l2.textContent =
      '入库会话 ' + www + ' · 登录态 ' + api + ' · 已自动续期 ' + st.renewCount + ' 次';
    l3.textContent =
      '最近检查 ' + fmtTime(st.keepAt || st.wwwAt) + (st.lastErr ? ' · ' + st.lastErr : '');
  }

  function refresh() {
    if (!document.getElementById('page-settings')) return;
    api('api/state')
      .then(function (st) {
        if (st && st.ok) {
          window.__jstServer = st;
          paint(st);
        }
      })
      .catch(function () {});
  }

  function doRenew(qs) {
    var c = ensureCard();
    if (c) {
      var l3 = c.querySelector('#srv-line3');
      if (l3) l3.textContent = '正在续期…';
    }
    api('api/renew' + (qs || ''), { method: 'POST', body: {} })
      .then(function (j) {
        if (j && j.state) paint(j.state);
        var c2 = ensureCard();
        if (c2) {
          var el = c2.querySelector('#srv-line3');
          if (el) {
            el.textContent =
              (j && j.ok ? '续期成功' : '续期未成功') + ' · ' + fmtTime((j.state || {}).keepAt);
          }
        }
      })
      .catch(function (e) {
        var c3 = ensureCard();
        if (c3) {
          var el2 = c3.querySelector('#srv-line3');
          if (el2) el2.textContent = '续期请求失败：' + ((e && e.message) || e);
        }
      });
  }

  // 进入设置页 / 定时刷新
  document.addEventListener('click', function (e) {
    var t = e.target;
    while (t && t !== document.body) {
      if (t.classList && t.classList.contains('tab')) {
        setTimeout(refresh, 150);
        return;
      }
      t = t.parentNode;
    }
  });
  setInterval(refresh, 30000);

  window.addEventListener('load', bootstrap);
  document.addEventListener('DOMContentLoaded', bootstrap);
  window.addEventListener('load', function () {
    setTimeout(refresh, 800);
  });

  // 桌面快捷方式（manifest.shortcuts）用 ?p=sync / ?p=purchase 直达对应页
  (function () {
    var m = /[?&]p=([a-z]{2,16})\b/.exec(location.search);
    if (!m) return;
    var page = m[1];
    var tries = 0;
    var iv = setInterval(function () {
      var tab = document.querySelector('.tab[data-page="' + page + '"]');
      if (tab) {
        clearInterval(iv);
        tab.click();
        return;
      }
      if (++tries > 40) clearInterval(iv);
    }, 100);
  })();
})();
