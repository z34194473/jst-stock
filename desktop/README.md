# 聚水潭库存 · 桌面网页版 / PWA

浏览器版与 Capacitor 版共用同一套前端逻辑（`app.js` / `vendor/api-core.js` / `vendor/local-store.js` 逐字节未改），
额外加了三样东西：**同源反代**、**服务端 cookie 自动续期**、**PWA 外壳**。

线上：`http://120.46.86.217:7863/jst/?k=<GATE_KEY>`

**口令语义**：不是一次性。首次带 `?k=` 访问后服务端种下 `jst_gate` cookie（`Path=/`、`Max-Age=15552000` 即 180 天、`SameSite=Lax`），
之后同一个浏览器直接开 `http://120.46.86.217:7863/jst/` 就行，随便访问多少次。
每个浏览器/每台设备各自种一份，互不影响；没有口令的人打不开。换浏览器、清 cookie、无痕模式都要重新带一次 `?k=`。

### 装到桌面后为什么不能靠 cookie

「添加到主屏幕」装出来的是**独立应用**，iOS 主屏 web app 的 cookie / localStorage 与 Safari 是**分开的存储分区**，
Safari 里那份 `jst_gate` 它读不到。而 `manifest` 原来的 `start_url` 是 `"./"`，点开就是 `/jst/` 不带口令 → 撞口令页。

三层处理：

1. **`start_url` 动态编入口令**：`server.js` 不再直接吐静态文件，`serveManifest()` 把 `?k=<GATE_KEY>`
   拼进 `start_url` 与两个 `shortcuts`。manifest 本身也要过口令，所以不构成额外泄露。
2. **口令页变成输入框**：输一次就种 cookie，装好的应用内部就长期可用。
3. **iOS 兜底**：iOS 主屏应用按「添加时的页面 URL」启动，可能忽略 `start_url`。
   所以 `pwa.js` 把 URL 里的 `k` 存进 `localStorage['jstk.gate']`，
   口令页加载时若发现 `jstk.gate` 且当前 URL 没带 `k=`，就自动跳过去（带 `k=` 时不再自动跳，避免口令错时死循环）。

**正确的安装方式**：先打开带口令的完整地址 `http://120.46.86.217:7863/jst/?k=口令`，
等页面出来后**在这个地址上**添加到主屏幕。装好之后再从图标点开就不需要口令了。
如果图标是更早装的（`start_url` 还没带口令），删掉图标重新按上面方式添加一次。

---

## 一、为什么必须有服务端反代

`vendor/api-core.js` 的会话完全依赖手动 Cookie 头：

- `vendor/api-core.js:69` `netFetch()` 返回 `window.fetch`
- `vendor/api-core.js:284` 用 `resp.headers.getSetCookie()` 吸收服务端下发的会话
- `vendor/api-core.js:1376` 请求侧手工塞 `'cookie': cookie`
- `vendor/api-core.js:1379` 手工塞 `'u_sso_token': ssoTok`

浏览器里这两件事都做不到：JS 禁止设置 `Cookie` 请求头，也禁止读取跨域 `Set-Cookie`，
而 `www.erp321.com` 不返回任何 CORS 头。Capacitor 版靠原生 `CapacitorHttp` 豁免，纯浏览器只能走同源代理。

代理需要模拟的响应接口面很窄，只有：
`resp.status` / `resp.text()` / `resp.headers.get(k)` / `resp.headers.getSetCookie()` / `resp.headers.forEach()` / `resp.url`。

---

## 二、文件清单

```
server.js                       零依赖 Node 服务（静态托管 + /gw 反代 + 会话 jar + /api/*）
public/index.html               在 app.css 后插 desktop.css，在 app.js 前插 desktop-bridge.js，app.js 后插 pwa.js
public/desktop-bridge.js        劫持 window.fetch，把 erp321 请求改道 /gw；桌面快捷键
public/desktop.css              ≥900px 时把底部 Tab 栏改成左侧固定栏
public/pwa.js                   SW 注册 + 服务端会话同步 + 设置页状态卡片
public/sw.js                    Service Worker（仅 HTTPS/localhost 下真正注册）
public/manifest.webmanifest     PWA 清单
public/icons/                   192 / 512 / maskable-512 / apple-touch-icon(180)
public/app.css                  原样复制
public/app.js                   原样复制（80723 B，含码段修复）
public/vendor/api-core.js       原样复制（113103 B）
public/vendor/local-store.js    原样复制（3493 B）
deploy.py                       一键打包 + 上传 + 重启
```

脚本加载顺序：`desktop-bridge.js` → `vendor/local-store.js` → `vendor/api-core.js` → `app.js` → `pwa.js`。

