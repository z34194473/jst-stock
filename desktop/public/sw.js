/* 聚水潭库存 · Service Worker
 * 只缓存外壳（HTML/CSS/JS/图标），业务请求（/gw、/api/*）一律走网络，不落缓存。
 */
'use strict';

var VER = 'jst-shell-v4';
var SCOPE = self.registration ? self.registration.scope : '/';
var SHELL = [
  './',
  'index.html',
  'app.css',
  'desktop.css',
  'app.js',
  'desktop-bridge.js',
  'pwa.js',
  'icon.svg',
  'manifest.webmanifest',
  'vendor/local-store.js',
  'vendor/api-core.js',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches
      .open(VER)
      .then(function (c) {
        return Promise.all(
          SHELL.map(function (u) {
            return c.add(new Request(u, { cache: 'reload' })).catch(function () {});
          })
        );
      })
      .then(function () {
        return self.skipWaiting();
      })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches
      .keys()
      .then(function (keys) {
        return Promise.all(
          keys.map(function (k) {
            if (k !== VER) return caches.delete(k);
          })
        );
      })
      .then(function () {
        return self.clients.claim();
      })
  );
});

function isBiz(url) {
  return /\/gw(\?|$)/.test(url.pathname) || /\/api\//.test(url.pathname);
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;

  var url;
  try {
    url = new URL(req.url);
  } catch (err) {
    return;
  }
  if (url.origin !== self.location.origin) return;   // 商品图等外域资源不接管
  if (isBiz(url)) return;                            // 业务请求不缓存

  // 页面导航：网络优先，断网回外壳
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then(function (r) {
          var cp = r.clone();
          caches.open(VER).then(function (c) {
            c.put(req, cp).catch(function () {});
          });
          return r;
        })
        .catch(function () {
          return caches.match(req).then(function (hit) {
            return hit || caches.match(SCOPE + 'index.html') || caches.match('./');
          });
        })
    );
    return;
  }

  // 代码类资源：网络优先（避免升级后跑旧 JS），断网回缓存
  if (/\.(?:js|css|html|webmanifest)$/i.test(url.pathname) || url.pathname.slice(-1) === '/') {
    e.respondWith(
      fetch(req)
        .then(function (r) {
          if (r && r.status === 200 && r.type === 'basic') {
            var cp = r.clone();
            caches.open(VER).then(function (c) {
              c.put(req, cp).catch(function () {});
            });
          }
          return r;
        })
        .catch(function () {
          return caches.match(req).then(function (hit) {
            return hit || caches.match(SCOPE + 'index.html');
          });
        })
    );
    return;
  }

  // 图片等：缓存优先 + 后台更新
  e.respondWith(
    caches.match(req).then(function (hit) {
      var net = fetch(req)
        .then(function (r) {
          if (r && r.status === 200 && r.type === 'basic') {
            var cp = r.clone();
            caches.open(VER).then(function (c) {
              c.put(req, cp).catch(function () {});
            });
          }
          return r;
        })
        .catch(function () {
          return hit;
        });
      return hit || net;
    })
  );
});

self.addEventListener('message', function (e) {
  if (e.data === 'skip-waiting') self.skipWaiting();
});
