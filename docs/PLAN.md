# TieZ 自托管改造方案（2026-12-04 用户逐条定案）

源项目：github.com/jimuzhe/tiez-clipboard（桌面，Tauri+Rust，GPL-3.0）+ tiez-mobile（Expo）。
Kai 已静态审过源码：无后门/偷传，本地 AES-256-GCM 加密落盘，同步有 E2E 选项；风险在作者单点（更新服务器+签名私钥）。

## 定案

1. **桌面端**：fork 改造，功能全保留（文本/图片/文件/富文本同步、标签、搜索、收藏、AI 填自有 Key 直连、表情包、局域网传文件）。
   - 去掉作者服务器全部连接：公告 ping、自动更新端点、主题商店、帮助链接（均指向 tiez.name666.top）。
   - **主题功能整个去掉**（用户 23:34 令）：不做主题切换/商店，固定默认外观。
   - E2E 必须可用：现版对新用户隐藏 E2E 设置（有密钥才显示），改造时放开或直接写密钥进设置库。
   - 构建限制：Windows 包必须在用户 Windows 机器上编译（Tauri 无法从 Kai 的 Linux VM 出包）；Kai 出改好的源码 + 一键构建脚本。
2. **同步存储**：用户自己的 WebDAV（拟部署在飞牛 NAS），不开第三方。
3. **实时推送**：不用 MQTT（用户嫌不好用），自研小中转：设备与 NAS 上的中转保持 WebSocket 长连接，中转只转发密文、只认设备令牌，不存内容。配置只剩中转地址+令牌。离线丢消息无妨，WebDAV 按序号补齐。
4. **E2E 全程开**：格式照原文档 docs/E2E-ENCRYPTION.md（TZE1 封盒、AES-256-GCM、用途子密钥、blob 名 HMAC）。head.json 明文元信息是已知口子，接受。
5. **手机端**：自研安卓端，**功能全套**（用户 23:33 选「两端都全保留」）：同步文本/图片/文件/富文本、标签、搜索、收藏、局域网传文件等对齐桌面。
   - 随开随用：打开 App 即同步（拉电脑最新 + 推手机当前剪贴板），用完关。
   - 带「后台常驻」开关（默认关）：开后常驻服务连中转，实时收推送，通知一键复制；安卓禁止后台读写剪贴板，常驻也只能「收到+点一下复制」，磁贴一键发送。
   - 配置一次扫码完成：桌面端生成二维码，含 WebDAV 地址/账号、E2E 密钥、中转地址+令牌。

## 状态

2026-12-04 23:36 用户确认开始，并单独确认了「继续动手改这套代码」（该仓库在系统里有执行风险标记，读没问题，改/跑/编译须经此确认，已确认）。
源码工作副本：~/workspace/tiez-selfhost/src-desktop（fork 本体）、src-mobile-ref（原版手机端，仅作协议参考）。
第一阶段已完成（2026-12-04 23:44）：地图 notes/phase1-map.md、报告 notes/phase1-report.md。公告（含 Rust 侧每日 usage ping）、自动更新、作者链接/邮箱/帮助、主题商店后端全删；E2E 门控已放开（新用户可直接开）。验证：tsc 退出码 0、vitest 39 文件 202 测试全过、全仓 grep 作者域名零残留（仅保留一条清老版作者默认 MQTT 凭据的迁移 SQL）。Rust 侧未跑 cargo check（本机无 cargo，删除型改动，待 Windows 构建机兜底）。
第二阶段已完成（2026-12-04 23:56）：报告 notes/phase2-report.md。主题系统拆除：删 15 个文件、themes.ts 160→60 行、CSS 收敛到默认主题（mica/macos+dark，默认样式表逐字未动）；验证 tsc 0、vitest 38 文件 187 测试全过（差额全可解释）、contrast 实算证明默认主题明暗变量无缺失。口径：默认主题变量未搬进 base.css，保留其样式表恒加载（搬家风险不值）。
第三阶段已完成（2026-12-05）：报告 notes/phase3-report.md。协议 notes/relay-protocol.md；Go 服务端 relay/ 自测 5/5 通过、dist/ 有 amd64/arm64 成品；桌面 relay.rs 替换 mqtt_sub.rs、rumqttc 已移除、设置收敛为中转地址+令牌。本机已装 Rust 工具链真跑验证：验证副本 cargo check rc=0、cargo test 239/239（E2E 向量在内）；真实树仅剩 7 个上游存量 Linux 平台错误（macos_api 误门控等，与改造无关，Windows/macOS 原生不受影响）；e2e.rs/encryption.rs 与原版逐字未改（sha256 双核）。
第四阶段已完成（2026-12-05）：报告 notes/phase4-report.md。中转改放**旁路由**（用户改令，不放 NAS）：/usr/bin/tiez-relay + procd 服务 tiez-relay（respawn+自启），只绑 192.168.6.2:8765，令牌在 /etc/tiez-relay/env（600）；验证全过（本机 healthz 200、VM 经 tailnet WS 三态 401/401/101、stop/start 与 kill 后 respawn 恢复、Route Core 部署前后一致）。NAS 侧未部署任何东西（仅只读探查，无残留）。WebDAV：飞牛自带已开启（5005/5006 在听、PROPFIND 401），同步目录已建 /vol3/1000/tiez-sync（admin:Users 700）。
后续阶段：手机端开发 → 联调（桌面端填中转/WebDAV 配置、WebDAV URL 前缀以飞牛文件管理为准）与 Windows 构建脚本。

## 改名（2026-12-05 用户令）
程序显示名改为「铁子」，英文名 tiezi。已改：桌面 productName/窗口标题/标识 com.tiezi/exe 名 tiezi-app/三语界面文案、手机 app 名/包名 com.selfhost.tiezi/scheme tiezi/模块 tiezi-resident、两端二维码类型 tiezi-relay / tiezi-webdav。验证：桌面 tsc 0 + vitest 187/187；手机 tsc 0 + 向量/集成测试全过。
有意不改：加密格式常量（TZE1/TZL1、tiez-e2e-v1、tiez-lan-v1 等域分离标签，改了破坏已验互通）、localStorage 键名（tiez_*）、旁路由中转服务名 tiez-relay（内部名不可见）、工作区目录名。