---

## 三、server.js

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | 7867 | 监听端口 |
| `BIND` | 127.0.0.1 | 只监听本机，由 nginx 反代 |
| `UP_TIMEOUT` | 25000 | 上游超时 ms |
| `RL_MAX` | 600 | 每 IP 每分钟请求上限 |
| `GATE_KEY` | 空 | 访问口令；非空时 `/jst/?k=KEY` 种 `jst_gate` cookie |
| `KEEP_MS` | 360000 | 入库会话保活间隔（6 分钟） |
| `APIPROBE_MS` | 1800000 | 登录态探测间隔（30 分钟） |

### 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/gw` | 同源反代，body `{u,m,h,b}`，返回 `{s,h,b,n,ms}` |
| GET | `/api/state` | 会话状态（**不含 cookie 明文**） |
| GET | `/api/log` | 最近 60 条运维日志 |
| POST | `/api/session` | 导入 cookie（浏览器登录后自动推送） |
| DELETE | `/api/session` | 清空服务端会话 |
| POST | `/api/renew` | 立即续期；`?drop=www` 先删 `ASP.NET_SessionId`；`?rebuild=1` 跳过探针强制重建 |
| GET | `/api/probe` | 主动探测登录态 |
| GET | `/healthz` | 健康检查（免口令） |

白名单只放行 `*.erp321.com` 与 `*.jd.com`，其余域名直接拒绝。

---

## 四、cookie 自动续期

服务端持有唯一一份 cookie jar，落盘 `/opt/jst-web/data/session.json`（`0600`，tmp+rename 原子写）。

**三步重建算法**（逐行复刻 `vendor/api-core.js:1390 ensureWwwSession`）：

1. 探针 `GET https://www.erp321.com/app/scm/purchasein/purchasein.aspx`，健康即返回
2. 失败 → 删掉 `ASP.NET_SessionId` → `GET https://www.erp321.com/`，手动跟最多 2 跳 Location
3. 再探 purchasein；若仍失败但拿到了新的 `ASP.NET_SessionId`，重试一次

会话健康判定（`vendor/api-core.js:1356 wwwPageState`）：

```js
notLogin = /用户未登录|异常描述|login\.aspx/i.test(body + ' ' + loc)
empty    = body.replace(/\s+/g, '').length < 80
ok       = status === 200 && !loc && !notLogin && !empty
```

定时任务：每 6 分钟 `ensureWww(true)` 保活，每 30 分钟用 `GetPageListV2` 验证登录态。

**登录本身仍在浏览器完成**（短信验证码流程已跑通，服务端不重复实现）。
浏览器登录成功后 `pwa.js` 把 cookie `POST /api/session` 交给服务端，此后所有 `/gw` 请求由服务端覆盖注入，
浏览器连 cookie 都不需要了——换浏览器、换设备、清缓存都不影响。

`/gw` 注入规则：

- 跳过 `WebLogin|SendVerification|VerificationV2`（登录请求必须用浏览器自己的 cookie）
- 跳过带 `x-jst-nocookie` 头的请求
- 其余用 jar 覆盖 `cookie` 与 `u_sso_token` 头
- 响应吸收 `Set-Cookie` 回写 jar，且**不把 `set-cookie` 暴露给浏览器**

### 过期怎么办：手机上重新登录即可，ck 自动回到云端

服务端把 `loggedIn` 判成 `jarUsable() && jar.apiOk !== false`——**结构完整不等于还有效**。
任何一次真实请求发现上游说「未登录 / 过期 / 授权失败」（`looksDead()`），立刻把 `apiOk` 翻成 `false`，
先自动尝试一次续期；续不上就保持 `expired`。

`pwa.js` 每 15 秒问一次 `/api/state`，发现 `loggedIn:false` 而本机还是占位会话（`type:'server'`）时：

1. 删掉占位会话，刷新 → 界面回到「未登录 · 请用手机号验证码登录」
2. 顶部弹一条提示条，点「去登录」直接跳到设置页的登录卡片

用户在手机上用手机号验证码登录成功后，`api-core.js` 会把真实 cookie 写进 `jstk.s:local-device`，
`pwa.js` 3 秒内发现就 `POST /api/session` 交给服务端；服务端校验通过后接管，**其他设备刷新一下也跟着恢复**。

注意 `api-core.js` 把 `u_sso_token` 单独存在 `jstk.sso:tok`，cookie 里可能没有，
所以推送时一并带上 `sso`，服务端会把它合并回 cookie（实测 `cookieLen` 由 1569 补回 1618）。

