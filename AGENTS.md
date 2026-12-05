# AGENTS.md — 聚水潭库存 App（Codex 接手指引）

> 本文件由交接者维护，Codex 每次开工前先读这里。所有路径以本文件为准。
> 项目根：`E:\doubaowork\聚水潭库存App`（Windows；用 PowerShell，不要用 Bash）。

## 一、这是什么

一个 **Capacitor Android App**（内嵌 WebView + 原生壳），**无服务器、手机直连 erp321.com**：
- 用户手机装上 APK → 短信验证码登录 erp321 → 查库存 / 同步多店铺库存 / 查入库单
- 所有数据只存在手机本地（localStorage，命名空间 `jstk.`）
- 前端即后端：`www/vendor/api-core.js` 是"内嵌后端"，把 HTTP 请求按 `/api/...` 路由本地 dispatch 到 erp321

## 二、当前最新状态（2026-12-05，v1.3）

已完成的用户需求（**不要回退**）：
1. **UI 全面重做**：顶栏最小化单行（~40px）、底部 4 Tab 内联 SVG 图标（用户可自传图标替换）、商品图点开 lightbox 放大、低库存≤阈值标红（阈值在设置页可调）、首页规格卡显示码段+真实库存、多货号（600293/600293-1）分品展示带图+完整名称
2. **入库冷启动自动恢复**：不做后台轮询。App 启动、回到前台或查询入库单时，直接探测 `purchasein.aspx`；失效则清除旧 `ASP.NET_SessionId`，用仍有效的主登录 Cookie 重建 www 会话，并把服务端新 Cookie 覆盖写回本机会话。解决 App 关闭一天后重新打开时只有入库报 HTTP 200 的问题。
3. **入库页内联自动重登**：冷启动恢复失败且空 200/HTML 已被确认不是网络问题时，入库页就地弹短信验证码表单（`#p-reauth` / `showReauth` / `bindReauth`），登录后自动重新查询，不用去设置页
4. **诊断面板**：设置页可查看/复制/一键转发登录诊断与请求流水（`reqLogPush`）
5. **应用图标 + 启动屏（v1.3）**：橙色渐变（#F4511E→#FF7043）+ 白色包装箱图形。Android 全套 mipmap（自适应/圆形/传统，108dp 前景含安全区）与启动屏；iOS AppIcon(1024 不透明) 与 2732 启动图。源图在 `assets/icon/`，改图标就换源图后跑 `python _icon_build.py` + `_ios_assets.py`（脚本在项目根）

## 三、关键文件

```
www/index.html            页面骨架（4 Tab；#p-reauth 内联重登表单）
www/app.js                前端逻辑（UI、事件、启动、保活）
www/app.css               样式
www/vendor/api-core.js    内嵌后端（dispatch 路由 + erp321 直连 + 自愈 + 诊断）
www/vendor/local-store.js 本机存储层
参考/selfcheck.cjs        自检脚本（改完必须跑，exit=0 才能打包）
参考/build-core.md        移植手记
构建说明.md / 环境安装清单.md   历史文档（部分过时，以本文件为准）
```

脚本加载顺序（不可改）：`local-store.js` → `api-core.js` → `app.js`

## 四、构建 APK（Windows / PowerShell）

```powershell
Set-Location E:\doubaowork\聚水潭库存App
$env:JAVA_HOME = "E:\dev\jdk-17"
$env:ANDROID_HOME = "E:\dev\AndroidSdk"
$env:ANDROID_SDK_ROOT = "E:\dev\AndroidSdk"
$env:Path = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\platform-tools;$env:ANDROID_HOME\cmdline-tools\latest\bin;$env:ANDROID_HOME\build-tools\34.0.0;" + $env:Path
# 必须清代理，否则 TLS AEADBadTagException
$env:HTTP_PROXY=""; $env:HTTPS_PROXY=""; $env:http_proxy=""; $env:https_proxy=""
npx cap sync android
Set-Location android
.\gradlew.bat assembleDebug --no-daemon
Copy-Item app\build\outputs\apk\debug\app-debug.apk ..\聚水潭库存-v1.3-debug.apk -Force
```

**每次改动后的固定流程**：改 www 下文件 → `node 参考/selfcheck.cjs`（exit=0）→ 上面构建 → 交付 APK。

## 四·二、iOS（IPA 自签）

Windows 上**编不了 iOS**（需 Xcode/macOS）。当前方案：

