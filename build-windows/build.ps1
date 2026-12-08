#requires -Version 5.1
<#
.SYNOPSIS
  铁子（桌面端）Windows 一键构建脚本。

.DESCRIPTION
  流程：前置检查（缺 Node/Rust/MSVC 时自动下载安装最新版） -> 安全门（cargo check + cargo test + 前端 tsc/vitest，不过就停）
        -> 调 src-desktop 既有的 scripts/build-release.mjs 出 NSIS 安装包。

  安全门是硬性的：任何一项测试不过，脚本直接停，不会出包。
  这是自托管版的约定（成品不连作者服务器、不带自动更新，靠本地测试兜底）。

.PARAMETER Channel
  发布通道：stable（默认，版本 1.0.0）或 beta（1.0.0-rc.2）。版本号在
  src-desktop/versions.json 里维护，一般不用改。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\build.ps1
  powershell -ExecutionPolicy Bypass -File .\build.ps1 -Channel beta
#>
[CmdletBinding()]
param(
  [ValidateSet('stable', 'beta')]
  [string]$Channel = 'stable'
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

function Info([string]$Msg) { Write-Host "[build] $Msg" -ForegroundColor Cyan }
function Ok([string]$Msg)   { Write-Host "[ ok ] $Msg" -ForegroundColor Green }
function Warn([string]$Msg) { Write-Host "[warn] $Msg" -ForegroundColor Yellow }

function Pause-End {
  # 窗口停住等用户看完错误再关（双击运行时 PowerShell 窗口默认一闪而过）
  try { Read-Host '看完后按回车键关闭窗口' | Out-Null } catch { }
}

function Fail([string]$Msg) {
  Write-Host ""
  Write-Host "[fail] $Msg" -ForegroundColor Red
  try {
    $logPath = Join-Path $PSScriptRoot 'build-error.log'
    "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Msg | Add-Content -Path $logPath -Encoding UTF8
    Write-Host "（这条错误已存到 $logPath，发给 Kai 就能对着修）" -ForegroundColor Yellow
  } catch { }
  Pause-End
  exit 1
}

# 任何没被 Fail 接住的异常也一样：显示出来并停住，不许一闪而过
trap {
  Write-Host ""
  Write-Host "[fail] 未预期的错误：$($_.Exception.Message)" -ForegroundColor Red
  try {
    $logPath = Join-Path $PSScriptRoot 'build-error.log'
    "[{0}] 未预期错误：{1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $_.Exception.Message | Add-Content -Path $logPath -Encoding UTF8
    Write-Host "（已存到 $logPath）" -ForegroundColor Yellow
  } catch { }
  Pause-End
  exit 1
}

function Invoke-Native([string]$File, [string[]]$ArgList, [string]$What) {
  Info $What
  & $File @ArgList
  if ($LASTEXITCODE -ne 0) {
    Fail "$What 失败（退出码 $LASTEXITCODE）。先修好上面这一步，再重新跑脚本；安全门不过不出包。"
  }
}

# ---------------------------------------------------------------- 定位源码
$SelfHostRoot = Split-Path -Parent $PSScriptRoot
$DesktopDir   = Join-Path $SelfHostRoot 'src-desktop'
if (-not (Test-Path (Join-Path $DesktopDir 'src-tauri\Cargo.toml'))) {
  Fail "没找到桌面端源码：$DesktopDir（build-windows 必须放在 tiez-selfhost 目录下，与 src-desktop 同级）"
}
Info "源码目录：$DesktopDir"
Info "发布通道：$Channel"

# ---------------------------------------------------------------- 自动装环境用的工具函数
$DepsDir = Join-Path $env:TEMP 'tiezi-deps'
if (-not (Test-Path $DepsDir)) { New-Item -ItemType Directory -Force -Path $DepsDir | Out-Null }

function Refresh-Path {
  $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $user = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = "$machine;$user;$env:USERPROFILE\.cargo\bin;C:\Program Files\nodejs"
  $nodeZipDir = Get-ChildItem -Path $DepsDir -Directory -Filter 'node-v*' -ErrorAction SilentlyContinue |
    Sort-Object Name -Descending | Select-Object -First 1
  if ($nodeZipDir) { $env:Path += ";$($nodeZipDir.FullName)" }
}

function Save-Download([string]$Url, [string]$OutFile, [string]$What) {
  Info "下载 $What ：$Url"
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing
  } catch {
    Fail "下载 $What 失败：$($_.Exception.Message)。检查网络后重跑脚本；已装好的不会重复装。"
  }
  Ok "$What 下载完成"
}

