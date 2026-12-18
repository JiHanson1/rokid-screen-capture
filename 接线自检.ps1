param([switch]$NoWait)

$ErrorActionPreference = 'SilentlyContinue'

function Wait-Key {
    if ($NoWait) { return }
    Write-Host '  按任意键退出...' -ForegroundColor DarkGray
    [void][Console]::ReadKey($true)
}

$root = $PSScriptRoot
$adb = Join-Path $root 'bin\adb.exe'
if (-not (Test-Path $adb)) {
    $sys = (Get-Command adb -ErrorAction SilentlyContinue).Source
    if ($sys) { $adb = $sys } else { $adb = $null }
}

function Show-Line { Write-Host ('-' * 58) -ForegroundColor DarkGray }
function Show-Title($t) { Write-Host ''; Write-Host $t -ForegroundColor Cyan }

function Get-AdbList {
    param($adbPath)
    $raw = (& $adbPath devices -l 2>&1 | Out-String)
    $lines = @($raw -split "`r?`n" | Where-Object { $_ -match '^\S+\s+(device|unauthorized|offline|recovery|sideload)' })
    return @{ Raw = $raw; Lines = $lines }
}

function Get-RokidUsb {
    $hits = @(Get-PnpDevice -PresentOnly | Where-Object {
        $_.FriendlyName -match 'Rokid|RG[-_]?glasses|Android|ADB' -or
        $_.InstanceId -match 'VID_2A47|VID_18D1'
    })
    return $hits
}

Clear-Host
Write-Host ''
Write-Host '  Rokid 眼镜 · 接线自检' -ForegroundColor White
Write-Host '  判断这根线到底能不能传数据' -ForegroundColor DarkGray
Show-Line

# ---------- [1/4] adb ----------
Show-Title '[1/4] adb 工具'
if ($adb) {
    $v = (& $adb version 2>&1 | Select-Object -First 1)
    Write-Host "  路径: $adb"
    Write-Host "  版本: $v"
} else {
    Write-Host '  未找到 adb。请把本脚本放在包含 bin\adb.exe 的目录里。' -ForegroundColor Red
    Write-Host ''
    Wait-Key
    exit 1
}

# ---------- [2/4] 先看现在到底连没连 ----------
Show-Title '[2/4] 检查当前状态'
& $adb start-server 2>&1 | Out-Null

$state = Get-AdbList $adb
$usbHits = @(Get-RokidUsb)

Write-Host "  adb 设备数: $($state.Lines.Count)"
Write-Host "  USB 层眼镜相关设备: $($usbHits.Count) 个"

$needWait = $false
if ($state.Lines.Count -gt 0) {
    Write-Host ''
    Write-Host '  眼镜已经在位，不需要再插拔。' -ForegroundColor Green
    Write-Host ''
    Write-Host $state.Raw.Trim()
} elseif ($usbHits.Count -gt 0) {
    Write-Host ''
    Write-Host '  USB 层已看到眼镜，但 adb 还没认到（软件侧问题，线是通的）。' -ForegroundColor Yellow
    foreach ($d in $usbHits) {
        $pc = (Get-PnpDeviceProperty -InstanceId $d.InstanceId -KeyName 'DEVPKEY_Device_ProblemCode').Data
        $flag = ''
        if ($null -ne $pc -and $pc -ne 0) { $flag = "   <-- 驱动异常 ProblemCode=$pc" }
        Write-Host "    [$($d.Status)] $($d.FriendlyName)$flag"
    }
} else {
    $needWait = $true
}

