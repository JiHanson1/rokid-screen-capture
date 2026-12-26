/**
 * Rokid 画面采集台 —— Electron 桌面版入口
 *
 * 为什么有这个文件：
 *   之前用 pkg 打的是「控制台程序 + 默认浏览器」的组合，壳是 exe，脸还是网页。
 *   这个文件把后端当成内嵌服务，用 Electron 的 BrowserWindow 当窗口，
 *   双击后出现的就是应用自己的窗口：没有地址栏、没有标签页、没有黑窗口。
 *
 * 目录约定（安装后）：
 *   RokidCapture.exe           ← electron.exe 改名
 *   resources\app\             ← 本文件 + server.js + public\ + bin\
 *   bin\adb.exe                ← 放在 app 里一起打，也可以放在 exe 同级
 *   captures\  logs\           ← 运行时生成，写在 exe 同级
 */
const { app, BrowserWindow, Menu, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');

/* ---------------- 环境说明 ----------------
 * 如果 ELECTRON_RUN_AS_NODE=1 被继承进来，Electron 会退化成纯 Node，
 * BrowserWindow 根本不会创建，进程起来一会儿就静默退出。
 * 这个变量只会在「从别的 Electron 应用/终端里启动本程序」时出现，
 * 用户双击 exe 时环境是干净的（已确认用户级/机器级都没设置），
 * 所以这里不做「自重启清理」—— 那条路在实测中会导致进程直接消失，
 * 反而更糟。只在能记录的时候留一行线索，方便以后排障。
 */
if (process.env.ELECTRON_RUN_AS_NODE === '1') {
  try {
    const p = require('path');
    const fsMod = require('fs');
    const dir = p.join(p.dirname(process.execPath), 'logs');
    fsMod.mkdirSync(dir, { recursive: true });
    fsMod.appendFileSync(
      p.join(dir, '启动日志.txt'),
      `${new Date().toLocaleString()} [fatal] 检测到 ELECTRON_RUN_AS_NODE=1，` +
      `Electron 会退化为纯 Node 模式，窗口无法创建。\n` +
      `  解法：从资源管理器双击 RokidCapture.exe，不要从 Electron 应用/终端里启动。\r\n`,
      'utf8'
    );
  } catch (_) {}
}

/* 后端目录：打包后在 resources\app，开发时就是当前目录 */
const APP_ROOT = __dirname;
const EXE_DIR = path.dirname(process.execPath);

/* 开发时（electron .）取当前目录，打包后取 exe 同级 —— 用户要能在那儿找到 captures */
const DATA_DIR = app.isPackaged ? EXE_DIR : APP_ROOT;

/* 启动期日志。Electron 在 Windows 上不往 stdout 输出，出问题完全看不到，
 * 所以从第一行起就写到文件，排障时直接看它。 */
const BOOT_LOG = path.join(DATA_DIR, 'logs', '启动日志.txt');
function bootLog(msg) {
  try {
    fs.mkdirSync(path.dirname(BOOT_LOG), { recursive: true });
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const ts = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
               `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
    fs.appendFileSync(BOOT_LOG, `${ts} ${msg}\r\n`, 'utf8');
  } catch (_) {}
}
bootLog(`=== 启动 atom=${process.versions.electron} appRoot=${APP_ROOT} exeDir=${EXE_DIR} packed=${app.isPackaged}`);

process.on('uncaughtException', (e) => {
  bootLog('uncaughtException: ' + (e && e.stack ? e.stack : String(e)));
});
process.on('unhandledRejection', (e) => {
  bootLog('unhandledRejection: ' + (e && e.stack ? e.stack : String(e)));
});

/* 把后端需要的环境变量先摆好，再 require，避免它自己去拉浏览器/隐藏重启 */
process.env.RK_EMBED = '1';          // 告诉 server.js：有窗口宿主，别开浏览器
process.env.NO_BROWSER = '1';
if (!process.env.PORT) process.env.PORT = '7788';

let win = null;
let backend = null;

/* 单实例：重复双击时把已有窗口拉到前面，而不是再开一份抢 adb */
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

function createWindow(port) {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 620,
    title: 'Rokid 画面采集台',
    backgroundColor: '#0a0f0d',
    show: false,
    autoHideMenuBar: true,
    icon: path.join(APP_ROOT, 'icon.ico'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      /* WebCodecs 硬解需要这块，默认就是开的，显式写出来免得以后被改 */
      experimentalFeatures: true,
    },
  });

  win.setMenuBarVisibility(false);

  /* 站内链接留在窗口里，外部链接交给系统浏览器 */
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) {
      return { action: 'allow' };
    }
    shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });

  /* 首屏渲染完再显示，避免白底闪一下 */
  win.once('ready-to-show', () => {
    win.show();
    win.focus();
  });

  win.loadURL(`http://127.0.0.1:${port}/`);
  win.on('closed', () => { win = null; });

  /* 后端还没监听起来时的兜底：轮询重试，别让用户对着空白窗口 */
  win.webContents.on('did-fail-load', (e, code, desc) => {
    if (code === -102 || code === -6) {           // CONNECTION_REFUSED / FILE_NOT_FOUND
      setTimeout(() => { if (win) win.loadURL(`http://127.0.0.1:${port}/`); }, 400);
    }
  });
}

/* 顶部菜单：只留「文件/视图/帮助」几个真正有用的项 */
function buildMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        {
          label: '打开截图文件夹',
          click: () => {
            const dir = path.join(DATA_DIR, 'captures');
            try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
            shell.openPath(dir);
          },
        },
        { type: 'separator' },
        { label: '退出', role: 'quit' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { label: '实际大小', role: 'resetZoom' },
        { type: 'separator' },
        { label: '全屏', role: 'togglefullscreen' },
        { label: '开发者工具', role: 'toggleDevTools' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '关于',
          click: () => {
            dialog.showMessageBox(win, {
              type: 'info',
              title: '关于',
              message: 'Rokid 画面采集台',
              detail:
                'USB 直连眼镜，实时预览 / 截图 / 录制。\n\n' +
                '接线要求：5 触点调试线 + 手机 Hi Rokid App 里开启「眼镜 ADB 调试」。\n\n' +
                '输出目录：' + path.join(DATA_DIR, 'captures'),
              buttons: ['好'],
            });
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  bootLog('app ready');
  buildMenu();

  /* 启动后端。它自己会去挑端口，挑好了通知我们。 */
  let mod = null;
  try {
    bootLog('require server.js ...');
    mod = require(path.join(APP_ROOT, 'server.js'));
    bootLog('server.js 加载成功');
  } catch (e) {
    bootLog('server.js 加载失败: ' + (e && e.stack ? e.stack : String(e)));
    dialog.showErrorBox('启动失败', '后端加载失败：\n\n' + (e && e.stack ? e.stack : String(e)));
    app.quit();
    return;
  }
  backend = mod;

  /* 等端口就绪。listenWithFallback 是异步挑端口的，这里轮询 getPort 直到有值 */
  let tries = 0;
  const waitPort = () => {
    const port = backend && backend.getPort ? backend.getPort() : 0;
    let live = false;
    try {
      /* 端口有值且服务在监听才算真就绪 */
      const srv = backend.server;
      live = !!(srv && srv.listening && port);
    } catch (_) {}
    if (live) {
      bootLog(`端口就绪 ${port}，创建窗口`);
      createWindow(port);
      return;
    }
    if (tries++ > 100) {                          // 10 秒还没好
      bootLog(`超时：port=${port} tries=${tries}`);
      dialog.showErrorBox('启动超时', '后端服务 10 秒内未能监听端口。\n\n请检查 7788 附近端口是否被占用。');
      app.quit();
      return;
    }
    if (tries % 10 === 0) bootLog(`等待端口... port=${port} tries=${tries}`);
    setTimeout(waitPort, 100);
  };
  waitPort();
}).catch((e) => {
  bootLog('whenReady 异常: ' + (e && e.stack ? e.stack : String(e)));
});

/* 窗口全关了就退出（Windows 上这是标准行为） */
app.on('window-all-closed', () => {
  app.quit();
});

/* 退出前把设备上的 screenrecord 收掉，不然眼镜会一直编码耗电 */
app.on('before-quit', () => {
  try {
    if (backend && backend.server) backend.server.close();
  } catch (_) {}
  try {
    const { execFile } = require('child_process');
    const adb = path.join(APP_ROOT, 'bin', process.platform === 'win32' ? 'adb.exe' : 'adb');
    if (fs.existsSync(adb)) execFile(adb, ['shell', 'pkill', '-9', 'screenrecord'], { windowsHide: true }, () => {});
  } catch (_) {}
});
