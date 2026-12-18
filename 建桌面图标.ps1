# 在桌面创建「Rokid 画面采集台」快捷方式
# 用法：右键本文件 → 使用 PowerShell 运行；或双击 建桌面图标.bat
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Definition
$exe  = Join-Path $root 'dist\RokidCapture.exe'
$ico  = Join-Path $root 'icon.ico'

if (-not (Test-Path $exe)) {
    Write-Host "找不到 $exe" -ForegroundColor Red
    Write-Host "请先运行 node build.js 生成 exe。" -ForegroundColor Yellow
    Read-Host "按回车退出"
    exit 1
}

$desktop = [Environment]::GetFolderPath('Desktop')
$lnkPath = Join-Path $desktop 'Rokid 画面采集台.lnk'

$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($lnkPath)
$sc.TargetPath       = $exe
$sc.WorkingDirectory = Join-Path $root 'dist'
$sc.Description      = 'Rokid 眼镜实时画面采集（60fps）'
$sc.WindowStyle      = 7          # 7 = 最小化启动，不闪黑窗口
if (Test-Path $ico) { $sc.IconLocation = $ico }
$sc.Save()

Write-Host ""
Write-Host "  桌面图标已创建：" -ForegroundColor Green
Write-Host "    $lnkPath" -ForegroundColor Gray
Write-Host ""
Write-Host "  双击即可启动，会自动打开浏览器显示眼镜画面。" -ForegroundColor Green
Write-Host "  关掉浏览器不会停止服务；要彻底停止请到任务管理器结束 RokidCapture.exe" -ForegroundColor DarkGray
Write-Host ""
Read-Host "按回车关闭"
