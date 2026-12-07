# 聚水潭库存 · 桌面网页版

同一套前端代码（`www/app.js`、`www/vendor/api-core.js`、`www/vendor/local-store.js`、`www/app.css` **逐字节不改**），
加一个零依赖 Node 反代 + 一层 `fetch` 桥接 + 一份只对宽屏生效的 `desktop.css`，
让它在电脑浏览器里以原生桌面应用的样子跑起来。

- 线上地址：<http://120.46.86.217:7863/jst/>
- 服务器目录：`/opt/jst-web/`
- 服务：`systemctl status jst-web`（已 `enable`，开机自启）

---

## 一、为什么必须有服务端反代

浏览器不允许 JS 设置 `Cookie` 请求头，也不允许跨域读取 `Set-Cookie`，而 `erp321.com` 不返回 CORS 头。
`api-core.js` 的会话完全靠手动 Cookie 头：

- `httpReqOnce` 用 `resp.headers.getSetCookie()` / `resp.headers.get('set-cookie')` 吸收服务端会话
- 请求侧手工塞 `'cookie': cookie` 与 `'u_sso_token': ssoTok`

Android 版靠 Capacitor 的原生 `CapacitorHttp` 豁免这条限制，纯浏览器只能走同源代理。
所以架构是：**浏览器 → 同源 `/jst/gw` → Node 转发 → erp321**，`Set-Cookie` 原样回传给前端。

## 二、文件

```
desktop/
├── server.js              零依赖 Node 服务（静态 + /gw 反代 + /healthz）
└── public/
    ├── index.html         在原 index.html 上只加两行 <script>/<link>、改标题
    ├── desktop.css        全部包在 @media (min-width: 900px)，窄屏完全不受影响
    └── desktop-bridge.js  替换 window.fetch，把 erp321 请求改道到 /gw；附桌面快捷键
```

`app.js` / `vendor/*` / `app.css` 是从主工程原样复制的，**改功能逻辑仍然只改主工程那一份**。

### server.js

| 项 | 说明 |
| --- | --- |
| `POST /gw` | 收 `{u,m,h,b}`，转发后回 `{s,h,b,n,ms}`；`set-cookie` 以数组原样回传 |
| 域名白名单 | `erp321.com`、`jd.com`（后缀匹配），其余直接 403 |
| 上游超时 | 25 s |
| 连接池 | `https.Agent` keepAlive，maxSockets 48 |
| 压缩 | 自动解 gzip / deflate |
| 限流 | 300 次/分钟/IP（优先取 `X-Forwarded-For`），超限 429 |
| 静态 | `public/`，`path.normalize` + 前缀校验防目录穿越 |
| `/healthz` | `{ok,up,node}` |

环境变量：`PORT`（默认 7867）、`BIND`（默认 127.0.0.1）、`UP_TIMEOUT`、`RL_MAX`。

### desktop-bridge.js

- 命中 `erp321.com` / `jd.com` 的 `fetch` 改道 `POST <BASE>gw`，`BASE` 由 `location.pathname` 推导，所以放在任意子路径下都能用
- 用普通对象伪造 `Headers`（`get`/`getAll`/`has`/`getSetCookie`/`forEach`/`keys`/`values`/`entries`）
- `Object.defineProperty` 覆盖 `resp.headers` / `resp.url` / `resp.ok`；204/205/304 传 `null` body
- **必须在 `api-core.js` 之前加载**
- 快捷键：`Ctrl/Cmd+1..4` 切页、`Ctrl/Cmd+K` 或 `/` 聚焦搜索框、`Ctrl/Cmd+Enter` 查询、`Esc` 关灯箱
- 用 `body.using-mouse` 区分鼠标/键盘焦点，只有键盘操作才显示 focus ring

### desktop.css