反过来，占位会话绝不会污染真实会话：`isRealCookie()` 要求长度 > 60、含 `u_co_id=`、且不含 `u_sso_token=managed`。

---

## 五、PWA 现状

`manifest.webmanifest` + `sw.js` + 图标都已就位，但 **Service Worker 只在 HTTPS / localhost 下才注册**。

当前站点是 `http://120.46.86.217:7863/jst/`，属于不安全上下文，所以：

- ✅ 可以「添加到主屏幕」，独立窗口打开、有图标、有主题色（iOS Safari 与 Android Chrome 都支持）
- ✅ 设置页有「服务器会话」卡片：登录人、coid、cookie 项数、入库会话状态、登录态、自动续期次数、最近检查时间，两个按钮（立即续期 / 强制重建入库会话）
- ✅ `?p=sync` / `?p=purchase` 可直接落到指定页面
- ❌ 断网离线打开（需要 SW）

**为什么拿不到证书**：80 端口对带域名的请求被云侧备案拦截（`Server: ADM/2.1.1`、`<title>非法阻断741</title>`），
443 端口带 SNI 直接被 RST。没有已备案域名，HTTP-01 与 TLS-ALPN-01 都过不去。
拿到一个已备案域名解析过来，改两行 nginx + certbot 即可开 HTTPS，SW 随之生效。

---

## 六、部署

```powershell
python -X utf8 D:\DP\jst-web\deploy.py
```

脚本做的事：打包（跳过 `_*`、`data/`、`*.tar.gz`）→ `scp` 到 `/tmp` → `ssh bj4 "bash -s"` 解包到 `/opt/jst-web` → `systemctl restart jst-web`。

首次部署（已做过，记录备查）：

```bash
mkdir -p /opt/jst-web
tar -xzf /tmp/jst-web.tar.gz -C /opt/jst-web
cat > /etc/systemd/system/jst-web.service <<'EOF'
[Unit]
Description=JST Stock desktop web
After=network-online.target
[Service]
Type=simple
WorkingDirectory=/opt/jst-web
ExecStart=/usr/bin/node /opt/jst-web/server.js
Environment=PORT=7867 BIND=127.0.0.1 UP_TIMEOUT=25000 RL_MAX=600 GATE_KEY=<key> KEEP_MS=360000 APIPROBE_MS=1800000
Restart=always
RestartSec=3
StandardOutput=append:/var/log/jst-web.log
StandardError=append:/var/log/jst-web.log
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload && systemctl enable --now jst-web
```

nginx（`/etc/nginx/sites-available/wb2api`，插在 `location / {` 之前）：

```nginx
location = /jst { return 301 /jst/; }
location /jst/ {
    proxy_pass http://127.0.0.1:7867/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Connection "";
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 60s; proxy_send_timeout 60s; proxy_buffering off;
}
```

---

## 七、验证

```bash
# 会话状态
curl -s "http://127.0.0.1:7867/api/state?k=<key>"
# 不带任何 cookie 直接查库存
curl -s -X POST "http://127.0.0.1:7867/gw?k=<key>" -H 'content-type: application/json' \
  -d '{"u":"https://apiweb.erp321.com/webapi/ItemApi/ItemSku/GetPageListV2?...","m":"POST","h":{},"b":"{...}"}'
# 强制重建入库会话
curl -s -X POST "http://127.0.0.1:7867/api/renew?drop=www&rebuild=1&k=<key>"
```

浏览器端验证要点：全新 profile + `localStorage.clear()`，打开 `/jst/?k=<key>`，
应在 1.2 秒内自动出现结果页，`localStorage['jstk.s:local-device']` 里是 `u_sso_token=managed` 的占位会话。

---

## 八、坑

| 现象 | 原因 / 解法 |
|---|---|
| 本机 `curl` 报 502 | 系统代理 `127.0.0.1:7897` 干扰；`curl --noproxy '*'`、Python `ProxyHandler({})`、Edge `--no-proxy-server` |
| `/jst/` 刚 reload 后 404 | nginx reload 异步，等 1 秒 |
| `scp` 找不到文件 | MSYS 下必须写 `D:/DP/...`，写 `/d/DP/...` 会报 `stat local ... No such file` |
| 嵌套引号把 SSH 命令搞崩 | 写 `.sh` 文件，`ssh bj4 "bash -s" < x.sh` 或 scp 后 `bash /tmp/x.sh` |
| 旧 JS 被缓存住 | `sw.js` 里代码类走网络优先；本地开发直接 Ctrl+Shift+R |
| 浏览器提示「不受信任」 | 纯 HTTP 站点，浏览器对密码/验证码输入框会警告；有域名后上 HTTPS 即消失 |
