@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

echo.
echo ============================================================
echo   铁子 Android APK 一键编译工具 - 自动补齐环境
echo ============================================================
echo.

rem ===== 源码 zip 路径 - 两种方式自定义 =====
rem   1) 双击运行：在下方提示处输入 zip 的完整路径
rem   2) 把 zip 文件拖到本 bat 图标上
set "ZIP="
rem 根目录 = 本脚本所在文件夹，换电脑或换位置无需改路径
for %%I in ("%~dp0.") do set "ROOT=%%~fI"
rem 构建工程固定用短路径，规避 Windows 260 字符路径限制
set "BUILD=C:\t\mobile"
set "TOOLS=%ROOT%\tools"
set "JDK=%TOOLS%\jdk17"
set "SDK=%TOOLS%\android-sdk"
set "OUT=%ROOT%\tiezi-release.apk"
set "TMP=%ROOT%\.build-src"

rem 下载源（已验证可达）
set "JDK_URL=https://api.adoptium.net/v3/binary/latest/17/ga/windows/x64/jdk/hotspot/normal/eclipse"
set "CMDLINE_URL=https://dl.google.com/android/repository/commandlinetools-win-11076708_latest.zip"
set "NODE_URL=https://nodejs.org/dist/v22.14.0/node-v22.14.0-win-x64.zip"
set "SDKMGR=%SDK%\cmdline-tools\latest\bin\sdkmanager.bat"

if not "%~1"=="" (
  set "ZIP=%~1"
) else (
  echo 请输入源码包 zip 的完整路径：
  set /p "ZIP=  路径："
)
set "ZIP=!ZIP:"=!"
if "!ZIP!"=="" (
  echo   失败：未输入源码包路径
  goto :fail
)
echo   使用源码包：!ZIP!
if not exist "%TMP%" mkdir "%TMP%"

echo [SETUP] 正在准备环境，缺失的工具将自动安装...

call :ensure_node
if errorlevel 1 goto :fail
call :ensure_jdk
if errorlevel 1 goto :fail
set "JAVA_HOME=%JDK%"
set "ANDROID_HOME=%SDK%"
set "ANDROID_SDK_ROOT=%SDK%"
set "PATH=%JDK%\bin;%SDK%\platform-tools;%PATH%"
call :ensure_sdk
if errorlevel 1 goto :fail
call :ensure_build
if errorlevel 1 goto :fail
echo   成功：环境就绪

echo [1/8] 检查源码包...
if not exist "%ZIP%" (
  echo   失败：找不到源码包 %ZIP%
  goto :fail
)
echo   成功：源码包存在

echo [2/8] 解压源码包...
tar -xf "%ZIP%" -C "%TMP%"
if not exist "%TMP%\mobile\package.json" (
  echo   失败：压缩包内找不到 mobile/package.json
  goto :fail
)
echo   成功

echo [3/8] 同步应用源码...
robocopy "%TMP%\mobile" "%BUILD%" /E /XD node_modules android .expo build /XF package-lock.json /NFL /NDL /NJH /NJS /NP
if errorlevel 8 (
  echo   失败：源码同步失败
  goto :fail
)
echo   成功