- `ios/` 工程已生成（Capacitor 6，bundle id `com.jst.stockapp`，部署目标 13.0，已锁竖屏，ATS 放开任意加载）
- 图标：`ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png`（1024，**不能有 alpha**）
- 启动图：`Splash.imageset/splash-2732x2732*.png`（不透明）
- 云构建：`.github/workflows/ios-unsigned.yml` → GitHub Actions macos-14 编出 **未签名 IPA**（artifact `jst-stock-unsigned-ipa`）
- 用户侧装机：Windows 上用 **Sideloadly** + Apple ID 自签（免费账号 7 天过期，最多 3 个 App）
- 详细步骤见 `iOS自签说明.md`

本地能做的只有 `npm run ios:sync`（把 www 同步进 ios 工程），**不能** `pod install` / `xcodebuild`。

## 五、绝不能踩的坑（已实测，勿重试）

- CSS `mask-image` 在 Android WebView 不可靠 → 图标用内联 SVG
- `it.props` 字段不存在，真实字段是 `it.spec`（入库明细的规格）
- 登录 verify 无验证码会返回"VerificationCode不能为空！"；Passport 要密码；CollaUnionLogin 要第三方 token —— **不存在免验证码续期接口**（网关 -20040 全拦）
- `acw_tc` WAF cookie 不是会话钥匙
- `GET GetShops` 恒 405（必须是 POST，且带 `u_sso_token` 请求头）
- www 域会话过期时入库 POST 回 **HTTP 200 + 空 body**（不是 4xx）——解析时判"空 body = 会话失效/暂缓"，不要当成功
- 时间按天计算必须显式 +8h 北京时间（`fmtTimeCN`/`fmtDayCN`），否则入库日期过滤错一天
- 登录验证请求**不能带 suffix 参数**（带了必失败）
- erp321 分页白名单：列表 100 / 明细 250

## 六、erp321 接口速查（核心）

- 同步/库存（长期有效，u_sso_token 续期）：
  - `POST https://apiweb.erp321.com/webapi/ItemApi/ItemSku/GetPageListV2?...`（商品查询）
  - `POST https://api.erp321.com/erp/webapi/ItemApi/CompanyInfo/GetShops?owner_co_id=..&authorize_co_id=..`（店铺）
  - `POST https://api.erp321.com/erp-tcp/webapi/ItemApi/ItemInventory/SycnInventoryUltimateLockV2?...`（同步库存）
- 入库（www 域，会话独立、空闲过期）：
  - `POST https://www.erp321.com/app/scm/purchasein/purchasein.aspx?_c=jst-epaas&epaas=true&ts___=<Date.now()>&am___=LoadDataToJSON`（表单：`__VIEWSTATE`+`__CALLBACKID=JTable1`+`__CALLBACKPARAM`=JSON{Method:'LoadDataToJSON',Args:[page, filters, '{}']}）
  - 明细：`purchaseinitem.aspx?io_id=..&...`
  - 会话健康检查 = `GET https://www.erp321.com/`（200 全文=健康；302/未登录=失效）——网页端油猴脚本就是这么保活的
- 登录：`POST https://api.erp321.com/usercenter/AuthApi/WebLogin/SendVerificationV2` / `VerificationV2`（短信验证码）

## 七、验证死路与已知结论（避免浪费时间）

- 用户已确认：商品查询正常、cookie 键全在、同步一直好；只有入库"过一阵子"报 HTTP 200 —— 根因是 **www 域服务端会话记录空闲过期**（u_sso_token 域不受影响）
- 重新登录会重建 www 会话 → 立即恢复；无法免验证码续期
- 保活（GET 主页）是当前根治方案；内联重登是兜底
- 用户明确不做：入库轮询（已删除，曾疑被拉黑）、入库通知（口头咨询过，暂不做）

## 八、用户偏好（改 UI 前必看）

- 顶栏要极小，不能影响首页布局
- 底部 4 Tab 必须带图标（内联 SVG，用户说可能自己上传图标替换）
- 低库存标签要紧凑：如「灰色90 100 110---0」（灰色=码段，---0 表示区间连续为 0）
- 库存 ≤ 阈值显示真实值并标红（阈值设置页可调），不要显示虚数/--0
- 查询出的商品图、库存图都能点开放大
- 多货号要分品展示（带图+全名）让用户选择
- 回复与文档用简体中文
