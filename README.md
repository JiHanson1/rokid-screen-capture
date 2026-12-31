# Rokid 画面采集台

把 Rokid Glasses（乐奇 AI 眼镜）的实时画面抓到电脑上，**60 fps 流畅预览**，支持截图和录制。

不需要装 Android SDK，不需要 root，双击 exe 就能用。

![图标](icon.png)

---

## 这解决什么问题

眼镜里看到的 HUD 内容，正常情况下没法「给别人看」——要么别人戴上眼镜，要么你在手机 App 里翻聊天记录。

这个工具把眼镜的显示层实时搬到电脑屏幕上：

- **实时预览** 60 fps（硬件解码，延迟约 1 帧）
- **一键截图** 保存 PNG，可选「单绿校色」把画面转成纯黑底
- **一键录制** 保存 MP4 / WebM
- 自动识别多个显示层（主屏 / 副屏），可手动切换
- **读取眼镜上已安装的智能体**，并支持一键卸载
- **截图/录像管理**：双击用系统默认程序打开，右键可定位到文件夹、复制路径、删除
- **可拖动布局**：左右栏宽度、右栏各区块高度都能拖，位置记在本地下次自动恢复

## 下载

不想编译的话，直接去 [Releases](https://github.com/JiHanson1/rokid-screen-capture/releases) 下载。**两个版本功能完全一样**，只是外壳不同：

| 版本 | 包大小 | 特点 |
|---|---|---|
| **桌面版** | 116 MB | **推荐**。解压双击就有独立窗口，有自己的图标和任务栏 |
| **浏览器版** | 18 MB | 省流量。界面在你系统浏览器里打开 |

两个都是**免安装便携版** —— 解压即用，不写注册表、不需要管理员权限，删的时候直接删文件夹就行。

> 差的 98 MB 是 Chromium 引擎（桌面版那个 215 MB 的 exe）。本项目自己写的代码只有 0.1 MB，占桌面版体积的 **0.04%**。想了解更多，看 [为什么这么大](#为什么桌面版这么大)。

---

## 快速开始

### 你需要的

1. **Windows 10 / 11 64 位**
2. **能传数据的磁吸线** —— 标配那根 3 触点线只能充电，必须用 **5 触点开发调试线**
3. 手机装 **Hi Rokid App**，在「眼镜设置 → 开发者」里打开 **眼镜 ADB 调试**

### 三步

1. 用 5 触点线把眼镜接到电脑，**戴上眼镜或碰一下镜腿**让它亮屏
2. 双击 `RokidCapture.exe`，浏览器会自动打开
3. 看到画面就成了

> 第一次连可能需要在眼镜镜片里点「允许」授权。用镜腿触控点。

### 连不上？

双击 **`接线自检.bat`**，它会告诉你问题在哪一层：

- 电脑物理层有没有看到设备
- 驱动是否正常
- adb 授权过没过
- 能不能成功抓一帧

---

## 为什么能跑到 60 fps

这是这个项目里唯一值得说一句的技术点。

**直觉做法**是用 `adb shell screencap` 循环抓图。但实测下来这条路有硬上限：

| 方式 | 实测帧率 | 瓶颈 |
|---|---|---|
| `screencap` 轮询 | **2.5 fps** | SurfaceFlinger 同步回读，单帧固定 ~390ms |
| `screencap` 并发 8 路 | 6–7 fps | 并且多路会重复抓到同一帧 |
| **`screenrecord` H.264 + WebCodecs** | **60 fps** | 走 MediaCodec 硬件编码器 |

`screencap` 的 390ms 是设备端固有开销，跟 USB 速度无关——在设备本地连拍 5 张，平均还是 394ms/张。眼镜只有 4 核、负载常年 1.9+，这条路救不回来。

换 `screenrecord --output-format=h264` 之后，硬件编码器一路跑满 60fps，码流只有 **~100 kbps**（480×640），USB 完全吃得下。

### 架构

```
眼镜 MediaCodec 硬编 (60fps, H.264 Annex-B)
        ↓ adb exec-out
    服务端 Node 转发字节流（不转码、不落盘）
        ↓ HTTP chunked
浏览器 WebCodecs VideoDecoder 硬解 → canvas
```

服务端只做透传，一个字节都不解析编码内容，所以延迟极低、CPU 占用极小。

### 四个必须踩的坑

代码里都留了注释，这里列出来免得别人重复踩：

**1. codec 字符串要跳过 NAL 头**

`avc1.PPCCLL` 里的 PP 是 `profile_idc`。但 SPS 的 NAL 单元第一个字节是 **NAL 头**（`0x67`），不是 profile。直接取 `payload[0]` 会拼出 `avc1.676400`，Chrome 报 `Unknown or ambiguous codec name`。

正确是 `payload[1]`、`payload[2]`、`payload[3]` → `avc1.64001f`。

**2. 中途接入的观看端拿不到 SPS/PPS**

`screenrecord` 只在编码器启动那一刻发一次参数集，之后再也不发。第二个打开网页的人（包括刷新页面的人）永远等不到配置，画面全黑、canvas 尺寸停在默认 300×150。

解法是把 `SPS + PPS + 第一个 IDR 之前`这段前缀缓存下来，每个新客户端接入时先补发。

**3. 眼镜 20 秒不操作就休眠**

`settings get system screen_off_timeout` 返回 `20000`。一休眠，`screenrecord` 立刻只吐 SPS/PPS 不吐帧——表现就是「流断了」，但进程还活着，特别容易误判。

解法：有人在看流时 `svc power stayon true`，没人看了还原原值。

**4. pkg 的 exe 自重启必须把 argv[1] 带回去**

隐藏黑窗口的做法是「用 `detached` 重新拉起自己一份，然后父进程退出」。但 pkg 打的 exe 不是「exe 就是程序」，而是「exe 里挂着快照，bootloader 按 `argv[1]` 找入口脚本」。

所以 `spawn(process.execPath, [])` 传空参数，`argv[1]` 就是 `undefined`，bootloader 在 `_resolveFilename` 里对 undefined 调 `startsWith`，直接抛 `TypeError` 然后 `code=1` 静默退出——用户看到的就是「双击了，没反应」。

正确做法是把 `process.argv.slice(1)` 原样传回去（也就是 `C:\snapshot\...\server.js`）。这个 bug 只在「exe 自己拉自己」时出现，用 `node` 去 spawn 同一个 exe 完全正常，所以极难定位；建议始终把子进程的 stdout/stderr 落到文件里。

**5. 「`screenrecord` 全局只能跑一个实例」——这是个错的前提，v2.1.3 已推翻**

早期代码里写过这条前提，据此在进录制前先 `stopLive()` 掐掉预览流给它「让路」。结果是：实时流一断，预览退回 `screencap` 轮询（单帧 350~465ms，约 2fps），用户看到的现象是「点录制，画面就定住」。

本机实测证明这个前提**不成立**：同时起两个 `screenrecord` 稳定共存 15 秒以上，实时流 12 秒收到 317,088 字节持续增长，录制同时写出 417,395 字节 mp4，两边 stderr 全空。历史日志里两者还并行跑过 122 秒。

所以现在是**并行**的：录制期间实时流照常 60fps，互不干扰。教训是「注释不是证据」——代码里写得越恳切的假设，越可能是上一次误判留下的，先实测再用。

**6. 「单绿校色」在实时流和录制里是两套完全不同的实现**

「单绿」是把每个像素按亮度重映射成纯绿（`R=0, G=min(255, (0.299R+0.587G+0.114B)*1.06), B=0`）。

**实时流**必须在前端做：它走 H.264 硬解，**解码发生在浏览器 WebCodecs 里**，服务端拿到的是压缩字节流，根本没有像素可以改。而且不能用 `ctx.filter = 'sepia(1) hue-rotate(65deg) saturate(6)'` 这类滤镜链——它只是「看起来绿」，sepia 会残留红蓝分量，再被 saturate 放大，取色能测到 `B > 0`。正解是页面里内置一条 SVG `feColorMatrix`，系数直接照抄后端算法，`ctx.filter = 'url(#monoGreen)'`：

```
0     0     0     0 0
0.317 0.622 0.121 0 0
0     0     0     0 0
0     0     0     1 0
```

GPU 合成、零 JS 开销，来回开关也不会因二次转换而越来越暗。

**录制**前端完全碰不到：录制走眼镜端 `screenrecord`，直接扒屏幕原始帧硬件编码，整条链路不经过浏览器，CSS 滤镜照不到。所以录完拉回 mp4 后，再用 `bin/ffmpeg.exe` 跑一遍 `colorchannelmixer` 补上：

```
colorchannelmixer=rr=0:rg=0:rb=0:ra=0:
                  gr=0.317:gg=0.622:gb=0.121:ga=0:
                  br=0:bg=0:bb=0:ba=0:
                  ar=0:ag=0:ab=0:aa=1
```

三处系数（`GREEN_LUMA` 常量 / SVG 滤镜 / ffmpeg 参数字符串）**必须完全一致**，改一处就得同步另两处，否则又会出「预览绿、截图绿、录像彩色」的错位。

输出固定 `-pix_fmt yuv420p`：`yuv444p` 数字更漂亮（残留像素更少），但会编成 `High 4:4:4 Predictive`，微信和多数手机播放器打不开，兼容性优先不能用。ffmpeg 找不到时不静默——日志写 warn，前端徽标显示「单绿转换失败」，视频保持原色。

**7. 后台标签页里 CSS 动画会被节流**

右键菜单的入场动画写成 `opacity: 0 → 1`，在前台看很正常。但在**后台/非活动标签页里浏览器会节流 CSS 动画、根本不推进**，菜单就永远停在 `opacity: 0`——DOM 在、`getBoundingClientRect()` 有值、能取到所有按钮，就是肉眼看不见，极难排查。

解法：入场动画只用 `transform` 位移，不用透明度。最坏情况也只是位置差几像素，不会整块消失。

---

## 为什么桌面版这么大

解压后 260 MB，看着吓人，但拆开看就很清楚：

| 项目 | 体积 | 谁写的 |
|---|---|---|
| `RokidCapture.exe` | **215 MB** | Electron 引擎本体（Chromium + V8 + Node） |
| `icudtl.dat` | 10.4 MB | Unicode 字符表 |
| `libGLESv2.dll` | 7.7 MB | 图形渲染 |
| `resources.pak` | 6.9 MB | Chromium 自带界面资源 |
| 其他运行时 | 12.9 MB | ffmpeg / d3dcompiler / vulkan 等 |
| `adb.exe` | 6.6 MB | 随包带，让你不用装 SDK |
| `bin/ffmpeg.exe` | **79 MB**（压后 28 MB） | 录制后转单绿用，省得你另装 |
| **本项目代码（3884 行）** | **0.1 MB** | 占比 **0.04%** |

自写代码只占万分之四，剩下全是运行时。这是 Electron 路线的固定成本，VSCode、Discord、Slack 都是同一个原因，不是这个项目写臃肿了。

**所以给了两个版本**：不在乎体积就用桌面版（体验好）；只想省流量就用浏览器版（18 MB，界面在系统浏览器里开）。

已经能删的都删了：`LICENSES.chromium.html`（20 MB 许可证全文）、`vk_swiftshader`（软件渲染兜底）、多余语言包（只留中英四种）。剩下那 215 MB 的 exe 是引擎本体，砍不动。

想再小就得换技术路线：Tauri（Rust + 系统 WebView2）能到 ~8 MB，但要重写外壳，且依赖系统装有 WebView2。

---

## 从源码跑

```bash
npm install
node server.js
```

需要 Node 18+。

### 打 exe

```bash
node build.js
```

产物在 `dist/RokidCapture.exe`。把 `exe` 和 `bin/` 目录放在一起分发（`bin/` 里是 adb，别人不用另装 SDK）。

### 环境变量

| 变量 | 作用 |
|---|---|
| `PORT` | 指定端口，默认 7788，占用时自动往后找 |
| `NO_BROWSER=1` | 不自动开浏览器 |
| `RK_BITRATE` | 码率，默认 4000000 |
| `RK_SHOW_CONSOLE=1` | 打包版保留控制台窗口（排查问题用） |
| `ROKID_MOCK=1` | 模拟模式，没眼镜也能看界面 |

---

## 分辨率与显示层

眼镜是 **480×640** 竖屏。程序启动时会探测所有显示层，默认选主屏。

如果画面是黑的但设备已连接：

1. 先确认眼镜亮屏（碰镜腿）
2. 侧栏试试切换到 `displayId 0` 之类别的显示层
3. 有些 HUD 内容在副屏合成，主屏可能只有背景

---

## 已知限制

- **仅 Windows**。exe 是 `node18-win-x64` 打的。Mac 用户得装 Node 跑源码版。
- **摄像头透视没做**。抓到的是显示层，不是摄像头原图。
- **录制时长受 Android 限制**。`screenrecord` 单次上限 180 秒，程序会自动续接，但续接点可能有一帧接缝。
- **不同固件可能不一样**。我是按手上这台 `RG-glasses` 调的，别的批次如果有差异，`接线自检.bat` 的输出能帮你定位。

---

## 目录结构

```
├─ server.js              HTTP 服务 + adb 调度 + H.264 流转发
├─ main.js                Electron 外壳（打包版窗口 + 菜单）
├─ public/index.html      前端（WebCodecs 硬解、截图、录制、智能体管理）
├─ build.js               内联 HTML + pkg 打包
├─ bin/                   adb 及依赖 DLL，还有转单绿用的 ffmpeg
├─ 接线自检.bat / .ps1    连不上时的一键诊断
├─ 建桌面图标.ps1         在桌面创建快捷方式
└─ 使用说明-给收到的人看.md  给非技术用户的说明
```

---

## License

MIT