echo [4/8] 应用编译修复...
set "KT_DIR=%BUILD%\modules\tiezi-resident\android\src\main\java\tiezi\resident"
powershell -NoProfile -Command "$d='%KT_DIR%'; Get-ChildItem -LiteralPath $d -Filter *.kt | ForEach-Object { $p=$_.FullName; $t=Get-Content -LiteralPath $p -Raw -Encoding UTF8; $t=$t -replace 'package tiezii\.resident','package tiezi.resident'; [IO.File]::WriteAllText($p,$t,(New-Object Text.UTF8Encoding($false))) }"
powershell -NoProfile -Command "$d='%KT_DIR%'; $bad=Get-ChildItem -LiteralPath $d -Filter *.kt | Where-Object { (Get-Content -LiteralPath $_.FullName -Raw -Encoding UTF8) -match 'package tiezii\.resident' }; if ($bad) { exit 1 }"
if errorlevel 1 (
  echo   失败：Kotlin 包名修复失败
  goto :fail
)
echo   [1/3] Kotlin 包名 tiezii -^> tiezi
pushd "%BUILD%"
echo   正在同步依赖...
call npm install --no-audit --no-fund
node -e "require('./node_modules/babel-preset-expo/package.json')" >nul 2>&1
if errorlevel 1 (
  echo   正在安装 babel-preset-expo...
  call npm install --save-dev babel-preset-expo@~54.0.0 --no-audit --no-fund
)
popd
powershell -NoProfile -Command "$l='%BUILD%\node_modules\tiezi-resident'; $t='%BUILD%\modules\tiezi-resident'; if ((Test-Path $t) -and -not (Test-Path $l)) { New-Item -ItemType Junction -Path $l -Target $t | Out-Null }"
echo   [2/3] 依赖同步完成
powershell -NoProfile -Command "$p='%BUILD%\android\gradle.properties'; $t=Get-Content -LiteralPath $p -Raw; if ($t -match 'reactNativeArchitectures=') { $t=$t -replace 'reactNativeArchitectures=[^\r\n]*','reactNativeArchitectures=arm64-v8a' } else { $t=$t.TrimEnd()+[Environment]::NewLine+'reactNativeArchitectures=arm64-v8a'+[Environment]::NewLine }; [IO.File]::WriteAllText($p,$t)"
echo   [3/3] ABI 设为 arm64-v8a

echo [5/8] 正在运行 expo prebuild...
pushd "%BUILD%"
call npx expo prebuild --platform android
set "PRE_RC=%errorlevel%"
popd
if not "%PRE_RC%"=="0" (
  echo   失败：expo prebuild
  goto :fail
)
powershell -NoProfile -Command "$p='%BUILD%\android\gradle.properties'; $t=Get-Content -LiteralPath $p -Raw; $t=$t -replace 'reactNativeArchitectures=[^\r\n]*','reactNativeArchitectures=arm64-v8a'; [IO.File]::WriteAllText($p,$t)"
echo   成功

echo [6/8] 正在编译 release APK，需要几分钟...
pushd "%BUILD%\android"
call gradlew.bat assembleRelease --no-daemon
set "BUILD_RC=%errorlevel%"
popd
if not "%BUILD_RC%"=="0" (
  echo   失败：编译失败
  goto :fail
)
echo   成功

echo [7/8] 正在校验 APK...
set "APK=%BUILD%\android\app\build\outputs\apk\release\app-release.apk"
if not exist "%APK%" (
  echo   失败：未生成 APK
  goto :fail
)
call "%SDK%\build-tools\36.0.0\apksigner.bat" verify --print-certs "%APK%" >nul 2>&1
if errorlevel 1 (
  echo   失败：签名校验
  goto :fail
)
"%SDK%\build-tools\36.0.0\zipalign.exe" -c 4 "%APK%" >nul 2>&1
if errorlevel 1 (
  echo   失败：对齐校验
  goto :fail
)
"%SDK%\build-tools\36.0.0\aapt.exe" dump badging "%APK%" 2>nul | findstr /c:"package: name='com.selfhost.tiezi'" >nul
if errorlevel 1 (
  echo   失败：包名校验
  goto :fail
)
"%SDK%\build-tools\36.0.0\aapt.exe" dump badging "%APK%" 2>nul | findstr /c:"launchable-activity" >nul
if errorlevel 1 (
  echo   失败：启动入口校验
  goto :fail
)
echo   成功

echo [8/8] 正在交付 APK...
copy /Y "%APK%" "%OUT%" >nul
echo.
echo ============================================================
echo   完成！
for %%F in ("%OUT%") do echo   APK：%%~fF，大小 %%~zF 字节
set "SHA="
for /f "skip=1 tokens=1" %%h in ('certutil -hashfile "%OUT%" SHA256') do (
  if not defined SHA set "SHA=%%h"
)
echo   SHA256：%SHA%
echo ============================================================
echo.
echo 按任意键关闭...
pause >nul
exit /b 0

rem ==================== 子程序 ====================