- 全部在 `@media (min-width: 900px)` 内，手机浏览器打开仍是原来的移动端布局
- 底部悬浮 Tab 胶囊 → 左侧固定侧栏（232 px，≥1500 px 时 260 px），侧栏顶部是应用名、底部是版本说明
- `html,body{height:100%;overflow:hidden}`，`#main` 成为唯一滚动容器（`app.js` 里的 `main.scrollTop=0` 因此天然生效）
- 内容列最大宽 1160 px（≥1500 px 时 1280 px）居中
- 控件降到桌面尺寸：输入框/按钮 40 px、`btn-mini` 30 px、字号 14 px；列表行加 `:hover`
- 保留 Liquid Glass 的玻璃材质，但按 Apple HIG 只用在导航层（侧栏、顶栏），内容卡片仍是不透明材质

## 三、部署

```bash
# 1. 打包上传（Windows 上 scp 必须用 D:/ 形式的路径，/d/ 会报 stat 失败）
tar -czf jst-web.tar.gz server.js public/
scp D:/DP/jst-web/jst-web.tar.gz bj4:/tmp/

# 2. 解包
ssh bj4 'mkdir -p /opt/jst-web && tar -xzf /tmp/jst-web.tar.gz -C /opt/jst-web'

# 3. systemd
ssh bj4 'cat >/etc/systemd/system/jst-web.service <<EOF
[Unit]
Description=JST stock desktop web
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/jst-web
Environment=PORT=7867 BIND=127.0.0.1 UP_TIMEOUT=25000 RL_MAX=300
ExecStart=/usr/bin/node /opt/jst-web/server.js
Restart=always
RestartSec=2
StandardOutput=append:/var/log/jst-web.log
StandardError=append:/var/log/jst-web.log

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload && systemctl enable --now jst-web'

# 4. nginx（插在 location / 之前）
ssh bj4 'cp /etc/nginx/sites-available/wb2api /root/wb2api.bak.$(date +%s)'
#    location = /jst { return 301 /jst/; }
#    location /jst/ { proxy_pass http://127.0.0.1:7867/; ... }
ssh bj4 'nginx -t && systemctl reload nginx'
```

改完前端只需覆盖文件，不用重启（静态资源 `no-cache` 给 HTML、`max-age=300` 给其余）：

```bash
scp D:/DP/jst-web/public/desktop.css bj4:/opt/jst-web/public/
```

## 四、验证

```bash
curl -s http://120.46.86.217:7863/jst/healthz
curl -s -o /dev/null -w '%{http_code}\n' http://120.46.86.217:7863/jst/
```

端到端（真实浏览器、真实账号）：把 cookie 注入 `localStorage` 的临时页上传到 `public/`，
用 Edge headless 跑一遍「输入 800200 → 点查询 → 读结果」，然后**立刻删除该临时页**。

实测结果（1440×900）：

- 14 个 `.sku-row`，规格名全部带码段：`粉紫色 · 100码` … `黑白条 · 160码`
- 缺货 chip：`粉紫色100 110 120 130 140 150 160---0`、`黑白条100 110 120 140 160---0`、`黑白条130 150---1`
- 几何：`docScrollW = innerW = 1440`（无横向溢出）、侧栏 `0,0,232,900`、顶栏 `232,0,1208,52`、`#main` `232,52,1208,848`、内容列 1160 px

## 五、坑

- **本机系统代理**：这台 Windows 注册表里配了 `127.0.0.1:7897`，Python `urllib` 会走它并回 502。
  测服务器必须 `urllib.request.build_opener(ProxyHandler({}))`，Edge headless 必须加 `--no-proxy-server --proxy-bypass-list=*`。
  这不是服务端故障。
- `nginx -s reload` 是异步的，reload 后立刻请求可能仍落到旧 worker（表现为 404 / 502），等 1–2 秒再测。
- `scp` 的本地路径在 Windows 上要写 `D:/...`，写 `/d/...` 会 `stat local file ... No such file or directory`。
- 桥接脚本若放在 `api-core.js` 之后加载也能跑（`netFetch()` 是调用时才取 `window.fetch`），
  但放到最前面更稳，不依赖这个实现细节。
