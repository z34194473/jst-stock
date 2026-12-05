# api-core.js 移植手记

> 记录如何从线上版 `api.js`（Netlify Function）得到 App 版 `www/vendor/api-core.js`。
> 以后再同步线上改动时按这份文档走。

---

## 来源与目标

| 项 | 值 |
|---|---|
| 来源 | `E:\WorkBuddySpaces\聚水潭同步\移动版\netlify\netlify\functions\api.js` |
| 来源大小 | 70,152 B / 1169 行 |
| 目标 | `E:\WorkBuddySpaces\聚水潭库存App\www\vendor\api-core.js` |
| 目标大小 | 45,765 B |
| 快照 | `www/vendor/api-src.js`（来源原样拷贝，仅供参考） |

---

## 改动清单（逐项）

### 1. 头部：去掉 Blobs 依赖，换成本地存储
**原**（api.js:14-35）：
```js
let _store = null; let _storeErr = '';
try {
  const { getStore } = require('@netlify/blobs');
  const tok = process.env.NETLIFY_AUTH_TOKEN || 'nfp_...';
  _store = getStore({ name: 'jst-kv', siteID: '...', token: tok });
} catch (e) { ... }
function store() { ... }
async function kvGet(k) { ... store().get(k) ... }
async function kvPut(k, v) { ... store().set(k, ...) ... }
async function kvDel(k) { ... store().delete(k) ... }
```
**改后**：
```js
function store() { return window.LocalStore; }
async function kvGet(k) { ... store().get(k) ... }
async function kvPut(k, v) { ... store().set(k, ...) ... }
async function kvDel(k) { ... store().del(k) ... }
```
→ `LocalStore` 实现在 `www/vendor/local-store.js`，命名空间 `jstk.`，底层 localStorage + 内存兜底。

### 2. 传输层：加 `makeSignal()` 降级
`httpReq` 原来直接用 `AbortSignal.timeout(ms)`。老 Android WebView 可能没有这个方法 → 加 `makeSignal()`：
```js
function makeSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  const ctl = new AbortController();
  setTimeout(() => { try { ctl.abort(); } catch (e) {} }, ms);
  return ctl.signal;
}
```
`getSetCookie()` 的降级分支（原 api.js:63-66 解析 `set-cookie`）**已存在，保留不动**。

### 3. 删除：全团队共享登录态（api.js:302-370）
整段移除：
- `FALLBACK_COOKIE`（巨型常量）、`FALLBACK_ACCOUNT`、`FALLBACK_UID`、`FALLBACK_COID`、`FALLBACK_FROZEN_AT`
- `getFallbackSession()`
- `setSharedSession()` / `getSharedSession()`
- `publishSharedSession()`（含四重保险：cookie 完整性 / coid 一致 / apiweb 探针 / www 探针）

### 4. 删除：设备令牌与访问口令
- `pick(v)`（32 位令牌校验）
- `getPassed(tok)` / `markPassed(tok)`
- `loginApp()` / `getAppStatus()` 的真实实现
- `dispatch()` 里 `gate()` 的令牌与口令判定

替代方案：固定设备号 `LOCAL_DEVICE = 'local-device'`；`/api/app/status` 固定返回
`{ ok:true, required:false, loggedIn:true }`，**前端代码零改动**；`gate()` 只校验登录态。

### 5. 简化：`resolveSession()`
**原**：个人会话 → `gsess` 共享登录态 → `FALLBACK_COOKIE` 三级回落
**改后**：
```js
async function resolveSession(tok) {
  const own = await getSession(tok || LOCAL_DEVICE);
  if (personalUsable(own)) return Object.assign({ source: 'personal' }, own);
  return null;
}
```
`personalUsable(s)` 保留：cookie 必须同时含 `u_id` 与 `u_co_id`，否则判残缺 → 引导重登。

### 6. 删除：跨境排查专用诊断
- `/api/diag/verify-raw`（跨机房对照探针）
- `/api/diag/net`（出口 IP 自检，依赖 `api.ipify.org`）

