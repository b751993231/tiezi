# 铁子 Tiezi — 自托管剪贴板同步

把剪贴板（文字、图片、文件）在自己的电脑和手机之间同步，数据只经过自家的 NAS 和中转服务，全程端到端加密（E2E），服务器上只见密文。

## 预览

**桌面端**

<img src="docs/images/desktop-main.png" height="480" alt="桌面端主界面"> <img src="docs/images/desktop-settings.png" height="480" alt="桌面端设置"> <img src="docs/images/desktop-transfer.jpg" height="480" alt="桌面端局域网互传">

**安卓端**

<img src="docs/images/mobile-main.jpg" height="480" alt="安卓端主界面"> <img src="docs/images/mobile-settings3.jpg" height="480" alt="安卓端设置">

## 组成

- `desktop/` — 桌面端（Windows）：基于 [jimuzhe/tiez-clipboard](https://github.com/jimuzhe/tiez-clipboard) 的 fork，GPL-3.0（见 `desktop/LICENSE`）。移除了作者服务器（公告、自动更新、主题商店、用量回传），主题功能整体去掉，同步改为自家 WebDAV + 自研中转，E2E 默认全程开启。
- `mobile/` — 安卓端：自研（Expo / React Native），功能与桌面端对齐：历史、搜索、收藏、置顶、局域网互传、WebDAV 同步、中转实时推送、常驻前台服务（默认关）。配置一次扫码完成。
- `relay/` — 实时中转服务（Go）：设备保持 WebSocket 长连接，只转发 E2E 密文、只认令牌、不落盘不存内容；离线消息靠 WebDAV 按序号补齐。
- `build-windows/` — Windows 桌面端一键构建脚本（自动备齐 Node/Rust/MSVC 工具链，构建前先跑加密与同步的全部测试做安全门）。
- `docs/PLAN.md` — 改造方案与定案记录。

## 加密与同步要点

- 同步数据用主密钥 AES-256-GCM 加密（信封标记 `TZE1`），主密钥只存在于各设备本地（系统钥匙串 / 安全存储），从不上云。
- 密钥备份：口令加密的备份文件（`TZK1`：PBKDF2-HMAC-SHA256 60 万次 + AES-256-GCM）放在 WebDAV 同步目录根部，重装后凭口令恢复；另支持设备间扫码 / 粘贴互导密钥。
- WebDAV 目录按飞牛 NAS 的共享规则自动认领可写目录，标准 WebDAV 服务器行为不变。
