# iOS 自签安装说明（不用 Mac）

## 为什么不能在本机直接出 IPA

编 iOS 应用必须有 **Xcode + macOS**，Windows 上做不到。
所以流程拆成两段：

```
GitHub 的 macOS 机器  →  编出「未签名 IPA」
你的 Windows 电脑     →  用 Sideloadly 拿 Apple ID 签名装机
```

代码和工具都已配好，你只需要做下面几步。

---

## 一、把代码推到 GitHub（一次性）

1. 打开 github.com → New repository → 名字随意（如 `jst-stock`）→ **建议选 Public**
   （Public 仓库的 macOS 构建额度免费不限；Private 会消耗每月额度）
2. 本机执行（把地址换成你自己的）：

```powershell
cd E:\doubaowork\聚水潭库存App
git remote add origin https://github.com/<你的用户名>/jst-stock.git
git push -u origin main
```

> 仓库里没有账号密码、没有 cookie，只有代码，公开无风险。

## 二、让它编译出 IPA

1. 打开仓库页面 → **Actions** 标签 → 左侧选 `Build Unsigned IPA` → 右侧 **Run workflow**
2. 等 10~20 分钟（第一次要装 CocoaPods，慢一些）
3. 构建完成 → 点进这次运行 → 页面底部 **Artifacts** → 下载 `jst-stock-unsigned-ipa`
4. 解压得到 `jst-stock-unsigned.ipa`

以后每次改了代码，push 上去会自动重编，也可以继续手动 Run。

## 三、Windows 上自签装机

1. 装 **Sideloadly**（sideloadly.io）
2. 电脑装 **Apple Devices**（微软商店）或 iTunes —— 保证 iPhone 能被识别
3. iPhone 用数据线连电脑，解锁并「信任此电脑」
4. 打开 Sideloadly：把 IPA 拖进去，Apple ID 填你的账号 → Start
5. 手机会提示安装 → 装完后去 **设置 → 通用 → VPN与设备管理** → 信任你的开发者证书
6. 打开 App

## 四、免费 Apple ID 的硬限制（必须知道）

- **7 天过期**：到期 App 打不开，重跑一次 Sideloadly 即可（不用重新编译，IPA 存着就行）
- **最多 3 个自签 App**（每台设备）
- 首次使用要在 iPhone 上开启 **双重认证**
- 想免 7 天折腾，只能上 **Apple Developer 付费账号（$99/年）**，签名有效期 1 年

## 五、常见问题

| 现象 | 原因 / 处理 |
|---|---|
| Actions 报 `pod install` 失败 | 重跑一次；或把 workflow 里 `--repo-update` 去掉 |
| 装完闪退 | 大概率签名证书没信任 → 设置里信任开发者 |
| 提示 "Unable to install" | bundle id 冲突：Sideloadly 里改一个 Bundle ID 再签 |
| 编译报 `No such module 'Capacitor'` | `npx cap sync ios` 没跑成功，看日志里 Pods 那一步 |

## 六、改动代码后怎么重新出包

```powershell
cd E:\doubaowork\聚水潭库存App
npm run check          # 自检必须过
npm run ios:sync       # 把 www 同步进 ios 工程（本地跑，无需 Mac）
git add -A; git commit -m "改动说明"; git push
```

push 完 GitHub 会自动编译，去 Actions 下载新 IPA。