function Install-Node {
  Info '自动安装 Node.js（最新 22 LTS，免安装版，不走 MSI、不需要管理员）……'
  $version = $null
  try {
    $index = Invoke-RestMethod 'https://nodejs.org/dist/index.json' -UseBasicParsing
    $hit = $index | Where-Object { $_.version -like 'v22.*' -and $_.lts } | Select-Object -First 1
    if ($hit) { $version = $hit.version }
  } catch { }
  if (-not $version) { $version = 'v22.14.0' }
  $nodeDir = Join-Path $DepsDir "node-$version-win-x64"
  if (-not (Test-Path (Join-Path $nodeDir 'node.exe'))) {
    $zip = Join-Path $DepsDir "node-$version-win-x64.zip"
    Save-Download "https://nodejs.org/dist/$version/node-$version-win-x64.zip" $zip "Node.js $version 压缩包"
    Expand-Archive -Path $zip -DestinationPath $DepsDir -Force
  }
  if (-not (Test-Path (Join-Path $nodeDir 'node.exe'))) {
    Fail "Node.js 解压后没找到 node.exe（$nodeDir）。手动装：https://nodejs.org 下载 22 LTS 装完后重跑。"
  }
  # 本次会话立即生效 + 写进用户 PATH，以后新开窗口也能用
  if ($env:Path -notlike "*$nodeDir*") { $env:Path = "$nodeDir;$env:Path" }
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if ($userPath -notlike "*$nodeDir*") {
    [Environment]::SetEnvironmentVariable('Path', "$nodeDir;$userPath", 'User')
  }
  Ok "Node.js $version 已就绪（免安装版，目录 $nodeDir）"
}

function Install-Rust {
  Info '自动安装 Rust 工具链（rustup，MSVC 变体）……'
  $exe = Join-Path $DepsDir 'rustup-init.exe'
  Save-Download 'https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe' $exe 'rustup 安装器'
  & $exe -y --default-toolchain stable-x86_64-pc-windows-msvc --profile default
  if ($LASTEXITCODE -ne 0) { Fail "rustup 安装失败（退出码 $LASTEXITCODE）。手动装：https://rustup.rs 后重跑。" }
  Refresh-Path
}

function Install-VsBuildTools {
  Info '自动安装 MSVC C++ 构建工具（几个 GB，耗时较久，请别关窗口）……'
  $exe = Join-Path $DepsDir 'vs_BuildTools.exe'
  Save-Download 'https://aka.ms/vs/17/release/vs_BuildTools.exe' $exe 'VS Build Tools 安装器'
  Info '静默安装中（若弹出 UAC 授权框，点「是」；安装时没有进度窗口，耐心等它跑完）……'
  $vsArgs = @('--quiet', '--wait', '--norestart', '--nocache', '--add', 'Microsoft.VisualStudio.Workload.VCTools', '--includeRecommended')
  $p = Start-Process $exe -ArgumentList $vsArgs -Wait -PassThru
  if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) {
    Fail "VS Build Tools 安装失败（退出码 $($p.ExitCode)）。安装器已下好在 $DepsDir\vs_BuildTools.exe，双击它勾选「使用 C++ 的桌面开发」装完后重跑。"
  }
  Refresh-Path
}

# ---------------------------------------------------------------- 前置检查（缺啥自动装啥）
Refresh-Path

# Node.js >= 18（装最新 22 LTS）
$nodeOk = $false
if (Get-Command node -ErrorAction SilentlyContinue) {
  $nodeVer = (& node --version).Trim().TrimStart('v')
  if ([int]($nodeVer.Split('.')[0]) -ge 18) {
    $nodeOk = $true
    Ok "Node.js $nodeVer"
  } else {
    Warn "Node.js 版本太低（当前 $nodeVer，需要 >= 18），自动改装最新 22 LTS。"
  }
}
if (-not $nodeOk) {
  Install-Node
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Fail 'Node.js 装完仍找不到 node 命令。关掉本窗口、重开 PowerShell 再跑一次脚本。'
  }
  $nodeVer = (& node --version).Trim().TrimStart('v')
  Ok "Node.js $nodeVer（刚装好）"
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  Fail 'npm 未找到（应随 Node.js 一起装）。重开 PowerShell 再跑；还不行就手动重装 Node.js。'
}

# Rust 工具链（必须是 MSVC 变体）
if (-not (Get-Command rustc -ErrorAction SilentlyContinue) -or -not (Get-Command cargo -ErrorAction SilentlyContinue)) {
  Install-Rust
}
if (-not (Get-Command rustc -ErrorAction SilentlyContinue)) {
  Fail 'Rust 装完仍找不到 rustc。关掉本窗口、重开 PowerShell 再跑一次脚本。'
}
$rustcV = (& rustc -vV | Out-String)
if ($rustcV -match 'host:\s*(\S+)') {
  $rustHost = $Matches[1]
  if ($rustHost -notmatch 'msvc') {
    Info "Rust 默认工具链是 $rustHost，自动切换到 MSVC 变体……"
    & rustup toolchain install stable-x86_64-pc-windows-msvc
    & rustup default stable-x86_64-pc-windows-msvc
    $rustcV = (& rustc -vV | Out-String)
    if ($rustcV -match 'host:\s*(\S+)') { $rustHost = $Matches[1] }
    if ($rustHost -notmatch 'msvc') {
      Fail "Rust 工具链切换到 MSVC 变体失败（当前 $rustHost）。手动执行 rustup default stable-x86_64-pc-windows-msvc 后重跑。"
    }
  }
  Ok "Rust 工具链 $rustHost"
}