保留 `/api/diag/sms`（短信登录留痕）与 `/api/diag/session`（会话自检）。

### 7. 调整：超时常量放宽
```js
// 原（受 Netlify 免费版 10s 硬限压榨）
const SEARCH_DEADLINE_MS = 6800;
const SEARCH_CALL_TIMEOUT_MS = 6200;

// 改后（本地直连，无平台上限）
const SEARCH_DEADLINE_MS = 45000;
const SEARCH_CALL_TIMEOUT_MS = 20000;
```
`mapLimit` / `settleByDeadline` / `LINK_CONCURRENCY = 8` / 精简后的 `QUERY_FLDS` **全部原样保留**。

### 8. 替换：`exports.handler` → `window.JstApi`
**原**（api.js:1225-1244）：Netlify 函数入口（拼 URL、解析 body、取 device、OPTIONS、JSON.stringify）
**改后**：
```js
window.JstApi = {
  dispatch: dispatch,
  verifyErpCookie: verifyErpCookie,
  fetchDeviceFingerprint: fetchDeviceFingerprint,
  localStore: window.LocalStore,
  device: LOCAL_DEVICE,
};
```
前端 `app.js` 的 `api()` 直接 `window.JstApi.dispatch(method, url, body, LOCAL_DEVICE)`。

### 9. 增加：日期格式化统一走 +8h
补 `fmtDayCN(ts)` 与 `fmtTimeCN(ts)`（都用 `+8h` 后取 `getUTC*`），
`apiPurchaseList` 的 `CN = 8*3600*1000` 修正逻辑原样保留。

### 10. 逻辑重写（因共享态移除而必须调整）
| 函数 | 调整 |
|---|---|
| `bindCookie()` | 校验通过后**只写本机**，不再 `publishSharedSession`；改用 `verifyErpCookie` 做真实校验 |
| `loginBySms()` | 保留 cookie 合并逻辑；返回 `shared:false, local:true`；不再广播 |
| `getStatus()` | 去掉 `fallback` / `shared` 分支，只反映本机个人会话 |
| `getGlobalStatus()` | 固定返回 `{ enabled:false, source:'local-only', reason:'APP_LOCAL_ONLY' }` |
| `syncInventory()` | 原样，但历史记录用 `fmtTimeCN` 打时间戳 |

### 11. 明确不动（原样保留）
- `LOGIN_UA` / `loginHeaders` / `loginHttpPost`
- `REAL_JD`、`padTs13` / `randHex32` / `vdEncrypt` / `genVd`
- `parseCookieIds` / `getCookieVal` / `cookieAccountName`
- `J` 端点工厂（apiweb / api / www / pf.erp321.com 全套）
- `QUERY_FLDS`、`shell` / `idsWrap` / `syncData` / `fsData`
- `apiGetSkuPageList` / `apiGetShops` / `apiOpSetting` / `apiSyncLock` / `apiForceEnable` / `apiForceDisable`
- `purchaseForm` / `apiPurchaseList` / `apiPurchaseDetail`
- `extractRemarkCodes` / `extractCodeCandidates` / `computeShopIds` / `collectShopIdsForResult` / `loadShopCtx`
- `searchInventory` / `syncInventory` / `forceSyncOpen` / `forceSyncClose`
- `smsGet` / `smsSet` / `diagPush` / `diagList`
- `getUserData` / `getShopMap` / `rememberShopsForItem` / `getDeviceHistory` / `addDeviceHistory` / `clearDeviceHistory`

---

## 自检

```bash
cd E:\WorkBuddySpaces\聚水潭库存App
node 参考/selfcheck.cjs
```
会检查：
- 三个 JS 文件语法（`vm.Script`）
- api-core 是否清除全部平台专有引用（已排除注释行）
- 关键逻辑（`LOGIN_UA` / `vdEncrypt` / `genVd` / `REAL_JD` / `verifyErpCookie` / `mapLimit` / `settleByDeadline`）是否保留
- 验证请求体是否**未**携带 `suffix`
- `app.js` 是否已切到本地 dispatch、是否还有网络调用残留
- `index.html` 脚本加载顺序

