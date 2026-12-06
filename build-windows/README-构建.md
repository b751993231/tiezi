# 铁子桌面端 Windows 构建说明（自托管版）

在你自己的 Windows 机器上出安装包。整个过程只有一条命令，剩下的都是等。

## 你需要先装的东西（只装一次）

| 东西 | 干什么用 | 哪儿拿 |
|---|---|---|
| Node.js 22 LTS | 跑前端构建与仓库脚本 | https://nodejs.org |
| Rust（rustup，选 MSVC 变体） | 编译 Tauri 的 Rust 后端 | https://rustup.rs |
| Visual Studio Build Tools 2022，勾「使用 C++ 的桌面开发」 | 提供 MSVC 编译器与 Windows SDK | https://aka.ms/vs/17/release/vs_BuildTools.exe |
| WebView2 运行时 | 程序运行时要用（多数 Win10/11 已自带） | https://developer.microsoft.com/microsoft-edge/webview2/ |

`build.ps1` 会逐项检查：缺哪个、版本不对，它会停下来把安装方法打在屏幕上，
照着装完重跑即可，不用自己猜。

## 构建步骤

1. 把整个 `tiez-selfhost` 文件夹拷到 Windows 机器上（保持目录结构：
   `build-windows` 与 `src-desktop` 同级）。
2. 打开 PowerShell，进到 `build-windows` 目录。
3. 跑：

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\build.ps1
   ```

   - 默认出 stable 版（1.0.0）。想出 beta 版加 `-Channel beta`。
4. 脚本依次做四件事：
   - 前置检查（Node / Rust / MSVC / WebView2）；
   - 装前端依赖（第一次才跑 `npm ci`）；
   - **安全门**：`cargo check`、`cargo test`（含 E2E 加密向量测试）、
     TypeScript 类型检查、前端单元测试——任何一项不过，脚本停下不出包，
     这是自托管版的硬规矩，先修测试再构建；
   - 调仓库既有的 `scripts/build-release.mjs windows stable` 出包
     （它内部还会再验一遍版本号一致性，并断言没有配置自动更新端点）。
5. 成功后脚本会打印安装包的完整路径、大小与 SHA256。安装包在：

   ```
   src-desktop\src-tauri\target\release\bundle\nsis\*.exe
   ```

   双击即装，当前用户安装，不需要管理员权限。

## 预计耗时与空间

- 第一次：下载依赖 + 全量编译，通常 20–40 分钟（看机器与网速）。
- `src-desktop\src-tauri\target` 会长到几个 GB，磁盘留 10 GB 以上余量。
- 之后再构建是增量编译，快很多。

## 常见失败点

- **`cargo` 不是内部或外部命令**：rustup 装完没重开 PowerShell，或 PATH 没生效；
  重开一个 PowerShell 再跑。
- **Rust 是 GNU 变体**（`rustc -vV` 的 host 里带 gnu）：Tauri 要 MSVC 变体。
  执行 `rustup default stable-x86_64-pc-windows-msvc` 后重跑。
- **`link.exe` 找不到 / LNK1181**：MSVC 构建工具没装或没勾「使用 C++ 的桌面开发」；
  打开 Visual Studio Installer 补上该工作负荷。
- **安全门里 cargo test 有失败**：不要绕过。先看失败的是哪个测试；
  加密相关（e2e、encryption）测试失败说明代码被动过，停下来查原因，不要出包。
- **validate-release 报版本不一致**：`versions.json` 是版本号的唯一来源，
  `package.json` / `tauri.conf.json` / `Cargo.toml` 三处由脚本在构建时同步，
  不要手动改这三个文件里的 version。
- **杀毒软件拦截 tauri build 或生成的 exe**：把 `src-desktop` 目录加入排除项再重跑。
- **装完打不开、报 WebView2 错误**：装一下 WebView2 Evergreen Bootstrapper（见上表）。

## 装完之后

第一次打开进设置页，填三样东西就能用：

- 中转：`ws://192.168.6.2:8765` + 令牌（令牌在旁路由 `/etc/tiez-relay/env` 里，
  或扫桌面端生成的配置二维码一次导入）；
- WebDAV：飞牛的地址与账号，同步目录 `tiezi-sync`；
- E2E 密钥：生成一把，或从已有设备扫码导入（各设备必须同一把）。