# MSVC C++ 构建工具（Tauri 编译原生依赖要用）
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
function Test-Msvc {
  if (-not (Test-Path $vswhere)) { return $false }
  $vcPath = & $vswhere -latest -products * `
    -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 `
    -property installationPath 2>$null
  return [bool]$vcPath
}
if (Test-Msvc) {
  Ok "MSVC C++ 构建工具已安装"
} else {
  Install-VsBuildTools
  if (Test-Msvc) {
    Ok "MSVC C++ 构建工具（刚装好）"
  } else {
    Fail 'MSVC 构建工具装完仍未检出。重启电脑后再跑本脚本；还不行双击 %TEMP%\tiezi-deps\vs_BuildTools.exe 手动装。'
  }
}

# WebView2 运行时（程序运行时要用；先查，缺了给官方安装器）
$webview2Found = $false
$wvKeys = @(
  'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
  'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
  'HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
)
foreach ($k in $wvKeys) {
  $pv = (Get-ItemProperty -Path $k -Name pv -ErrorAction SilentlyContinue).pv
  if ($pv -and $pv -ne '0.0.0.0') { $webview2Found = $true; break }
}
if ($webview2Found) {
  Ok "WebView2 运行时已安装"
} else {
  Warn "没查到 WebView2 运行时。装好的程序运行时需要它；多数 Win10/11 已自带。"
  Warn "若启动程序时报 WebView2 相关错误，去 https://developer.microsoft.com/microsoft-edge/webview2/ 下载 Evergreen Bootstrapper 装上即可。本次构建继续。"
}

# ---------------------------------------------------------------- 依赖
Push-Location $DesktopDir
try {
  if (-not (Test-Path (Join-Path $DesktopDir 'node_modules'))) {
    Invoke-Native 'npm' @('ci') '安装前端依赖（npm ci，第一次会久一点）'
  } else {
    Info 'node_modules 已存在，跳过 npm ci（如遇奇怪的依赖错误，删掉 node_modules 重跑）'
  }

  # -------------------------------------------------------------- 安全门
  Info '==== 安全门：全部通过才出包 ===='
  Invoke-Native 'cargo' @('check', '--locked', '--manifest-path', 'src-tauri/Cargo.toml') `
    '安全门 1/4：cargo check'
  Invoke-Native 'cargo' @('test', '--locked', '--manifest-path', 'src-tauri/Cargo.toml') `
    '安全门 2/4：cargo test（包含 E2E 加密向量测试）'
  Invoke-Native 'npx' @('tsc', '--noEmit') `
    '安全门 3/4：TypeScript 类型检查'
  Invoke-Native 'npm' @('test') `
    '安全门 4/4：前端单元测试（vitest）'
  Ok '安全门全过'

  # -------------------------------------------------------------- 构建
  # build-release.mjs 会依次跑 configure-release（写版本号）与
  # validate-release（版本一致性 + 无 updater 端点断言），再调 tauri build，
  # 结束后自动恢复被改写的版本文件。
  Invoke-Native 'node' @('scripts/build-release.mjs', 'windows', $Channel) `
    "构建安装包（build-release.mjs windows $Channel）"
} finally {
  Pop-Location
}

# ---------------------------------------------------------------- 产物
$nsisDir = Join-Path $DesktopDir 'src-tauri\target\release\bundle\nsis'
$installer = Get-ChildItem -Path $nsisDir -Filter '*.exe' -ErrorAction SilentlyContinue |
  Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $installer) {
  Fail "构建命令说成功了，但在 $nsisDir 没找到安装包，请翻上面的 tauri 输出找原因。"
}
$sizeMB = [Math]::Round($installer.Length / 1MB, 1)
$hash = (Get-FileHash -Path $installer.FullName -Algorithm SHA256).Hash
Write-Host ""
Ok '构建完成'
Write-Host "  安装包：$($installer.FullName)"
Write-Host "  大小  ：$sizeMB MB"
Write-Host "  SHA256：$hash"
Write-Host ""
Write-Host '双击安装包即可安装（当前用户安装，不需要管理员）。装完在设置里填中转地址+令牌、WebDAV 与 E2E 密钥即可使用。'
Pause-End