输出写到 `参考/_selfcheck.txt`，退出码 0 = 全过。

**当前状态：全部通过（2026-09-15）**

---

## 以后同步线上改动的步骤

1. 把新版 `api.js` 拷成 `参考/api-src.js`（不再放 `www/vendor/`，避免打进 APK）
2. 按上面 1~11 条逐项施加改动（改动都不大，主要是"删"）
3. `node 参考/selfcheck.cjs` 必须全过
4. 真机跑一遍 `构建说明.md` 第六节验证清单

---

# 构建排错手册（2026-09-15 实战踩坑实录）

> 首次构建全程踩了 3 个坑，每一个都会让构建直接失败。记在这里，下次别再踩。

## 标准构建命令（复制即用）

```powershell
# ① 注入工具链环境（WorkBuddy 进程持有开机时的旧环境快照，不注入会报"找不到命令"）
$env:JAVA_HOME     = "E:\dev\jdk-17"
$env:ANDROID_HOME  = "E:\dev\AndroidSdk"
$env:ANDROID_SDK_ROOT = "E:\dev\AndroidSdk"
$env:Path = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\platform-tools;$env:ANDROID_HOME\cmdline-tools\latest\bin;$env:ANDROID_HOME\build-tools\34.0.0;" + $env:Path

# ② ★ 必须清代理，否则 Gradle 下依赖必挂 TLS 错误
$env:HTTP_PROXY = ""; $env:HTTPS_PROXY = ""; $env:http_proxy = ""; $env:https_proxy = ""

# ③ 同步前端 → 构建
Set-Location "E:\WorkBuddySpaces\聚水潭库存App"
npx cap sync android
Set-Location android
.\gradlew.bat assembleDebug --no-daemon
```

产物：`android\app\build\outputs\apk\debug\app-debug.apk`

---

## 坑 1（最坑，卡了 3 轮）：TLS `bad_record_mac Tag mismatch!`

**现象**：Gradle 拉任何依赖都失败
```
javax.net.ssl.SSLException: (bad_record_mac) Tag mismatch!
Caused by: javax.crypto.AEADBadTagException: Tag mismatch!
```
阿里云镜像、腾讯云镜像、官方源**全都挂** —— 很容易误判成"镜像不可用"。

**真凶**：不是 Clash，是 **WorkBuddy 自己的沙箱代理**。
```
HTTP_PROXY  = http://127.0.0.1:64879
HTTPS_PROXY = http://127.0.0.1:64879
```
占用进程：`E:\work\WorkBuddy\resources\app.asar.unpacked\cli\vendor\sandbox\5.5.5\sandbox-cli.exe`
（WorkBuddy 为了让命令能联网而注入的，但它对大文件 TLS 传输支持不好。）

**确诊方法**：
```powershell
Test-NetConnection -ComputerName 127.0.0.1 -Port 64879 -InformationLevel Quiet
Get-NetTCPConnection -LocalPort 64879 -State Listen | ForEach-Object { Get-Process -Id $_.OwningProcess }
Invoke-WebRequest -Uri "https://maven.aliyun.com/..." -Proxy $null   # 直连测试
```
实测：清空代理变量后直连阿里云 → **HTTP 200 / 11789 B**，完全正常。

**解法**：构建前清空这 4 个环境变量。
```powershell
$env:HTTP_PROXY=""; $env:HTTPS_PROXY=""; $env:http_proxy=""; $env:https_proxy=""
```
> ⚠️ 加 `-Dhttp.proxyHost= -Dhttps.proxyHost=` 命令行参数**无效**，必须清环境变量本身。

**附带教训**：Gradle 本体那 150 MB，用**腾讯云镜像会挂、换回官方源反而成功** —— 同一个代理是间歇性抽风的。别因为一次失败就断定某个源不可用。