# ---------- [3/4] 只有真的没设备才让你插线 ----------
if ($needWait) {
    $before = @{}
    Get-PnpDevice -PresentOnly | ForEach-Object { $before[$_.InstanceId] = $_.FriendlyName }
    Write-Host ''
    Write-Host "  电脑目前有 $($before.Count) 个 USB 设备，其中没有眼镜。" -ForegroundColor DarkGray
    Write-Host ''
    Write-Host '  现在把眼镜用线接到电脑上。' -ForegroundColor Yellow
    if ($NoWait) {
        Write-Host '  （自动模式，不等待按键）' -ForegroundColor DarkGray
    } else {
        Write-Host '  接好后按任意键开始检测...' -ForegroundColor Yellow
        [void][Console]::ReadKey($true)
    }

    Show-Title '[3/4] 等待系统枚举设备（最多 12 秒）'
    $found = $false
    for ($i = 1; $i -le 12; $i++) {
        Write-Host -NoNewline "  第 $i 秒 ... "
        Start-Sleep -Seconds 1
        $cur = Get-PnpDevice -PresentOnly
        $newOnes = @($cur | Where-Object { -not $before.ContainsKey($_.InstanceId) })
        if ($newOnes.Count -gt 0) {
            Write-Host '检测到新设备' -ForegroundColor Green
            $found = $true
            break
        }
        $nowAdb = Get-AdbList $adb
        if ($nowAdb.Lines.Count -gt 0) {
            Write-Host 'adb 已认到设备' -ForegroundColor Green
            $found = $true
            break
        }
        Write-Host '无变化'
    }

    if (-not $found) {
        Show-Title '[4/4] 结果'
        Show-Line
        Write-Host '  USB 层：没有检测到任何新设备' -ForegroundColor Red
        Write-Host ''
        Write-Host '  结论：电脑在硬件层看不到眼镜。' -ForegroundColor Yellow
        Write-Host '        这根线没有把数据线（D+/D-）接通，或者接口有问题。' -ForegroundColor Yellow
        Write-Host ''
        Write-Host '  按可能性排序：' -ForegroundColor White
        Write-Host '    1. 线是 3 触点充电线（只有电源，没有数据触点）'
        Write-Host '    2. 磁吸头没吸紧、有灰尘或触点氧化，擦干净重吸一次'
        Write-Host '    3. 眼镜没电或没开机，先充一会儿再试'
        Write-Host '    4. 电脑这个 USB 口有问题，换机箱后面板的 USB 口再试'
        Write-Host ''
        Write-Host '  如果确认是 5 触点线，重点查第 2 和第 4 条。' -ForegroundColor DarkGray
        Write-Host ''
        Show-Line
        Wait-Key
        exit 0
    }
} else {
    Show-Title '[3/4] 跳过插线检测'
    Write-Host '  设备已在位，直接进结论。' -ForegroundColor DarkGray
}

# ---------- [4/4] 统一诊断 ----------
Show-Title '[4/4] 结果'
Show-Line

$state = Get-AdbList $adb
$adbDevs = $state.Lines

if ($adbDevs.Count -eq 0) {
    Write-Host '  adb 认不到设备' -ForegroundColor Yellow
    Write-Host ''
    $usbNow = @(Get-RokidUsb)
    if ($usbNow.Count -gt 0) {
        Write-Host '  结论：线是好的，USB 层已经看到眼镜。' -ForegroundColor Green
        Write-Host '        问题在软件侧——手机 App 里的「眼镜 ADB 调试」没开。' -ForegroundColor Yellow
    } else {
        Write-Host '  结论：USB 层和 adb 都看不到眼镜。' -ForegroundColor Red
        Write-Host '        先解决物理层：换 5 触点线 / 重吸磁吸头 / 换 USB 口。' -ForegroundColor Yellow
    }
    Write-Host ''
    Write-Host '  做法：手机 Hi Rokid App → 连上眼镜 → 右上角齿轮「眼镜设置」' -ForegroundColor Yellow
    Write-Host '        → 下滑找「开发者」→ 打开「眼镜 ADB 调试」。' -ForegroundColor Yellow
    Write-Host '        （开关在手机 App 里，眼镜上没有，别在镜片上找。）' -ForegroundColor DarkGray
    Write-Host ''
    Show-Line
    Wait-Key
    exit 0
}

if ($state.Raw -match 'unauthorized') {
    Write-Host '  adb 状态：unauthorized（未授权）' -ForegroundColor Yellow
    Write-Host ''
    Write-Host '  结论：线是好的，数据通道已经通了。' -ForegroundColor Green
    Write-Host '        但眼镜还没授权这台电脑。' -ForegroundColor Yellow
    Write-Host '        看眼镜镜片里弹出的授权框，用镜腿触控点「允许」；' -ForegroundColor Yellow
    Write-Host '        没弹就把线拔了重插，插上后立刻戴上眼镜看镜片。' -ForegroundColor Yellow
    Write-Host ''
    Show-Line
    Wait-Key
    exit 0
}