:ensure_node
where node >nul 2>&1
if not errorlevel 1 exit /b 0
rem 下载前先找本机已有的 Node：tools 便携版 / WorkBuddy 内置版
for /d %%D in ("%TOOLS%\node-v*-win-x64") do if exist "%%D\node.exe" set "PATH=%%D;%PATH%"
for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do if exist "%%D\node.exe" set "PATH=%%D;%PATH%"
where node >nul 2>&1
if not errorlevel 1 exit /b 0
echo   Node.js 缺失，正在下载便携版 Node...
curl -L --retry 2 --ssl-no-revoke -o "%TOOLS%\node.zip" "%NODE_URL%"
if errorlevel 1 exit /b 1
tar -xf "%TOOLS%\node.zip" -C "%TOOLS%"
for /d %%D in ("%TOOLS%\node-v*-win-x64") do if exist "%%D\node.exe" set "PATH=%%D;%PATH%"
where node >nul 2>&1
if errorlevel 1 exit /b 1
exit /b 0

:ensure_jdk
if exist "%JDK%\bin\java.exe" exit /b 0
for /d %%D in ("%TOOLS%\jdk-17*") do if exist "%%D\bin\java.exe" set "JDK=%%D"
if exist "%JDK%\bin\java.exe" exit /b 0
echo   JDK 17 缺失，正在下载，约 180MB...
curl -L --retry 2 --ssl-no-revoke -o "%TOOLS%\jdk.zip" "%JDK_URL%"
if errorlevel 1 exit /b 1
tar -xf "%TOOLS%\jdk.zip" -C "%TOOLS%"
for /d %%D in ("%TOOLS%\jdk-17*") do if exist "%%D\bin\java.exe" set "JDK=%%D"
if not exist "%JDK%\bin\java.exe" exit /b 1
exit /b 0

:ensure_sdk
if exist "%SDK%\build-tools\36.0.0\aapt.exe" exit /b 0
if not exist "%SDK%\cmdline-tools" mkdir "%SDK%\cmdline-tools"
echo   Android SDK 缺失，正在下载命令行工具...
curl -L --retry 2 --ssl-no-revoke -o "%TOOLS%\cmdline-tools.zip" "%CMDLINE_URL%"
if errorlevel 1 exit /b 1
tar -xf "%TOOLS%\cmdline-tools.zip" -C "%SDK%\cmdline-tools"
if exist "%SDK%\cmdline-tools\cmdline-tools" move /Y "%SDK%\cmdline-tools\cmdline-tools" "%SDK%\cmdline-tools\latest" >nul 2>&1
if not exist "%SDKMGR%" exit /b 1
echo   正在接受 SDK 许可协议...
> "%TMP%\yes.txt" (for /L %%i in (1,1,40) do @echo y)
type "%TMP%\yes.txt" | call "%SDKMGR%" --sdk_root="%SDK%" --licenses >nul 2>&1
echo   正在安装 SDK 组件，需要几分钟...
call "%SDKMGR%" --sdk_root="%SDK%" "platform-tools" "platforms;android-36" "build-tools;36.0.0"
if not exist "%SDK%\build-tools\36.0.0\aapt.exe" exit /b 1
exit /b 0

:ensure_build
if exist "%BUILD%\android\gradlew.bat" exit /b 0
echo   构建工程缺失，正在初始化，首次需要几分钟...
if not exist "%TMP%\mobile\package.json" (
  tar -xf "%ZIP%" -C "%TMP%"
)
if not exist "%TMP%\mobile\package.json" exit /b 1
if not exist "%BUILD%" mkdir "%BUILD%"
robocopy "%TMP%\mobile" "%BUILD%" /E /XD node_modules android .expo build /XF package-lock.json /NFL /NDL /NJH /NJS /NP
if errorlevel 8 exit /b 1
pushd "%BUILD%"
call npm install --no-audit --no-fund
set "NPM_RC=%errorlevel%"
popd
if not "%NPM_RC%"=="0" exit /b 1
powershell -NoProfile -Command "$l='%BUILD%\node_modules\tiezi-resident'; $t='%BUILD%\modules\tiezi-resident'; if ((Test-Path $t) -and -not (Test-Path $l)) { New-Item -ItemType Junction -Path $l -Target $t | Out-Null }"
pushd "%BUILD%"
call npx expo prebuild --platform android
set "PRE_RC=%errorlevel%"
popd
if not "%PRE_RC%"=="0" exit /b 1
if not exist "%BUILD%\android\gradlew.bat" exit /b 1
exit /b 0

:fail
echo.
echo   编译失败，请看上方提示
echo 按任意键退出...
pause >nul
exit /b 1
