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
  var K_RELOGIN = 'jstk.needRelogin';
  var K_GATE = 'jstk.gate';
  var MANAGED = 'u_sso_token=managed';

  // 记住口令：iOS 主屏应用按「添加时的页面 URL」启动，可能不带 ?k=，
  // 那时会落到口令页，口令页从这里读出来自动跳转
  (function rememberGate() {
    var m = /[?&]k=([^&#]+)/.exec(location.search || '');
    if (!m) return;
    try {
      localStorage.setItem(K_GATE, decodeURIComponent(m[1]));
    } catch (e) {}
  })();

  function lsDel(k) {
    try {
      localStorage.removeItem(k);
    } catch (e) {}
  }

  // 云端会话失效时，占位会话必须撤掉，否则界面以为自己已登录、永远到不了登录页
  function dropPlaceholder(reason) {
    var dev = readDev();
    if (!dev || dev.type !== 'server') return false;
    lsDel(K_DEV);
    try {
      sessionStorage.setItem(K_RELOGIN, reason || '1');
    } catch (e) {}
    location.reload();
    return true;
  }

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
    api('api/session', { method: 'POST', body: { cookie: dev.cookie, sso: ls('jstk.sso:tok') || '' } })
      .then(function (j) {
        if (j && j.ok) {
          window.__jstServer = j.state;
          if (j.api && j.api.ok === false) {
            console.warn('[jst] 会话已交给服务端，但上游校验未通过：' + ((j.state && j.state.lastErr) || ''));
            return;
          }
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
        if (!st.loggedIn && dev && dev.type === 'server') {
          // 云端 ck 过期 → 撤掉占位会话，回到登录页让用户用验证码重新登录
          dropPlaceholder(st.lastErr || '云端会话已失效');
          return;
        }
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

  // 本机登录会被 app.js 写到 localStorage，轮询捕捉变化
  // 注意：本机「退出登录」**不再**顺手清云端会话 —— 云端会话是全设备共用的，
  // 一台机器退出会把所有人都踢下线。要清就点设置页的「清除云端会话」。
  setInterval(function () {
    var dev = readDev();
    if (!dev && lastHad && pushed) {
      pushed = null;
      lastHad = false;
      return;
    }
    pushIfReal();
  }, 3000);

  // 云端会话健康轮询：一旦过期就把占位会话撤掉，让界面回到登录页
  function checkServer() {
    api('api/state')
      .then(function (st) {
        if (!st || !st.ok) return;
        window.__jstServer = st;
        if (!st.loggedIn) {
          dropPlaceholder(st.lastErr || '云端会话已失效');
          return;
        }
        // 云端恢复了、本机没会话 → 重新用占位会话放行
        if (!readDev()) {
          bootstrap();
        }
      })
      .catch(function () {});
  }
  setInterval(checkServer, 15000);

  // 失效提示条：登录页顶部一条可关闭的说明
  function reloginBanner() {
    var why = null;
    try {
      why = sessionStorage.getItem(K_RELOGIN);
      if (why) sessionStorage.removeItem(K_RELOGIN);
    } catch (e) {}
    if (!why) return;
    var bar = document.createElement('div');
    bar.id = 'jst-relogin-bar';
    bar.setAttribute(
      'style',
      'position:fixed;left:50%;transform:translateX(-50%);top:calc(8px + env(safe-area-inset-top));z-index:9999;' +
        'max-width:min(92vw,560px);display:flex;gap:10px;align-items:flex-start;padding:12px 14px;' +
        'border-radius:14px;background:rgba(255,255,255,.86);backdrop-filter:blur(24px) saturate(180%);' +
        '-webkit-backdrop-filter:blur(24px) saturate(180%);border:.5px solid rgba(60,60,67,.13);' +
        'box-shadow:0 12px 32px rgba(0,0,0,.14);font:13px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;color:#1C1C1E'
    );
    bar.innerHTML =
      '<div style="flex:1"><b style="font-weight:600">云端登录已过期</b><br>' +
      '<span style="color:#6E6E73">去「设置 → 账号」用手机号验证码重新登录一次，新 cookie 会自动同步到服务器，其他设备也会跟着恢复。</span></div>' +
      '<button type="button" data-go="1" style="flex:none;border:0;background:#FF9500;color:#fff;font:600 13px/1 -apple-system;padding:8px 12px;border-radius:10px;cursor:pointer">去登录</button>' +
      '<button type="button" data-x="1" style="flex:none;border:0;background:transparent;color:#8E8E93;font:600 13px/1 -apple-system;padding:8px 2px;cursor:pointer">×</button>';
    bar.querySelector('[data-x]').addEventListener('click', function () {
      bar.remove();
    });
    bar.querySelector('[data-go]').addEventListener('click', function () {
      bar.remove();
      try {
        if (typeof window.switchTab === 'function') window.switchTab('settings');
        setTimeout(function () {
          var card = document.getElementById('personal-card');
          var main = document.getElementById('main');
          if (card && main) main.scrollTop = card.offsetTop - 120;
        }, 120);
      } catch (e) {}
    });
    document.body.appendChild(bar);
    setTimeout(function () {
      if (bar.parentNode) bar.remove();
    }, 20000);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      setTimeout(reloginBanner, 600);
    });
  } else {
    setTimeout(reloginBanner, 600);
  }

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
      '<button class="btn-mini" id="srv-clear">清除云端会话</button>' +
      '</div>' +
      '<div class="panel-note" id="srv-line3" style="margin-top:8px;"></div>';
    page.appendChild(card);
    card.querySelector('#srv-renew').addEventListener('click', function () {
      doRenew('');
    });
    card.querySelector('#srv-rebuild').addEventListener('click', function () {
      doRenew('?drop=www&rebuild=1');
    });
    card.querySelector('#srv-clear').addEventListener('click', function () {
      if (!confirm('清除服务器上保存的登录凭据？\n\n所有设备都会被要求重新用手机号验证码登录。')) return;
      api('api/session', { method: 'DELETE' }).then(function () {
        try { sessionStorage.setItem(K_RELOGIN, '1'); } catch (e) {}
        location.reload();
      }).catch(function () {});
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