if ($state.Raw -match 'offline') {
    Write-Host '  adb 状态：offline（服务状态乱了）' -ForegroundColor Yellow
    Write-Host ''
    Write-Host '  结论：线是好的，但 adb 服务需要重启。' -ForegroundColor Yellow
    Write-Host "        跑这条：`"$adb`" kill-server"  -ForegroundColor Yellow
    Write-Host "        再跑：  `"$adb`" devices" -ForegroundColor Yellow
    Write-Host ''
    Show-Line
    Wait-Key
    exit 0
}

# ---------- 状态 device：真机联通，做端到端验证 ----------
$serial = ($adbDevs[0] -split '\s+')[0]
$model = (& $adb -s $serial shell getprop ro.product.model 2>&1 | Out-String).Trim()
$size = (& $adb -s $serial shell wm size 2>&1 | Out-String).Trim()
$wake = (& $adb -s $serial shell dumpsys power 2>&1 | Out-String)

Write-Host '  adb 状态：device（已授权，可用）' -ForegroundColor Green
Write-Host ''
Write-Host "  序列号: $serial"
Write-Host "  型号:   $model"
Write-Host "  分辨率: $($size -replace 'Physical size: ','')"

$asleep = $wake -match 'mWakefulness=Asleep'
if ($asleep) {
    Write-Host '  屏幕状态: 休眠中（Asleep）' -ForegroundColor Yellow
} else {
    Write-Host '  屏幕状态: 已唤醒'
}

Write-Host ''
Show-Line
Write-Host '  抓一帧试试（端到端验证）...'

# 休眠就先唤醒，不然一定抓到黑屏
if ($asleep) {
    Write-Host '  屏幕在休眠，先帮你唤醒...' -ForegroundColor Yellow
    & $adb -s $serial shell input keyevent KEYCODE_WAKEUP 2>&1 | Out-Null
    Start-Sleep -Seconds 2
}

$remote = '/sdcard/_rokid_selftest.png'
$local = Join-Path $env:TEMP ('rokid_selftest_' + [guid]::NewGuid().ToString('N') + '.png')
& $adb -s $serial shell rm -f $remote 2>&1 | Out-Null
& $adb -s $serial shell screencap -p $remote 2>&1 | Out-Null
& $adb -s $serial pull $remote $local 2>&1 | Out-Null
& $adb -s $serial shell rm -f $remote 2>&1 | Out-Null

$capOk = $false
$capSize = 0
if (Test-Path $local) {
    $capSize = (Get-Item $local).Length
    $capOk = $true
}

if (-not $capOk) {
    Write-Host '  抓帧失败：拿不到截图。' -ForegroundColor Red
    Write-Host '  可能眼镜屏被系统锁住了，重启眼镜再试。' -ForegroundColor Yellow
} elseif ($capSize -lt 8000) {
    Write-Host "  抓到了，但只有 $capSize 字节（纯色画面）" -ForegroundColor Yellow
    Write-Host ''
    Write-Host '  大概率是屏幕黑着/停在待界面，不是故障。' -ForegroundColor Yellow
    Write-Host '  戴上眼镜让它亮屏，再跑一次这个脚本。' -ForegroundColor Yellow
} else {
    Write-Host "  抓帧成功：$([math]::Round($capSize/1024,1)) KB" -ForegroundColor Green
    Write-Host ''
    Write-Host '  ============================================' -ForegroundColor Green
    Write-Host '   完全通了，可以正常抓帧。' -ForegroundColor Green
    Write-Host '  ============================================' -ForegroundColor Green
    Write-Host ''
    Write-Host '  打开 RokidCapture.exe 就能看到眼镜画面。' -ForegroundColor Green
    Write-Host '  这张测试图留在这儿，你可以打开看看：' -ForegroundColor DarkGray
    Write-Host "  $local" -ForegroundColor DarkGray
}

Write-Host ''
Write-Host '  抓帧耗时正常范围 30-150ms。如果采集台预览是黑的，' -ForegroundColor DarkGray
Write-Host '  先确认眼镜屏幕醒着，再看要不要切显示层。' -ForegroundColor DarkGray

Write-Host ''
Show-Line
Wait-Key
