// ============================================================
// 聚水潭库存 App · 本地存储层
// 替代线上版的 Netlify Blobs：kvGet / kvPut / kvDel 三个原语
// 底层用 localStorage（小 JSON，量级 < 1MB，够用且同步可靠）
// 命名空间前缀 jstk.，与网页版数据互不干扰
// ============================================================
(function () {
  'use strict';
  var NS = 'jstk.';
  var mem = {};           // localStorage 不可用时的内存兜底
  var cache = {};         // ★ 读取缓存：会话/配置被高频读取，命中缓存可省一次 storage 解析

  function ok() {
    try { localStorage.setItem(NS + '__t', '1'); localStorage.removeItem(NS + '__t'); return true; }
    catch (e) { return false; }
  }
  var HAS_LS = ok();

  function raw(k) {
    if (Object.prototype.hasOwnProperty.call(cache, k)) return cache[k];
    var v = null;
    if (HAS_LS) { try { v = localStorage.getItem(NS + k); } catch (e) { v = mem[k] == null ? null : mem[k]; } }
    else v = mem[k] == null ? null : mem[k];
    cache[k] = v;   // 写入缓存（null 也缓存，避免重复探测）
    return v;
  }
  function write(k, v) {
    cache[k] = String(v);
    if (HAS_LS) { try { localStorage.setItem(NS + k, String(v)); return; } catch (e) { /* 配额满 → 落内存 */ } }
    mem[k] = String(v);
  }
  function drop(k) {
    delete cache[k];
    if (HAS_LS) { try { localStorage.removeItem(NS + k); } catch (e) { /* ignore */ } }
    delete mem[k];
  }

  window.LocalStore = {
    available: HAS_LS,
    get: function (k) { return raw(k); },
    set: function (k, v) { write(k, v); },
    del: function (k) { drop(k); },
    // 导出全部键值（做备份 / 迁移 / 诊断上报）
    // opts.redact === true 时：抹掉 cookie 原文，只留长度与账号标识（用于发给他人排查）
    dump: function (opts) {
      var redact = !!(opts && opts.redact);
      var out = {};
      if (HAS_LS) {
        try {
          for (var i = 0; i < localStorage.length; i++) {
            var key = localStorage.key(i);
            if (key && key.indexOf(NS) === 0) out[key.slice(NS.length)] = localStorage.getItem(key);
          }
        } catch (e) { /* ignore */ }
      }
      for (var m in mem) if (Object.prototype.hasOwnProperty.call(mem, m)) out[m] = mem[m];
      if (redact) {
        for (var k in out) {
          if (!Object.prototype.hasOwnProperty.call(out, k)) continue;
          if (k.indexOf('s:') !== 0) continue;
          try {
            var s = JSON.parse(out[k]);
            out[k] = JSON.stringify({
              account: s.account, uid: s.uid, coid: s.coid, type: s.type, loginAt: s.loginAt,
              cookieLen: (s.cookie || '').length,
              cookieKeys: String(s.cookie || '').split(';').map(function (x) { return x.split('=')[0].trim(); }).filter(Boolean).join(','),
            });
          } catch (e) { /* ignore */ }
        }
      }
      return out;
    },
    // 危险操作：清空本 App 全部本地数据
    wipe: function () {
      var keys = [];
      if (HAS_LS) {
        try {
          for (var i = 0; i < localStorage.length; i++) {
            var key = localStorage.key(i);
            if (key && key.indexOf(NS) === 0) keys.push(key);
          }
        } catch (e) { /* ignore */ }
      }
      keys.forEach(function (k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } });
      cache = {};
      mem = {};
    },
  };
})();