---

## 坑 2：项目路径含中文，AGP 拒绝构建

**现象**：
```
A problem occurred evaluating project ':app'.
> Failed to apply plugin 'com.android.internal.application'.
   > Your project path contains non-ASCII characters. This will most likely cause the build to fail on Windows.
```

**解法**：`android/gradle.properties` 加一行
```properties
android.overridePathCheck=true
```
实测 Windows 11 + JDK 17 + AGP 8.2.1 下，中文路径（`聚水潭库存App`）**完全可正常构建**。
只是 AGP 的保守检查，关掉即可，**不必把项目搬到纯英文目录**。

---

## 坑 3：`gradle.properties` 键重复

手改配置时不小心写了两行 `org.gradle.jvmargs`。Gradle 不报错但行为不可预期。
**习惯**：改完 `gradle.properties` 回读一遍确认。

---

## 环境变量"找不到命令"的真相

用户已把环境变量配进注册表（`HKCU:\Environment`）：
```
JAVA_HOME = E:\dev\jdk-17
ANDROID_HOME = E:\dev\AndroidSdk
ANDROID_SDK_ROOT = E:\dev\AndroidSdk
Path += %JAVA_HOME%\bin; %ANDROID_HOME%\platform-tools; ...\cmdline-tools\latest\bin; ...\build-tools\34.0.0
```

但**在 WorkBuddy 里跑 `java` / `adb` 仍报"找不到命令"** —— 因为 WorkBuddy 进程持有**开机时的旧环境快照**，环境变量只对新进程生效。

**这不是配置错，也不用重启电脑。** 每条命令开头显式注入那几个变量即可（见上面的"标准构建命令"）。

想验证注册表里的配置对不对：
```powershell
(Get-Item "HKCU:\Environment").GetValue("JAVA_HOME", "", "DoNotExpandEnvironmentNames")
```

---

## 已验证的完整构建记录

| 阶段 | 结果 |
|---|---|
| `npm install` | up to date（`@capacitor/core` / `cli` / `android` 三件套就位） |
| `npx cap add android` | android 平台生成成功 |
| Gradle 本体下载 | 150 MB，官方源，约 7 分钟 |
| 首次 `assembleDebug` | **BUILD SUCCESSFUL in 1m 34s** |
| 增量 `assembleDebug` | **BUILD SUCCESSFUL in 17s** |
| 产物 | `app-debug.apk`，**3.53 MB**（首次构建 3.55 MB，移出 `api-src.js` 后略瘦） |

**应用名**：聚水潭库存　**包名**：`com.jst.stockapp`

### APK 内容核验（解包确认过，不是空壳）
```
assets/public/index.html            5,856 B
assets/public/app.js               31,674 B
assets/public/vendor/api-core.js   48,448 B   ← 内嵌后端内核
assets/public/vendor/local-store.js 2,335 B
assets/public/app.css              14,764 B
assets/capacitor.config.json          304 B
```
`capacitor.config.json` 确认含：
```json
"server": { "androidScheme": "https",
            "allowNavigation": ["*.erp321.com", "gias.jd.com"] }
```
**这是"本机直连"能成立的配置基础。**

---

## 图标生成

```powershell
C:\Users\00\.workbuddy\binaries\python\envs\default\Scripts\python.exe 参考\make-icons.py
```
源 `www/icon.svg`（橙色底 + 白色包裹）→ 生成 20 个文件：
5 档密度 × (`ic_launcher` / `ic_launcher_round` / `ic_launcher_foreground` / `ic_launcher_background`)

自适应图标按 108dp 规范：前景图形缩到中心 60% 安全区，避免被系统裁掉。

---

## 改前端后必须做的事

```powershell
npx cap sync android      # 把 www/ 重新拷进安卓工程
.\gradlew.bat assembleDebug --no-daemon
```
**改了 `www/` 里的任何文件，不 sync 就不会进 APK。**
