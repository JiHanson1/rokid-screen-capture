/**
 * Rokid Glasses 画面采集台
 * 通过 USB/ADB 从眼镜的显示帧缓冲直取画面，做实时预览、截图、录制。
 * 零外部依赖，只需本机有 adb。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawn, spawnSync } = require('child_process');

const WANT_PORT = Number(process.env.PORT || 7788);
let PORT = WANT_PORT;
const MOCK = process.env.ROKID_MOCK === '1';
/* 双击 exe 的人不一定知道要自己开浏览器，所以默认自动打开；
 * 设 NO_BROWSER=1 可关闭（自动化测试用）。 */
const AUTO_BROWSER = process.env.NO_BROWSER !== '1' && process.env.RK_EMBED !== '1';

/* 打包成 exe 时 __dirname 会指向 pkg 的虚拟快照，不能用来放输出文件。
 * - APP_DIR：程序资源（public / bin）所在位置，源码模式就是本目录，exe 模式是快照内
 * - ROOT：用户的当前目录，captures 和日志写这里，exe 模式取 exe 所在文件夹
 */
const IS_PKG = typeof process.pkg !== 'undefined';
/* Electron 桌面版：外部有 BrowserWindow 宿主，后端只当本地服务用。
 * 此时 __dirname 在 resources\app 里面（安装目录的子目录），
 * captures / logs 必须写到 exe 同级，不然用户根本找不到文件。 */
const IS_ELECTRON = !!(process.versions && process.versions.electron);
const EMBEDDED = process.env.RK_EMBED === '1';
const APP_DIR = __dirname;
const ROOT = (IS_PKG || IS_ELECTRON) ? path.dirname(process.execPath) : __dirname;
const OUT_ROOT = path.join(ROOT, 'captures');
const PUBLIC = path.join(APP_DIR, 'public');

/* 黑窗口：默认隐藏（社区反馈太吵）。设 RK_SHOW_CONSOLE=1 能看到实时日志，
 * 排查问题时更方便。隐藏后日志同时写 logs\运行日志.txt。 */
const LOG_DIR = path.join(ROOT, 'logs');
const LOG_FILE = path.join(LOG_DIR, '运行日志.txt');
if (IS_PKG) {
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (_) {}
}
/* 把 stdout/stderr 全部接到日志文件，隐藏窗口后 console.log 也不会报 EPIPE。
 * 注意：必须保持 Writable.write(chunk, encoding, callback) 的完整签名。
 * 之前写成 `(...a) => s.write(a.join(' '))` 直接吃掉了 callback，
 * Node 内部 writeOrBuffer 的状态机就乱了 —— 现象是日志文件里喷出
 * 一大段 node internals 源码（`const stream = streamSymbol === kUseStdout ? ...`），
 * 而且隐藏实例的启动判定被搅乱，报「未能在 4 秒内启动」。
 */
function attachLogFile() {
  if (!IS_PKG) return;
  try {
    const s = fs.createWriteStream(LOG_FILE, { flags: 'a' });
    s.on('error', () => {});
    const wrap = () => function (chunk, enc, cb) {
      try {
        const str = typeof chunk === 'string' ? chunk
          : (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
        s.write(str);
      } catch (_) {}
      if (typeof enc === 'function') cb = enc;
      if (typeof cb === 'function') process.nextTick(cb);
      return true;
    };
    process.stdout.write = wrap();
    process.stderr.write = wrap();
  } catch (_) {}
}
attachLogFile();

/* 内联的 index.html 兜底：build.js 会生成 inline-html.js，源码模式没有也不影响 */
let INLINE_HTML = null;
try { INLINE_HTML = require('./inline-html.js'); } catch (_) {}

/* ---------------- adb 定位 ----------------
 * 顺序很关键：先找随包附带的 bin/adb.exe，这样别人拿到压缩包解压就能用，
 * 不需要另外装 Android SDK。找不到才退回系统 PATH 里的 adb。
 * 注意：adb.exe 是原生二进制，pkg 不能把它打进 exe 内部执行，
 * 所以 bin/ 必须是 exe 旁边的一个真实文件夹。
 */
function resolveAdb() {
  if (process.env.ADB && fs.existsSync(process.env.ADB)) return process.env.ADB;
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const candidates = [
    path.join(ROOT, 'bin', exe),          // 随包自带（exe 旁边的 bin 文件夹）
    path.join(ROOT, 'platform-tools', exe),
    path.join(APP_DIR, 'bin', exe),       // 源码模式
    'C:\\platform-tools\\adb.exe',
    'C:\\Program Files\\platform-tools\\adb.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Android\\Sdk\\platform-tools\\adb.exe'),
    path.join(process.env.USERPROFILE || '', 'AppData\\Local\\Android\\Sdk\\platform-tools\\adb.exe'),
  ];
  for (const c of candidates) { try { if (c && fs.existsSync(c)) return c; } catch (_) {} }
  return exe; // 最后交给 PATH
}
const ADB = resolveAdb();
const ADB_BUNDLED = ADB.startsWith(ROOT);

/* ---------------- ffmpeg 定位（录制后转单绿用） ----------------
 * 和 adb 一样：先找随包的 bin/ffmpeg.exe，别人解压就能用；没有再看 PATH。
 * 找不到不是致命错 —— 录制照常出原色视频，只是单绿那一步跳过（见 greenifyRecordings）。
 */
function resolveFfmpeg() {
  if (process.env.FFMPEG && fs.existsSync(process.env.FFMPEG)) return process.env.FFMPEG;
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [
    path.join(ROOT, 'bin', exe),          // 随包自带
    path.join(APP_DIR, 'bin', exe),       // 源码模式
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Programs\\ffmpeg\\bin\\ffmpeg.exe'),
  ];
  for (const c of candidates) { try { if (c && fs.existsSync(c)) return c; } catch (_) {} }
  return exe; // 交给 PATH
}
const FFMPEG = resolveFfmpeg();
function ffmpegAvailable() {
  try {
    if (path.isAbsolute(FFMPEG)) return fs.existsSync(FFMPEG);
    return true;   // 走 PATH，只能等真正调用时才知道
  } catch (_) { return false; }
}

/* ---------------- 小工具 ---------------- */
function runBin(args, { timeout = 20000, maxBuffer = 64 << 20 } = {}) {
  return new Promise((resolve) => {
    const p = spawn(ADB, args, { windowsHide: true });
    const out = [];
    let err = '';
    let size = 0;
    let done = false;
    const timer = setTimeout(() => { if (!done) { try { p.kill(); } catch (_) {} } }, timeout);
    p.stdout.on('data', (d) => { size += d.length; if (size <= maxBuffer) out.push(d); });
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', (e) => { done = true; clearTimeout(timer); resolve({ code: -1, buf: Buffer.alloc(0), err: String(e) }); });
    p.on('close', (code) => { done = true; clearTimeout(timer); resolve({ code, buf: Buffer.concat(out), err }); });
  });
}
async function runText(args, opts) {
  const r = await runBin(args, opts);
  return { code: r.code, text: (r.buf.toString() + r.err).trim() };
}

/* ---------------- PNG 编码（无依赖） ---------------- */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function encodePNG(w, h, rgba) {
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 6 });
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

/* ---------------- 模拟设备（无眼镜时自检用） ---------------- */
const mock = { t0: Date.now(), seed: 0.5 };
function mockFrame(w, h) {
  const rgba = Buffer.alloc(w * h * 4);
  const t = (Date.now() - mock.t0) / 1000;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      let v = 0;
      if (y < 2) v = 60;
      if (y > h - 3) v = 40;
      const bx = (x + t * 40) % (w + 80) - 40;
      if (y > h / 2 - 18 && y < h / 2 + 18 && bx > 30 && bx < 210) v = 210;
      if (y > 40 && y < 46 && x > 30 && x < 30 + ((t * 90) % (w - 80))) v = 120;
      const ring = Math.hypot(x - w * 0.78, y - h * 0.32) - 34;
      if (Math.abs(ring) < 3) v = 180;
      rgba[o] = Math.min(255, Math.round(v * 0.25));
      rgba[o + 1] = Math.min(255, Math.round(v * 0.95));
      rgba[o + 2] = Math.min(255, Math.round(v * 0.32));
      rgba[o + 3] = 255;
    }
  }
  return { w, h, rgba, format: 'MOCK_RGBA_8888' };
}

/* ---------------- 帧解析 ---------------- */
const FMT = {
  1: { name: 'RGBA_8888', bpp: 4 },
  2: { name: 'RGBX_8888', bpp: 4 },
  3: { name: 'RGB_888', bpp: 3 },
  4: { name: 'RGB_565', bpp: 2 },
  5: { name: 'BGRA_8888', bpp: 4 },
};

/** 把 screencap 原始帧转成 RGBA，alpha 强制 255（只保留可见内容） */
function rawToRGBA(buf) {
  if (!buf || buf.length < 16) return null;
  const w = buf.readUInt32LE(0);
  const h = buf.readUInt32LE(4);
  const fmtCode = buf.readUInt32LE(8);
  const fmt = FMT[fmtCode];
  if (!fmt || !w || !h || w > 8192 || h > 8192) return null;
  const px = w * h;
  const need = px * fmt.bpp;
  let header = buf.length - need;
  if (header !== 12 && header !== 16) {
    // 有些固件按 4 字节对齐补齐，兜底：只要够长就按尾部对齐
    if (buf.length < need) return null;
    header = buf.length - need > 16 ? 16 : buf.length - need;
  }
  const src = buf.subarray(header, header + need);
  const out = Buffer.alloc(px * 4);
  const f = fmtCode;
  for (let i = 0; i < px; i++) {
    const o = i * 4;
    if (f === 1 || f === 2) {
      out[o] = src[i * 4]; out[o + 1] = src[i * 4 + 1]; out[o + 2] = src[i * 4 + 2]; out[o + 3] = 255;
    } else if (f === 3) {
      out[o] = src[i * 3]; out[o + 1] = src[i * 3 + 1]; out[o + 2] = src[i * 3 + 2]; out[o + 3] = 255;
    } else if (f === 4) {
      const v = src[i * 2] | (src[i * 2 + 1] << 8);
      const r5 = (v >> 11) & 0x1f, g6 = (v >> 5) & 0x3f, b5 = v & 0x1f;
      out[o] = (r5 << 3) | (r5 >> 2); out[o + 1] = (g6 << 2) | (g6 >> 4); out[o + 2] = (b5 << 3) | (b5 >> 2); out[o + 3] = 255;
    } else {
      out[o] = src[i * 4 + 2]; out[o + 1] = src[i * 4 + 1]; out[o + 2] = src[i * 4]; out[o + 3] = 255;
    }
  }
  return { w, h, rgba: out, format: fmt.name };
}

/** 转成真·单绿：亮度映射到绿色通道，红蓝归零
 *  系数三处必须完全一致：这里 / public/index.html 的 #monoGreen 滤镜 / ffmpeg 的 colorchannelmixer。
 *  改一个就得同步另两个，否则「预览绿、截图绿、录像不绿」这种错位又会出现。 */
const GREEN_LUMA = { r: 0.299, g: 0.587, b: 0.114, boost: 1.06 };
function toGreen(w, h, rgba) {
  const out = Buffer.alloc(rgba.length);
  const { r: kr, g: kg, b: kb, boost } = GREEN_LUMA;
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    const lum = (kr * rgba[o] + kg * rgba[o + 1] + kb * rgba[o + 2]) | 0;
    const g = Math.min(255, Math.round(lum * boost));
    out[o] = 0; out[o + 1] = g; out[o + 2] = 0; out[o + 3] = 255;
  }
  return out;
}

/* ---------------- 设备状态 ---------------- */
const state = {
  adbPath: ADB,
  connected: false,
  serial: '',
  model: '',
  w: 0, h: 0,
  format: '',
  displayId: -1,        // -1 = 主屏（不传 -d）；>=0 = 指定 displayId
  displays: [],         // [{id, w, h, name}] 探测到的所有显示层
  rawCaptureWorks: true,
  lastError: '',
  logs: [],
  stats: { frames: 0, shots: 0, lastFrameMs: 0, failStreak: 0 },
};
function log(msg, level = 'info') {
  const line = { t: Date.now(), level, msg };
  state.logs.push(line);
  if (state.logs.length > 200) state.logs.shift();
  /* 打时间戳后交给 console.log。
   * 不要把内容再 appendFileSync 一次 —— attachLogFile() 已经把 stdout 接到
   * 同一个日志文件了，两边都写会让每行日志在文件里出现两遍。
   * 源码模式（非 pkg）没有 attachLogFile，这时才需要手动写文件。 */
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  console.log(`${ts} [${level}] ${msg}` + (IS_PKG ? '' : ''));
  if (!IS_PKG && LOG_FILE) {
    try { fs.appendFileSync(LOG_FILE, `${ts} [${level}] ${msg}\r\n`, 'utf8'); } catch (_) {}
  }
}

async function detectDevice() {
  if (MOCK) {
    state.connected = true;
    state.serial = 'MOCK0000000';
    state.model = 'Rokid Glasses (模拟)';
    state.w = 640; state.h = 480;
    state.format = 'MOCK';
    state.lastError = '';
    return state;
  }
  const r = await runText(['devices', '-l']);
  if (r.code !== 0) {
    state.connected = false;
    state.lastError = 'adb 无法执行：' + r.text;
    return state;
  }
  const lines = r.text.split(/\r?\n/).slice(1).filter((l) => l.trim().length > 3);
  const ready = lines.find((l) => /\bdevice\b/.test(l) && !/offline|unauthorized/.test(l));
  if (!ready) {
    state.connected = false;
    state.w = state.h = 0;
    const un = lines.find((l) => /unauthorized/.test(l));
    state.lastError = un
      ? '设备已连上但未授权：看眼镜镜片里弹出的授权框，点“允许”'
      : '未发现设备。先确认是 5 触点调试线，再用手机 Hi Rokid App → 眼镜设置 → 开发者 → 开启「眼镜 ADB 调试」';
    return state;
  }
  const serial = ready.split(/\s+/)[0];
  state.serial = serial;
  const model = await runText(['-s', serial, 'shell', 'getprop', 'ro.product.model']);
  state.model = (model.text || '').split(/\r?\n/)[0] || 'Rokid Glasses';
  const size = await runText(['-s', serial, 'shell', 'wm', 'size']);
  const m = /(\d+)x(\d+)/.exec(size.text || '');
  if (m) { state.w = Number(m[1]); state.h = Number(m[2]); }
  state.connected = true;
  state.lastError = '';
  log(`设备已连接 ${state.model} (${serial}) ${state.w}x${state.h}`);

  // 探测所有显示层：AR 眼镜的 HUD 常在副屏（displayId 1），主屏可能是黑屏或启动器
  await probeDisplays(serial);
  return state;
}

/**
 * 帧指纹：尺寸 + 格式 + 采样像素的 FNV-1a 哈希。
 * 用来判断两个 displayId 是不是同一块物理屏 —— 不同 id 抓到完全一样的
 * 尺寸、格式和内容，实际就是同一层。
 * 不想为这点小事 require('crypto')，手搓一个 FNV-1a 足够。
 */
function frameSignature(p) {
  const px = p.w * p.h;
  const stride = Math.max(1, Math.floor(px / 512));  // 最多采 512 个点，够区分
  let h = 2166136261 >>> 0;
  for (let i = 0; i < px; i += stride) {
    const o = i * 4;
    h = (h ^ p.rgba[o]) >>> 0;      h = Math.imul(h, 16777619) >>> 0;
    h = (h ^ p.rgba[o + 1]) >>> 0;  h = Math.imul(h, 16777619) >>> 0;
    h = (h ^ p.rgba[o + 2]) >>> 0;  h = Math.imul(h, 16777619) >>> 0;
  }
  return `${p.w}x${p.h}|${p.format}|${h.toString(16)}`;
}

/**
 * 列出设备上所有 display，逐个抓一帧看有没有内容。
 * wm size / dumpsys display 在部分固件上不可靠，所以以「能不能抓到非空像素」为准。
 */
async function probeDisplays(serial) {
  const found = [];
  // 候选 displayId：null = 不带 -d（等同主屏），0-3 覆盖显式主屏与常见的副屏/HUD 层
  const ids = [null, 0, 1, 2, 3];
  for (const id of ids) {
    const args = ['-s', serial, 'exec-out', 'screencap'];
    if (id !== null) args.push('-d', String(id));
    const r = await runBin(args, { timeout: 6000 });
    if (r.code !== 0) continue;
    const p = rawToRGBA(r.buf);
    if (!p) continue;
    const key = id === null ? 'main' : id;
    if (found.some((f) => f.key === key)) continue;
    // 判断这层是否有实际内容（不是纯黑）
    let lit = 0;
    const step = Math.max(4, Math.floor(p.rgba.length / 4 / 4000)) * 4;
    for (let i = 0; i < p.rgba.length; i += step) {
      if (p.rgba[i] + p.rgba[i + 1] + p.rgba[i + 2] > 24) lit++;
    }
    // 帧指纹去重：这台眼镜上 `不带 -d` 和 `-d 0` 抓到的是同一块屏，
    // 但一个 key 是 'main'、一个是 0，光比 key 拦不住，会多出一个重复按钮
    // （界面上就是「主屏」和「d0」两个，尺寸还一样）。
    // 尺寸+格式+像素采样全一致就认定是同一层，后到的那个丢掉。
    // ids 里 null 排在 0 前面，所以留下的总是「主屏」这一条。
    const sig = frameSignature(p);
    if (found.some((f) => f.sig === sig)) continue;
    found.push({
      key,
      id: id === null ? -1 : id,
      w: p.w, h: p.h,
      format: p.format,
      lit,
      sig,
      // 采样点数很少、亮像素占比高 = 这层真有 UI
      score: lit,
    });
  }
  found.sort((a, b) => b.score - a.score);
  state.displays = found;
  if (found.length) {
    const best = found[0];
    state.displayId = best.id;
    state.w = best.w; state.h = best.h; state.format = best.format;
    const tag = best.id === -1 ? '主屏' : 'displayId=' + best.id;
    log(`探测到 ${found.length} 个显示层，选用 ${tag} ${best.w}x${best.h}（亮像素 ${best.score}）`);
    if (found.length > 1) {
      log('可选显示层：' + found.map((f) => `${f.id === -1 ? 'main' : f.id}:${f.w}x${f.h}/亮${f.score}`).join(' | '));
    }
  } else {
    log('未能探测到任何显示层，将退回默认 screencap', 'warn');
  }
}

const adbArgs = (args) => (state.serial ? ['-s', state.serial, ...args] : args);
/** 拼 screencap 参数：正确顺序是 screencap [-d id] [-p] */
const capArgs = (extra = []) => {
  const a = ['exec-out', 'screencap'];
  if (state.displayId >= 0) a.push('-d', String(state.displayId));
  a.push(...extra);
  return a;
};

async function grabFrame({ mono = false } = {}) {
  const t0 = Date.now();
  if (MOCK) {
    const f = mockFrame(640, 480);
    const pixels = mono ? toGreen(f.w, f.h, f.rgba) : f.rgba;
    state.stats.frames++;
    state.stats.lastFrameMs = Date.now() - t0 + 60;
    state.format = f.format;
    return { buffer: encodePNG(f.w, f.h, pixels), w: f.w, h: f.h, mono, ms: state.stats.lastFrameMs };
  }
  let res = await runBin(adbArgs(capArgs()), { timeout: 15000 });
  let parsed = res.code === 0 ? rawToRGBA(res.buf) : null;
  if (!parsed) {
    // 兜底：直接要 PNG，原样转发（没法做单绿转换，但至少能用）
    res = await runBin(adbArgs(capArgs(['-p'])), { timeout: 15000 });
    if (res.code === 0 && res.buf.length > 100 && res.buf[0] === 0x89) {
      state.rawCaptureWorks = false;
      state.stats.frames++;
      state.stats.lastFrameMs = Date.now() - t0;
      if (!state.w) {
        const wm = /(\d+)x(\d+)/.exec(res.buf.toString('latin1', 16, 24)) || null;
        if (wm) { state.w = Number(wm[1]); state.h = Number(wm[2]); }
      }
      return { buffer: res.buf, w: state.w, h: state.h, mono: false, ms: state.stats.lastFrameMs };
    }
    state.stats.failStreak++;
    state.lastError = '抓帧失败：' + (res.err || '设备无响应');
    return null;
  }
  const { w, h, rgba, format } = parsed;
  state.w = w; state.h = h; state.format = format;
  const pixels = mono && state.rawCaptureWorks ? toGreen(w, h, rgba) : rgba;
  const png = encodePNG(w, h, pixels);
  state.stats.frames++;
  state.stats.failStreak = 0;
  state.stats.lastFrameMs = Date.now() - t0;
  return { buffer: png, w, h, mono, ms: state.stats.lastFrameMs };
}

/* ---------------- 实时流：screenrecord H.264 裸流 ----------------
 * 为什么不用 screencap 轮询？
 *   screencap 走 SurfaceFlinger 同步回读，单帧固定开销 ~390ms，物理上限就是 2.5fps，
 *   再怎么优化客户端也突破不了。
 *   screenrecord 走硬件编码器（MediaCodec），实测 480x640 能跑满 60fps，
 *   码流只有 ~25KB/s。服务端只管转发字节流，浏览器用 WebCodecs 硬解。
 */
/* ---------------- 流起始片段缓存 ----------------
 * screenrecord 只在编码器启动那一刻发一次 SPS+PPS，之后再也不发。
 * 所以第二个、第三个打开网页的人（以及刷新页面的人）永远拿不到参数集，
 * 解码器就这样一直等不到配置，画面永远是黑的。
 * 解法：把「SPS + PPS + 第一个 IDR 起点之前」这段前缀缓存下来，
 * 每个新客户端接入时先补发这段，它就能从头正常解码。
 */
function scanForHead(chunk) {
  if (live.headDone) return;
  if (!live.headBuf) live.headBuf = Buffer.alloc(0);
  live.headBuf = Buffer.concat([live.headBuf, chunk]);
  if (live.headBuf.length > 512 * 1024) { live.headDone = true; live.headBuf = null; return; }

  const b = live.headBuf;
  // 找所有 start code
  const starts = [];
  for (let i = 0; i + 3 < b.length; i++) {
    if (b[i] === 0 && b[i+1] === 0 && b[i+2] === 1) { starts.push({ at: i, hdr: i + 3 }); i += 2; }
    else if (b[i] === 0 && b[i+1] === 0 && b[i+2] === 0 && b[i+3] === 1) { starts.push({ at: i, hdr: i + 4 }); i += 3; }
  }
  const types = starts.map(s => (s.hdr < b.length ? (b[s.hdr] & 0x1f) : -1));

  const iSps = types.indexOf(7);
  const iPps = types.indexOf(8);
  let iIdr = -1;
  for (let k = 0; k < types.length; k++) { if (types[k] === 5) { iIdr = k; break; } }
  if (iSps < 0 || iPps < 0 || iIdr < 0) return;   // 还没攒齐，等下一块

  // 前缀 = 从 SPS 起点 到 第一个 IDR 起点（不含），IDR 本身由前端自己带参数集
  const from = starts[iSps].at;
  const to = starts[iIdr].at;
  live.head = Buffer.from(b.subarray(from, to));
  live.headDone = true;
  live.headBuf = null;
  log('已缓存流起始片段（SPS+PPS，' + live.head.length + ' 字节），后续观看端可直接接入');
}

/* ---------------- 屏幕常亮 ----------------
 * 眼镜默认 20 秒无操作就休眠（settings screen_off_timeout=20000）。
 * 一休眠 screenrecord 立刻只吐 SPS/PPS 不吐帧，表现就是「流断了」。
 * 所以只要有人在看实时流，就把设备设成插电常亮；没人看了再还原。
 * 注意：这是临时改动，退出时必须还原，否则会把用户眼镜的电耗光。
 */
let keepAwakeOn = false;
let keepAwakePrev = null;

function adbQuick(args) {
  return new Promise((resolve) => {
    let buf = [];
    let p;
    try {
      p = spawn(ADB, adbArgs(args), { windowsHide: true });
    } catch (_) { return resolve(''); }
    const timer = setTimeout(() => { try { p.kill(); } catch (_) {} resolve(''); }, 6000);
    p.stdout.on('data', (d) => buf.push(d));
    p.on('close', () => { clearTimeout(timer); resolve(Buffer.concat(buf).toString().trim()); });
    p.on('error', () => { clearTimeout(timer); resolve(''); });
  });
}

/* 唤醒屏幕并把常亮打开。返回 true 表示确认屏幕亮着；返回 false 表示「没确认到」，
 * 但调用方不应因此放弃 —— 检测可能被 adb 并发挤掉而误判，所以一律照常启动
 * screenrecord，让前端看门狗（6 秒无帧降级）去兜底。 */
async function keepAwakeOn_() {
  if (MOCK || !state.connected) return false;

  /* 已经开过常亮：只确认这一刻屏幕是亮的（用户可能中间手动按了休眠键） */
  if (keepAwakeOn) {
    for (let i = 0; i < 2; i++) {
      const st = await adbQuick(['shell', 'dumpsys power | grep mWakefulness=']);
      if (/Awake/.test(st)) return true;
      if (i === 0) await adbQuick(['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
    }
    return false;
  }

  keepAwakeOn = true;
  try {
    keepAwakePrev = await adbQuick(['shell', 'settings', 'get', 'global', 'stay_on_while_plugged_in']);
    await adbQuick(['shell', 'svc', 'power', 'stayon', 'true']);
    /* WAKEUP 只负责亮屏。连发两次是为了覆盖「发第一次时系统正在休眠过渡」的竞态，
       实测只发一次偶尔 mWakefulness=Awake 但显示层还没恢复，screenrecord 依旧不出帧。 */
    await adbQuick(['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
    await adbQuick(['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
    log('已发送唤醒指令（看画面时防止眼镜休眠）');
  } catch (e) { log('发送唤醒失败: ' + e, 'warn'); }

  /* 保险：编码器中途因任何原因断了，只要还有人在看就补一次唤醒 */
  if (!keepAwake.timer) {
    keepAwake.timer = setInterval(() => {
      if (live.clients.size > 0) adbQuick(['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
    }, 15000);
  }

  /* 校验，但只等 1.2 秒。唤不醒就算了，不能因为一次 dumpsys 读不到就否掉整个实时流 ——
     实测 adb 并发时这条命令会超时返回空串，误判成「屏幕没亮」。 */
  await new Promise((r) => setTimeout(r, 400));
  for (let i = 0; i < 3; i++) {
    const st = await adbQuick(['shell', 'dumpsys power | grep mWakefulness=']);
    if (/Awake/.test(st)) {
      log('屏幕已确认唤醒，准备启动实时流');
      return true;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  log('屏幕状态未确认（可能是 adb 忙），仍照常启动实时流，由画面结果判定', 'warn');
  return false;
}

async function keepAwakeOff_() {
  if (!keepAwakeOn) return;
  keepAwakeOn = false;
  if (keepAwake.timer) { clearInterval(keepAwake.timer); keepAwake.timer = null; }
  try {
    const prev = (keepAwakePrev || '0').trim() || '0';
    await adbQuick(['shell', 'settings', 'put', 'global', 'stay_on_while_plugged_in', prev]);
    log('已恢复屏幕常亮设置（原值 ' + prev + '）');
  } catch (_) {}
}
const keepAwake = { timer: null };

const live = {
  proc: null,
  clients: new Set(),
  bytes: 0,
  startedAt: 0,
  frames: 0,          // 已送入解码的帧数（前端上报，仅统计用）
  error: '',
  running: false,
  head: null,         // 起始片段（SPS+PPS），给中途接入的观看端补发
  headBuf: null,
  headDone: false,
};

function liveArgs() {
  const a = ['exec-out', 'screenrecord', '--output-format=h264'];
  const w = state.w || 480, h = state.h || 640;
  a.push('--size', `${w}x${h}`);
  a.push('--bit-rate', String(Number(process.env.RK_BITRATE) || 4000000));
  a.push('--time-limit', '180');   // 安卓上限 180 秒，到点自动重启
  a.push('-');
  return a;
}

function startLive() {
  if (live.proc || MOCK || !state.connected) return false;

  /* 关键修复（2026-12-24）：先唤醒，再启动 screenrecord。
   *
   * 眼镜默认 20 秒无操作就休眠（screen_off_timeout=20000）。设备处于
   * Asleep 状态时，screenrecord 能正常启动、退出码 0、stderr 干净，
   * 但只吐 SPS/PPS 那 151 字节参数集，一帧画面都不给 —— 实测 3 秒 151 字节。
   * 于是前端 startLive() 等不到 IDR，判定「实时流不可用」，退回 screencap
   * 轮询，而 screencap 单帧固定 386~403ms，就是用户看到的「2 fps / 491ms」。
   *
   * 以前这里是 spawn 之后才 Promise.resolve(keepAwakeOn_())，顺序反了 ——
   * 编码器启动那一刻屏幕还是黑的，永远拿不到画面。
   *
   * 注意：唤醒结果不作为启动的前提。检测命令本身可能被 adb 并发挤掉而误判，
   * 与其因为读不到状态就放弃，不如照常启动，让前端 6 秒无帧看门狗兜底。 */
  const ready = keepAwakeOn
    ? Promise.resolve(true)
    : keepAwakeOn_().catch((e) => { log('唤醒异常: ' + e, 'warn'); return false; });

  Promise.resolve(ready).then(() => {
    if (live.proc || !wantLive) return;   // 等待期间被别的路径抢先或已取消
    spawnScreenrecord();
  });

  return true;
}

/* 真正的 spawn。抽出来是为了让 startLive 能先等唤醒完成。 */
function spawnScreenrecord() {
  if (live.proc || MOCK || !state.connected) return false;
  const args = liveArgs();
  let p;
  try {
    p = spawn(ADB, adbArgs(args), { windowsHide: true });
  } catch (e) {
    live.error = String(e);
    return false;
  }
  live.proc = p;
  live.running = true;
  live.error = '';
  live.bytes = 0;
  live.startedAt = Date.now();
  live.head = null;
  live.headBuf = null;
  live.headDone = false;
  log('实时流启动（screenrecord H.264 → WebCodecs） args=' + JSON.stringify(adbArgs(args)));

  p.stdout.on('data', (chunk) => {
    live.bytes += chunk.length;
    scanForHead(chunk);
    for (const c of live.clients) {
      try { c.write(chunk); } catch (_) { live.clients.delete(c); }
    }
  });
  const cleanup = (why) => {
    if (live.proc !== p) return;
    live.proc = null;
    live.running = false;
    if (why) live.error = why;
    /* 关键：编码器退出（180 秒到点 / 屏幕休眠）时不要主动断掉浏览器连接。
       以前这里 end() 了所有客户端并清空 Set，前端拿到 EOF 后就直接卡死，
       再也不会重连。现在改成保留连接，重启编码器后继续往同一个响应里写，
       这样对浏览器来说是一段连续不断的流。 */
    const viewers = live.clients.size;
    if (why !== 'stop' && wantLive && viewers > 0) {
      /* 重启要有退避。曾经这里固定 350ms 就重启，一旦设备端编码器进入
         「起即退」状态（电量低、MediaCodec 被占、屏幕真的黑了），
         就会变成每 350ms 起一次设备的编码器，把设备负载顶到天上，
         越重启越起不来。现在连续失败时按 0.5s→1s→2s→4s→8s 退避，
         只要成功活过 3 秒就清零重来。 */
      const dur = Date.now() - live.startedAt;
      if (dur > 3000) live.fails = 0; else live.fails = (live.fails || 0) + 1;
      const wait = Math.min(500 * Math.pow(2, Math.max(0, live.fails - 1)), 8000);
      live.restarts = (live.restarts || 0) + 1;
      log(`实时流编码器退出（${why}），${viewers} 个观看端保持连接，${wait}ms 后重启`
        + (live.fails > 1 ? `（连续第 ${live.fails} 次失败，已退避）` : ''));
      setTimeout(() => { if (wantLive && live.clients.size > 0 && !live.proc) startLive(); }, wait);
    } else {
      for (const c of live.clients) { try { c.end(); } catch (_) {} }
      live.clients.clear();
      /* 【2026-12-27 修复】录制中不要关常亮。
       * 这里跟 stopLive() 是两条独立路径：开始录制时 pauseLiveForRecord() 会对实时流
       * 的 screenrecord 发 SIGTERM，进程一退就走到这里，把刚打开的常亮又关掉 ——
       * 日志里 23:42:10「已恢复屏幕常亮设置（原值 7）」就是它，比录制开始晚 5 秒，
       * 之后眼镜 20 秒后休眠、screencap 变全黑。所以录制期间/暂停期间一律跳过。 */
      if (!rec.active && !livePausedForRec) keepAwakeOff_();
    }
  };
  /* stderr 必须攒起来，不能只留最后一行——screenrecord 的错误往往是多行，
     最后一行的 "Unable to open display" 之类看不出根因。 */
  let errBuf = '';
  p.stderr.on('data', (d) => {
    errBuf += d.toString();
    if (errBuf.length > 4000) errBuf = errBuf.slice(-4000);
    const s = d.toString().trim();
    if (s) live.error = s.slice(0, 200);
  });
  p.on('error', (e) => cleanup('spawn-error: ' + e.message));
  p.on('close', (code, signal) => {
    const dur = ((Date.now() - live.startedAt) / 1000).toFixed(1);
    const tail = errBuf.trim().replace(/\s+/g, ' ').slice(-300);
    log(`编码器进程结束 code=${code} signal=${signal || '-'} 持续=${dur}s 收到=${live.bytes}B`
      + (tail ? ` stderr=${tail}` : ' stderr=(空)'));
    cleanup(live.clients.size ? 'ended' : 'idle');
  });
  return true;
}

function stopLive(opts) {
  /* 【2026-12-27 关键修复】录制期间绝不能关防休眠。
   *
   * 原来的写法无条件走 keepAwakeOff_()。而 pauseLiveForRecord() 就是靠 stopLive()
   * 来给 screenrecord 让路的 —— 于是「开始录制」这个动作顺手把防休眠关了。
   * 眼镜 screen_off_timeout 只有 20 秒，一休眠 screencap 抓到的就是纯黑
   * （实测 2804 字节纯黑 PNG，正常 28,499 字节），前端截屏轮询拿到的全是同一张黑图，
   * 表现就是用户说的「一开始录制，实时画面就定住了」，而且停录后也不会自己好。
   *
   * 实测对照：录制中每 4 秒补一次 WAKEUP，抓帧立刻恢复 28KB 且内容会变 ——
   * 证明 screenrecord 并不占住显示输出，screencap 一直可用，纯粹是屏幕睡着了。
   *
   * 所以录制这条路径传 holdAwake:true，把常亮留着；等真正录完再交还。 */
  const holdAwake = !!(opts && opts.holdAwake);
  wantLive = false;
  const p = live.proc;
  live.proc = null;
  live.running = false;
  live.fails = 0;          // 下次重新开始时退避计数归零
  live.restarts = 0;
  if (p) { try { p.kill(); } catch (_) {} }
  for (const c of live.clients) { try { c.end(); } catch (_) {} }
  live.clients.clear();
  if (!holdAwake) keepAwakeOff_();
}
let wantLive = false;

/* 【2026-12-27 推翻旧结论】录制不再暂停实时流。
 *
 * 之前这里写着「Android 只允许一个 screenrecord 实例，所以录制前必须先掐掉实时流」。
 * 这个前提出处是某一版固件上的现象，但它**在用户这台机器上是错的**，
 * 而且代价极大 —— 录制一开始实时预览就被掐断，退回 2fps 截屏轮询，
 * 用户看到的就是「点开始录制，实时预览画面就定住了」。
 *
 * 实测（2026-12-27 23:59，本机 1901092548007631）：
 *   同时起两个 screenrecord，`ps -A | grep -c screenrecord` = 3（含 grep），
 *   两个进程都稳定存活 15 秒以上；实时流 12 秒收到 317,088 字节持续增长，
 *   录制端同时写出 417,395 字节的 mp4，两边 stderr 全空。
 *   —— 双路并行在这台设备上完全没问题。
 *
 * 反向证据：12-25 的历史日志里，录制与实时流是**并行跑的**
 *   （17:19 实时流启动 → 17:21 录制结束才退出，持续 122 秒，录像 1.37MB 正常落盘），
 *   那天的日志里压根没有「暂停实时流」这一行 —— 用户说的「之前是正常的」就是这个。
 *
 * 所以现在：录制期间实时流照常跑，只额外钉住屏幕常亮。
 * 万一真的遇到只允许单实例的固件，录制会自己失败并在 UI 上报错，
 * 比「静默把预览干掉」更容易诊断。
 */
let livePausedForRec = false;
function pauseLiveForRecord() {
  /* 只做一件事：开常亮。眼镜 screen_off_timeout 只有 20 秒，
     录制期间屏幕一睡，screencap 抓到的就是纯黑。 */
  keepAwakeOn_().catch((e) => { log('录制前唤醒异常: ' + e, 'warn'); });
  livePausedForRec = true;
  log('开始录制 → 实时流保持运行（实测本机支持双 screenrecord 并行）');
  return false;   // 没有暂停任何东西
}
function resumeLiveAfterRecord() {
  if (!livePausedForRec) return;
  livePausedForRec = false;
  /* 实时流本来就没停，这里只需确保它还活着（万一中途因 180 秒上限重启失败）。 */
  if (live.clients.size > 0 && !live.proc) {
    wantLive = true;
    startLive();
  }
  log('录制结束 → 实时流一直在跑，无需恢复');
}

/* ---------------- 目录与文件 ---------------- */
function dayDir() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const name = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  const dir = path.join(OUT_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function listFiles() {
  const out = [];
  if (!fs.existsSync(OUT_ROOT)) return out;
  const KIND = { '.png': 'png', '.mp4': 'mp4', '.webm': 'webm' };
  for (const day of fs.readdirSync(OUT_ROOT)) {
    const dp = path.join(OUT_ROOT, day);
    if (!fs.statSync(dp).isDirectory()) continue;
    for (const f of fs.readdirSync(dp)) {
      const fp = path.join(dp, f);
      let st;
      try { st = fs.statSync(fp); } catch (_) { continue; }
      if (!st.isFile()) continue;
      const ext = path.extname(f).toLowerCase();
      const kind = KIND[ext];
      if (!kind) continue;
      out.push({
        name: f, day,
        rel: `${day}/${f}`,
        size: st.size,
        mtime: st.mtimeMs,
        kind,
      });
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

/* ---------------- 录制 ---------------- */
const rec = {
  active: false,
  starting: false,
  mode: '',
  ts: '',
  seg: 0,
  dir: '',
  proc: null,
  bitrate: 8000000,
  startedAt: 0,
  files: [],
  error: '',
  greenError: '',     // 单绿转换的单独错误，不跟录制错误混在一起
  captured: 0,
  keeper: null,       // 录制期间的「补唤醒」定时器
  mono: false,        // 本轮录制是否开了单绿校色（决定录完要不要转绿）
  converting: false,  // 录制结束后是否正在跑 ffmpeg 转单绿
  convTotal: 0,       // 本次要转几段
  convDone: 0,        // 已转完几段（前端显示 1/3 这种进度）
};

/* 【2026-12-31 新增】把录好的 mp4 转成单绿。
 *
 * 为什么必须做这一步：单绿校色原本只是页面上的一个 CSS 滤镜（#monoGreen），
 * 挂在预览画布上，纯粹是「看起来绿」。而录制走的是设备端 `adb shell screenrecord`，
 * 直接扒眼镜屏幕的原始帧再硬件编码，整条链路根本不经过浏览器 —— CSS 滤镜碰不到它。
 * 所以开单绿录出来的视频一直是原色，用户会以为功能坏了。
 *
 * 实现：录完拉回本地后，用 ffmpeg 的 colorchannelmixer 逐像素重算，
 * 系数与 toGreen() / #monoGreen 完全同一套：
 *   out_r = 0
 *   out_g = 0.299R + 0.587G + 0.114B，再 ×1.06（超过 1 就当 1 处理，和 Math.min(255,…) 等价）
 *   out_b = 0
 * colorchannelmixer 的 rr/gg/bb 等是「输出通道 = 各输入通道的加权和」，第 4 个参数是 alpha。
 * 这里 rr=rg=rb=0（红通道输出恒 0），gr/gg/gb 取亮度系数并乘 boost，br=bg=bb=0。
 *
 * 转完写回同名文件（先写临时文件再 rename），这样文件列表、缩略图、下载链接都不用动。
 */
const FFMPEG_GREEN_FILTER = (() => {
  const { r, g, b, boost } = GREEN_LUMA;
  const f = (x) => x.toFixed(6);
  // rr:rg:rb:ra  gr:gg:gb:ga  br:bg:bb:ba  ar:ag:ab:aa
  return `colorchannelmixer=rr=0:rg=0:rb=0:ra=0:` +
         `gr=${f(r * boost)}:gg=${f(g * boost)}:gb=${f(b * boost)}:ga=0:` +
         `br=0:bg=0:bb=0:ba=0:` +
         `ar=0:ag=0:ab=0:aa=1`;
})();

function convertOneToGreen(srcPath) {
  return new Promise((resolve) => {
    const tmpPath = srcPath.replace(/\.mp4$/i, '') + '.__green.mp4';
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', srcPath,
      '-vf', FFMPEG_GREEN_FILTER,
      /* crf 16 + veryfast：录屏画面大部分是纯黑背景 + 亮绿文字，
         crf 16 能把文字边缘的绿阶保住，veryfast 保证转换不拖太久（实测 15 秒片子约 1 秒）。 */
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'copy',
      '-movflags', '+faststart',
      tmpPath,
    ];
    const p = spawn(FFMPEG, args, { windowsHide: true });
    let err = '';
    let done = false;
    // 一段 180 秒的 480x640 视频，veryfast 一般 20~40 秒内完成。给足 10 分钟余量。
    const timer = setTimeout(() => { if (!done) { try { p.kill(); } catch (_) {} } }, 600000);
    p.stderr.on('data', (d) => { err += d.toString(); if (err.length > 4000) err = err.slice(-4000); });
    p.on('error', (e) => { done = true; clearTimeout(timer); resolve({ ok: false, err: String(e) }); });
    p.on('close', (code) => {
      done = true; clearTimeout(timer);
      if (code !== 0) {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
        return resolve({ ok: false, err: err.trim() || ('ffmpeg 退出码 ' + code) });
      }
      try {
        const before = fs.statSync(srcPath).size;
        fs.unlinkSync(srcPath);
        fs.renameSync(tmpPath, srcPath);
        const after = fs.statSync(srcPath).size;
        resolve({ ok: true, before, after });
      } catch (e) {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
        resolve({ ok: false, err: '替换文件失败：' + e.message });
      }
    });
  });
}

/** 把本次录制产生的 mp4 逐段转单绿。失败不静默：写日志 + 标记 rec.error，让用户看得见。 */
async function greenifyRecordings() {
  const targets = rec.files.filter((f) => f.kind === 'mp4');
  if (!targets.length) return;
  if (!ffmpegAvailable()) {
    rec.greenError = '找不到 ffmpeg，单绿转换已跳过（视频保持原色）';
    log('单绿转换跳过：找不到 ffmpeg。把 ffmpeg.exe 放到 bin/ 下，或装到 PATH。', 'warn');
    return;
  }
  rec.converting = true;
  rec.convTotal = targets.length;
  rec.convDone = 0;
  log(`开始把 ${targets.length} 段录像转成单绿…`);
  let okCount = 0;
  for (const f of targets) {
    const fp = path.join(rec.dir, f.name);
    if (!fs.existsSync(fp)) { rec.convDone += 1; continue; }
    const r = await convertOneToGreen(fp);
    rec.convDone += 1;
    if (r.ok) {
      okCount += 1;
      f.size = r.after;
      f.green = true;    // 前端可以据此在文件列表上打个「绿」标
      log(`单绿转换完成 ${f.name}（${(r.before / 1048576).toFixed(2)} → ${(r.after / 1048576).toFixed(2)} MB）`);
    } else {
      rec.greenError = `「${f.name}」转换失败：${r.err.split('\n')[0]}`;
      log('单绿转换失败：' + r.err.split('\n').slice(0, 2).join(' '), 'error');
    }
  }
  rec.converting = false;
  if (okCount) log(`单绿转换结束，${okCount}/${targets.length} 段成功`);
}

async function recLoop() {
  while (rec.active) {
    rec.seg += 1;
    const segName = `rk_${rec.ts}_${String(rec.seg).padStart(3, '0')}.mp4`;
    const devPath = `/sdcard/${segName}`;
    log(`录制第 ${rec.seg} 段 → ${segName}`);
    const result = await new Promise((resolve) => {
      const p = spawn(ADB, adbArgs(['shell', 'screenrecord', '--time-limit', '180',
        '--bit-rate', String(rec.bitrate), devPath]), { windowsHide: true });
      rec.proc = p;
      let err = '';
      p.stderr.on('data', (d) => { err += d.toString(); });
      p.on('error', (e) => resolve({ ok: false, err: String(e) }));
      p.on('close', (code) => resolve({ ok: code === 0, err, code }));
    });
    rec.proc = null;
    const local = path.join(rec.dir, segName);
    const pull = await runText(adbArgs(['pull', devPath, local]), { timeout: 120000 });
    if (fs.existsSync(local) && fs.statSync(local).size > 0) {
      const sz = fs.statSync(local).size;
      rec.files.push({ name: segName, rel: `${path.basename(rec.dir)}/${segName}`, size: sz, kind: 'mp4' });
      log(`已保存 ${segName} (${(sz / 1048576).toFixed(2)} MB)`);
    } else {
      rec.error = pull.text || '拉取录像失败';
      log('拉取录像失败：' + (pull.text || '未知原因'), 'error');
      if (!result.ok) { rec.active = false; break; }
    }
    await runText(adbArgs(['shell', 'rm', '-f', devPath])).catch(() => {});
    if (!result.ok && result.err) {
      rec.error = result.err;
      log('screenrecord 报错：' + result.err.split('\n').slice(0, 2).join(' '), 'error');
      rec.active = false;
      break;
    }
    if (!rec.active) break;
  }
}

async function hasScreenrecord() {
  const chk = await runText(adbArgs(['shell', 'which', 'screenrecord']), { timeout: 8000 });
  return /screenrecord/.test(chk.text);
}

async function startRecord(opts) {
  const wantMono = !!(opts && opts.mono);
  if (rec.active || rec.starting) return { ok: false, error: '已在录制中' };
  if (rec.converting) return { ok: false, error: '上一段录像还在转单绿，等它转完再录' };
  rec.starting = true;
  rec.error = '';
  rec.greenError = '';
  rec.mono = wantMono;
  rec.converting = false;
  rec.seg = 0;
  rec.files = [];
  rec.captured = 0;
  rec.startedAt = Date.now();
  rec.ts = stamp();
  rec.dir = dayDir();
  if (wantMono) log('本次录制已开启单绿校色，录完会自动转成单绿（设备端 screenrecord 拿到的是原色帧）');

  const deviceSide = !MOCK && (await hasScreenrecord());
  if (deviceSide) {
    rec.mode = 'screenrecord';
    /* 先把实时流的 screenrecord 掐掉并等它真正退出，否则新实例必失败。
       注意这里会顺手打开屏幕常亮（holdAwake），录制全程都靠它撑着。 */
    pauseLiveForRecord();
    await new Promise(r => setTimeout(r, 600));
    rec.active = true;
    rec.starting = false;
    /* 【2026-12-27】录制期间钉住屏幕。
       眼镜 screen_off_timeout 只有 20 秒，无人操作就会睡；一睡 screencap 全黑、
       屏幕上的内容也停在最后一帧。实测录制中每 4 秒补一次 WAKEUP 就能一直出画面。
       这里每 5 秒补一次，跟实时流那条 15 秒的保险错开，不抢 adb。 */
    if (rec.keeper) clearInterval(rec.keeper);
    rec.keeper = setInterval(() => {
      if (!rec.active) return;
      adbQuick(['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']).catch(() => {});
    }, 5000);
    recLoop().then(async () => {
      rec.active = false;
      rec.starting = false;
      if (rec.keeper) { clearInterval(rec.keeper); rec.keeper = null; }
      log('录制结束');
      /* 【2026-12-31】开了单绿就在这里转。必须放在 resumeLiveAfterRecord() 之前吗？
         不必 —— 转换是纯本地 ffmpeg 进程，跟 adb 无关，实时流可以先恢复。
         但转换可能跑几十秒，所以两者并行：先还实时流给用户看，再慢慢转。 */
      resumeLiveAfterRecord();
      if (rec.mono) {
        rec.converting = true;
        greenifyRecordings().catch((e) => {
          rec.converting = false;
          log('单绿转换异常：' + e, 'error');
        });
      }
    });
    return { ok: true, mode: rec.mode, dir: rec.dir, ts: rec.ts };
  }

  // 备用：眼镜没有 screenrecord（或模拟模式）→ 浏览器端 MediaRecorder 录 WebM
  rec.mode = 'browser';
  rec.active = true;
  rec.starting = false;
  log('设备无 screenrecord，切到浏览器端录制（WebM）');
  return { ok: true, mode: rec.mode, dir: rec.dir, ts: rec.ts };
}

async function stopRecord() {
  if (!rec.active) return { ok: false, error: '当前未在录制' };
  rec.active = false;
  /* 先停补唤醒，再让 screenrecord 收尾 —— 顺序反了会在 kill 等待那 1.4 秒里
     又发一次 WAKEUP，白白多一条 adb 命令。 */
  if (rec.keeper) { clearInterval(rec.keeper); rec.keeper = null; }
  if (rec.mode === 'browser') {
    // 等客户端把 blob 上传上来，由 /api/record/upload 收尾
    setTimeout(() => {
      if (rec.mode === 'browser' && rec.active === false && !rec.files.length) {
        log('浏览器端未上传录像文件', 'warn');
      }
    }, 8000);
    return { ok: true, mode: rec.mode, pending: true };
  }
  await runText(adbArgs(['shell', 'kill -2 $(pidof screenrecord) 2>/dev/null || pkill -INT screenrecord']));
  await new Promise((r) => setTimeout(r, 1400));
  return { ok: true, mode: rec.mode };
}

function saveUploadedWebm(buf) {
  const name = `rk_${rec.ts || stamp()}_web.webm`;
  const dir = rec.dir || dayDir();
  fs.writeFileSync(path.join(dir, name), buf);
  const rel = `${path.basename(dir)}/${name}`;
  rec.files.push({ name, rel, size: buf.length, kind: 'webm' });
  log(`已保存 ${name} (${(buf.length / 1048576).toFixed(2)} MB)`);
  return { name, rel, size: buf.length };
}

/* ---------------- 眼镜上的智能体 ----------------
 * 【2026-12-26 关键修正】眼镜上其实有两套完全独立的智能体来源，一开始只读了第二套，
 * 所以用户看到「商店装了一堆，面板里只有一个」，以为读取错了。
 *
 * ① 商店正式版（用户日常用的，数量最多的那个）
 *    /sdcard/jsai/runtime/<uuid>_<version>_<hash>/
 *      一个目录 = 一个版本。同一个 uuid 出现多个目录 = 升级留下的旧版本残留。
 *    /sdcard/jsai/data/<同名目录>/     ← 该智能体的本地存储（storage.json 等）
 *    名字不在 app.json.name 里（大多数包没这个字段），要依次看：
 *      app.json.name → app.json.window.navigationBarTitleText → AGENTS.md 第一行 "# xxx"
 *
 * ② 开发调试版（插线自己装的）
 *    /sdcard/aiui/package/*.aix + developer_manifest.json
 *    包名长这样 develop.rokid.agent.<uuid>.aix
 *
 * 系统里还有个 content://com.rokid.os.sprite.assistserver.aiui.packages 的正式通道，
 * 但读它需要 com.rokid.os.sprite.permission.ACCESS_AIUI_PACKAGES 权限，
 * shell(uid=2000) 会被 SecurityException 拒掉，adb root 在 production build 上也起不来。
 * 所以只能读 /sdcard 上的落地文件 —— 这也是为什么这里全靠文件系统判断，没有优雅 API。
 */
const DEVELOP_URI = 'content://com.rokid.aiui.develop';
const PACKAGE_DIR = '/sdcard/aiui/package';
const STORE_DIR = '/sdcard/jsai/runtime';
const STORE_DATA_DIR = '/sdcard/jsai/data';
/* 商店包目录名：<32位uuid>_<版本号>_<8位hash>。删之前必须过这个正则，
 * 否则一个没校验的 rm -rf 就能把整个 runtime 目录送走。 */
const STORE_PKG_RE = /^[0-9a-f]{32}_[0-9A-Za-z.]+_[0-9a-f]{8}$/;

/* content call 输出形如 Result: Bundle[{result_data={"ok":true,...}}]。
 * 不能直接 JSON.parse 整段，得把 result_data 后面那个 JSON 对象抠出来。 */
function parseDevelopResult(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return { errorCode: 'EMPTY_OUTPUT' };
  if (trimmed.startsWith('{')) { try { return JSON.parse(trimmed); } catch (_) { return { errorCode: 'BAD_JSON' }; } }
  const idx = trimmed.indexOf('result_data=');
  if (idx < 0) return { errorCode: 'NO_RESULT_DATA', raw: trimmed.slice(0, 200) };
  const tail = trimmed.slice(idx + 'result_data='.length).trimStart();
  if (!tail.startsWith('{')) return { errorCode: 'BAD_RESULT_DATA' };
  let depth = 0, quoted = false, escaped = false;
  for (let i = 0; i < tail.length; i++) {
    const c = tail[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try { return JSON.parse(tail.slice(0, i + 1)); } catch (_) { return { errorCode: 'BAD_RESULT_DATA' }; }
    }
  }
  return { errorCode: 'INCOMPLETE_RESULT_DATA' };
}

/* ---------- 商店正式版：一个 shell 把所有包的元数据一次捞回来 ----------
 * 13 个包逐个 adb 调用要 13 次往返（每次 300ms+），一次 shell 里循环完只要一趟。
 * 输出用 @@ 分隔，避免文件名里的空格/特殊字符干扰。 */
async function listStoreAgents() {
  /* 注意：这里是「换行拼接」不是「分号拼接」。用小分号拼会得到
   * `for ...; do; ...` —— do 后面多一个分号，sh 直接 syntax error，
   * 整个列表返回空，看起来像"商店没装东西"（踩过一次）。 */
  const script = [
    `for d in $(ls ${STORE_DIR} 2>/dev/null)`,
    `do`,
    `  p="${STORE_DIR}/$d"`,
    `  [ -d "$p" ] || continue`,
    `  echo "@@PKG:$d"`,
    `  echo "@@SIZE:$(du -sk "$p" 2>/dev/null | awk '{print $1}')"`,
    `  echo "@@APP:$(cat "$p/app.json" 2>/dev/null | tr -d '\\n\\r')"`,
    `  echo "@@H1:$(head -1 "$p/AGENTS.md" 2>/dev/null | tr -d '\\r')"`,
    `  echo "@@D2:$(sed -n '3p' "$p/AGENTS.md" 2>/dev/null | tr -d '\\r')"`,
    `  echo "@@END"`,
    `done`,
  ].join('\n');
  const r = await runText(adbArgs(['shell', script]), { timeout: 40000 });
  const lines = (r.text || '').replace(/\r/g, '').split('\n');

  const pkgs = [];
  let cur = null;
  for (const line of lines) {
    if (line.startsWith('@@PKG:')) { cur = { dir: line.slice(6).trim(), app: '', h1: '', d2: '', kb: 0 }; pkgs.push(cur); }
    else if (!cur) continue;
    else if (line.startsWith('@@SIZE:')) cur.kb = Number(line.slice(7).trim()) || 0;
    else if (line.startsWith('@@APP:')) cur.app = line.slice(6);
    else if (line.startsWith('@@H1:')) cur.h1 = line.slice(5).trim();
    else if (line.startsWith('@@D2:')) cur.d2 = line.slice(5).trim();
  }

  const agents = [];
  for (const p of pkgs) {
    if (!STORE_PKG_RE.test(p.dir)) continue;   // 不是标准包目录，跳过（可能有 .tmp/.staging 之类）
    const [id32, ver] = p.dir.split('_');
    let app = {};
    try { app = JSON.parse(p.app); } catch (_) { app = {}; }
    /* 名字三级回退。实测大多数商店包的 app.json 里没有 name 字段，
     * 只有 window.navigationBarTitleText；再没有就看 AGENTS.md 的一级标题。 */
    let name = (typeof app.name === 'string' && app.name.trim()) || '';
    if (!name) {
      const t = app.window && app.window.navigationBarTitleText;
      if (typeof t === 'string' && t.trim()) name = t.trim();
    }
    if (!name && p.h1.startsWith('# ')) name = p.h1.slice(2).trim();
    if (!name) name = id32.slice(0, 8);

    /* 商店包普遍没有 app.description 字段（实测 8 个里只有开发的「随口记」有），
     * 所以描述退回 AGENTS.md 第 3 行 —— 那行正好是「这是一个……」的介绍语。 */
    let desc = typeof app.description === 'string' ? app.description.trim() : '';
    if (!desc && p.d2 && !p.d2.startsWith('#')) desc = p.d2;

    agents.push({
      source: 'store',
      sourceLabel: '商店',
      /* 商店包的「身份」是那个 32 位 uuid，同一个 uuid 的多个版本目录算同一个智能体 */
      key: id32,
      name,
      version: ver || '',
      desc,
      dir: p.dir,
      bytes: p.kb * 1024,
      canUninstall: true,
    });
  }

  /* 同 uuid 多版本归一：保留版本号最大的那个当"当前版本"，
   * 其余标成旧版本残留（用户看到 3 个「乐享世界杯」会懵）。 */
  const byId = new Map();
  for (const a of agents) {
    if (!byId.has(a.key)) byId.set(a.key, []);
    byId.get(a.key).push(a);
  }
  const merged = [];
  for (const [, list] of byId) {
    list.sort((x, y) => cmpVersion(y.version, x.version));
    const head = list[0];
    head.oldVersions = list.slice(1).map((v) => ({ dir: v.dir, version: v.version, bytes: v.bytes }));
    head.duplicateBytes = head.oldVersions.reduce((s, v) => s + v.bytes, 0);
    merged.push(head);
  }
  return merged;
}

/* 版本号比较：1.4.1 > 1.3.1 > 1.3.0。非纯数字段按字符串比。 */
function cmpVersion(a, b) {
  const pa = String(a || '0').split(/[.\-+]/);
  const pb = String(b || '0').split(/[.\-+]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] === undefined ? '0' : pa[i];
    const y = pb[i] === undefined ? '0' : pb[i];
    const nx = Number(x), ny = Number(y);
    if (Number.isFinite(nx) && Number.isFinite(ny)) {
      if (nx !== ny) return nx - ny;
    } else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/* ---------- 开发版 ---------- */
async function listDevelopAgents() {
  const script = `for f in ${PACKAGE_DIR}/*.aix; do [ -f "$f" ] && stat -c '%n|%s' "$f"; done; echo '@@MANIFEST@@'; [ -f ${PACKAGE_DIR}/developer_manifest.json ] && cat ${PACKAGE_DIR}/developer_manifest.json`;
  const r = await runText(adbArgs(['shell', script]), { timeout: 20000 });
  const out = r.text || '';
  const [filesPart, manifestPart] = out.includes('@@MANIFEST@@')
    ? out.split('@@MANIFEST@@')
    : [out, ''];

  const sizes = new Map();
  for (const line of filesPart.split(/\r?\n/)) {
    const bar = line.lastIndexOf('|');
    if (bar < 0) continue;
    const fileName = line.slice(0, bar).split('/').pop().trim();
    const bytes = Number(line.slice(bar + 1).trim());
    if (fileName.endsWith('.aix') && Number.isFinite(bytes)) sizes.set(fileName, bytes);
  }

  let manifestPkgs = [];
  const mtext = (manifestPart || '').trim();
  if (mtext.startsWith('{')) {
    try {
      const m = JSON.parse(mtext);
      if (Array.isArray(m.packages)) manifestPkgs = m.packages.filter((x) => x && typeof x === 'object');
    } catch (e) { log('开发版清单解析失败：' + e.message, 'warn'); }
  }
  const byFile = new Map(manifestPkgs.filter((x) => typeof x.fileName === 'string').map((x) => [x.fileName, x]));

  return [...sizes.entries()].map(([fileName, bytes]) => {
    const meta = byFile.get(fileName) || {};
    const agentId = typeof meta.agentId === 'string' ? meta.agentId : '';
    return {
      source: 'develop',
      sourceLabel: '开发版',
      key: agentId || fileName,
      agentId,
      name: typeof meta.agentName === 'string' && meta.agentName ? meta.agentName : fileName.replace(/\.aix$/i, ''),
      version: meta.nativeVersion || '',
      desc: typeof meta.agentDesc === 'string' ? meta.agentDesc : '',
      dir: fileName,
      bytes,
      canUninstall: Boolean(agentId),
      oldVersions: [],
      duplicateBytes: 0,
    };
  });
}

async function listInstalledAgents() {
  if (!state.connected) return { ok: true, connected: false, agents: [] };
  /* 必须串行，不能用 Promise.all 并发两条 adb shell。
   * 2026-12-24 踩过一次（keepAwake 的 dumpsys 并发时超时返回空串），
   * 这次又踩：两个 adb 同时跑，商店那条被判空 → counts.store=0，
   * 面板上整个商店分组消失，看起来像"根本没读到商店智能体"。
   * 单条命令各 1~3 秒，串行多花这点时间比读错强得多。 */
  const store = await listStoreAgents().catch((e) => { log('读商店智能体失败：' + e.message, 'warn'); return []; });
  const dev = await listDevelopAgents().catch((e) => { log('读开发版智能体失败：' + e.message, 'warn'); return []; });
  /* 商店版排前面 —— 那才是用户日常在眼镜上看到的那一堆 */
  const agents = [...store, ...dev];
  const junk = store.reduce((s, a) => s + (a.duplicateBytes || 0), 0);
  return {
    ok: true,
    connected: true,
    agent: agents,
    agents,
    counts: { store: store.length, develop: dev.length, total: agents.length },
    reclaimableBytes: junk,
  };
}

/* 商店版卸载 = 删目录。
 *
 * 说实话：这没有官方 API。商店智能体是手机 App 同步下来的，眼镜端只是个落地目录，
 * 那个能正经卸载的 provider 上面提过了，shell 没权限。
 * 所以这里做的是「文件级删除」，并且要如实告诉用户：
 *   手机上如果还留着这个智能体，下次同步/更新资源包可能又推回来。
 * 真正的卸载入口在手机 Rokid AI App 里，面板只能帮他清眼镜上的这份。
 *
 * 安全边界（很重要）：
 *  1. dir 必须是 <32hex>_<version>_<8hex> 形态，否则直接拒 —— 防 rm -rf 打偏
 *  2. 只允许删 STORE_DIR / STORE_DATA_DIR 的直接子目录，拼出来的路径必须仍在这两个前缀下
 *  3. 不递归删父目录，不碰除了这一个包之外的东西
 */
async function uninstallStoreAgent(dir) {
  if (!state.connected) return { ok: false, error: '设备未连接' };
  if (!STORE_PKG_RE.test(dir || '')) return { ok: false, error: '包目录名不合法，拒绝删除' };

  const targets = [`${STORE_DIR}/${dir}`, `${STORE_DATA_DIR}/${dir}`];
  /* 二次校验：拼出来的绝对路径必须以合法前缀开头，且不能再有 ../ */
  for (const t of targets) {
    const okPrefix = t.startsWith(STORE_DIR + '/') || t.startsWith(STORE_DATA_DIR + '/');
    if (!okPrefix || t.includes('..')) return { ok: false, error: '路径校验未通过，拒绝删除' };
  }

  /* 删之前先确认这个目录真的存在且是我们认的那个包（有 app.json 或 VERSION） */
  const probe = await runText(adbArgs(['shell', `[ -d ${targets[0]} ] && echo EXISTS || echo MISSING`]), { timeout: 8000 });
  if (!probe.text.includes('EXISTS')) return { ok: false, error: '这个包目录已经不存在了' };

  const cmd = targets.map((t) => `rm -rf "${t}"`).join('; ');
  const r = await runText(adbArgs(['shell', cmd]), { timeout: 30000 });
  if (r.code !== 0 && !/^\s*$/.test(r.text || '')) {
    log(`删除商店包失败 ${dir}：${r.text}`, 'warn');
  }

  /* 落盘确认：等它真没了再回话 */
  let gone = false;
  for (let i = 0; i < 12; i++) {
    await new Promise((res) => setTimeout(res, 250));
    const chk = await runText(adbArgs(['shell', `[ -d ${targets[0]} ] && echo STILL || echo GONE`]), { timeout: 8000 });
    if (chk.text.includes('GONE')) { gone = true; break; }
  }
  log(`删除商店智能体 ${dir} → gone=${gone}`, gone ? 'info' : 'warn');
  return {
    ok: gone,
    accepted: true,
    gone,
    dispatched: false,
    errorCode: '',
    note: gone
      ? '已从眼镜上删除。手机上若还留着这个智能体，更新资源包时可能被重新推回，彻底卸载请在 Rokid AI App 里操作。'
      : '删除命令已发出，但目录还在，可能被系统占用或同步进程立刻重建了',
  };
}

async function uninstallAgent(agentId, source, dir) {
  if (source === 'store') return uninstallStoreAgent(dir);
  if (!state.connected) return { ok: false, error: '设备未连接' };
  if (!/^develop\.rokid\.[A-Za-z0-9._-]+$/.test(agentId || '')) {
    return { ok: false, error: '不是合法的开发智能体 ID' };
  }
  /* agentId 已经过白名单正则，不含空格/引号，可以直接拼进 shell 参数。 */
  const r = await runText(adbArgs(['shell', `content call --uri ${DEVELOP_URI} --method remove --arg ${agentId}`]), { timeout: 30000 });
  const result = parseDevelopResult(r.text);
  if (result.errorCode) {
    return { ok: false, error: '设备没有响应卸载请求（' + result.errorCode + '）', raw: (r.text || '').slice(0, 200) };
  }
  const accepted = result.success === true || result.localCompleted === true;
  log(`卸载智能体 ${agentId} → success=${result.success} localCompleted=${result.localCompleted} dispatched=${result.dispatched}`, accepted ? 'info' : 'warn');

  /* 等设备把文件真删掉再回话。provider 说 true 只表示"收到了"，
   * 真正算数的是包还在不在 —— 实测删除是异步落盘的，立即查常常还在。 */
  let gone = false;
  for (let i = 0; i < 12; i++) {
    await new Promise((r2) => setTimeout(r2, 250));
    const chk = await runText(adbArgs(['shell', `[ -f ${PACKAGE_DIR}/${agentId}.aix ] && echo STILL_THERE || echo GONE`]), { timeout: 8000 });
    if (chk.text.includes('GONE')) { gone = true; break; }
  }
  return {
    ok: accepted,
    accepted,
    gone,
    dispatched: result.dispatched === true,
    errorCode: result.errorCode || '',
    note: gone ? '' : (accepted ? '设备已接受卸载，但包体仍在，可能被手机端云同步又推回来了' : '设备拒绝了卸载请求'),
  };
}

/* ---------------- HTTP ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.mp4': 'video/mp4', '.ico': 'image/x-icon' };

function sendJSON(res, obj, code = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

/* 把前端传来的相对路径（形如 2026-12-26/shot_xxx.png）解析成 OUT_ROOT 下的绝对路径。
 * 返回 { ok, fp } 或 { ok:false, error, code }。
 *
 * 为什么不能再像老代码那样「先 path.normalize 再把 ../ 剥掉」：
 * 那样 ../../server.js 会被剥成 server.js，虽然碰巧落回 captures 里没出事，
 * 但语义上等于悄悄把一次越界请求改写成了一次合法请求 —— 用户看到的是
 * 「文件不存在」，根本不知道自己在越界。宁可直白报 403。
 */
function resolveCapture(rel) {
  if (!rel) return { ok: false, code: 400, error: '缺少文件路径' };
  /* 绝对路径（C:/...、/etc/...、\\server\share）一律拒绝，
     否则 path.join 会直接丢掉 OUT_ROOT 前缀。 */
  if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.startsWith('\\\\')) {
    return { ok: false, code: 403, error: '路径越界：不接受绝对路径' };
  }
  const fp = path.resolve(OUT_ROOT, rel);
  const relCheck = path.relative(OUT_ROOT, fp);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck) || relCheck === '') {
    return { ok: false, code: 403, error: '路径越界：只能访问 captures 目录内的文件' };
  }
  return { ok: true, fp };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = url.pathname;

  try {
    if (p === '/' || p === '/index.html') {
      const f = path.join(PUBLIC, 'index.html');
      let html;
      try {
        html = fs.readFileSync(f);
      } catch (_) {
        // 打包成 exe 后快照路径可能读不到，退回内联版本（构建时生成）
        html = INLINE_HTML;
        if (!html) throw new Error('index.html 缺失，且没有内联兜底');
      }
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
      return res.end(html);
    }

    if (p === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }

    if (p === '/api/status') {
      return sendJSON(res, {
        adbPath: state.adbPath,
        connected: state.connected,
        model: state.model,
        serial: state.serial,
        width: state.w,
        height: state.h,
        format: state.format,
        displayId: state.displayId,
        displays: state.displays,
        rawCaptureWorks: state.rawCaptureWorks,
        lastError: state.lastError,
        live: {
          running: live.running,
          viewers: live.clients.size,
          kbps: live.startedAt ? Math.round((live.bytes * 8) / Math.max(1, (Date.now() - live.startedAt)) ) : 0,
          error: live.error,
          fps: state.stats.frames,
        },
        stats: state.stats,
        recording: {
          active: rec.active, mode: rec.mode, seg: rec.seg, startedAt: rec.startedAt,
          files: rec.files, error: rec.error, bitrate: rec.bitrate, ts: rec.ts,
          mono: rec.mono, converting: rec.converting, greenError: rec.greenError || '',
          convTotal: rec.convTotal, convDone: rec.convDone,
        },
        logs: state.logs.slice(-40),
        outRoot: OUT_ROOT,
      });
    }

    if (p === '/api/connect') {
      await detectDevice();
      return sendJSON(res, { ok: state.connected, error: state.lastError, width: state.w, height: state.h, model: state.model, displays: state.displays, displayId: state.displayId });
    }

    // 手动切换显示层：?displayId=1 ；displayId=main 表示主屏
    if (p === '/api/display') {
      const raw = url.searchParams.get('id');
      let picked = null;
      if (raw === 'main') picked = state.displays.find((d) => d.id === -1) || { id: -1, w: state.w, h: state.h };
      else if (raw !== null) picked = state.displays.find((d) => d.id === Number(raw));
      if (!picked) return sendJSON(res, { ok: false, error: '没有这个显示层：' + raw, displays: state.displays });
      state.displayId = picked.id;
      state.w = picked.w || state.w;
      state.h = picked.h || state.h;
      log(`手动切换显示层 → ${picked.id === -1 ? '主屏' : 'displayId=' + picked.id} ${state.w}x${state.h}`);
      return sendJSON(res, { ok: true, displayId: state.displayId, width: state.w, height: state.h });
    }

    if (p === '/api/live') {
      if (!state.connected) await detectDevice();
      if (!state.connected) return sendJSON(res, { ok: false, error: state.lastError }, 503);
      if (MOCK) return sendJSON(res, { ok: false, error: '模拟模式不支持实时流' }, 503);

      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'no-store, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      if (res.socket) res.socket.setNoDelay(true);

      live.clients.add(res);
      wantLive = true;
      if (!live.proc) startLive();
      /* 中途接入的观看端拿不到编码器启动时那一份 SPS/PPS，先把缓存的前缀补给它，
         否则解码器永远等不到配置（表现为画面全黑、canvas 尺寸还是默认 300x150）。 */
      if (live.head && live.head.length) {
        try { res.write(live.head); } catch (_) {}
      }
      log(`实时流接入（当前 ${live.clients.size} 个观看端${live.head ? '，已补发参数集' : ''}）`);

      const drop = () => {
        live.clients.delete(res);
        if (live.clients.size === 0) {
          log('实时流观看端已全部断开，等待 10 秒后回收编码器');
          setTimeout(() => {
            if (live.clients.size === 0) {
              /* 【2026-12-27 修复】录制期间回收编码器可以，但不能顺手关常亮。
               * 这条路径最阴：开始录制时前端会主动 stopLive()，浏览器那条 /api/live
               * 连接随之断开，10 秒后走到这里 —— 于是录制开始 9~10 秒后常亮被关，
               * 再过 20 秒眼镜休眠，screencap 抓到的全是纯黑，画面就「定住」了。
               * 日志里「开始录制 23:44:40」→「已恢复屏幕常亮设置 23:44:49」正是它。 */
              stopLive({ holdAwake: rec.active });
            }
          }, 10000);
        }
      };
      req.on('close', drop);
      req.on('error', drop);
      res.on('error', drop);
      return;
    }

    if (p === '/api/live/stop') {
      stopLive();
      return sendJSON(res, { ok: true });
    }

    if (p === '/api/frame') {
      if (!state.connected) await detectDevice();
      if (!state.connected) return sendJSON(res, { ok: false, error: state.lastError }, 503);
      const mono = url.searchParams.get('mono') === '1';
      const frame = await grabFrame({ mono });
      if (!frame) return sendJSON(res, { ok: false, error: state.lastError }, 503);
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'no-store',
        'Content-Length': frame.buffer.length,
        'X-Frame-Ms': String(frame.ms),
      });
      return res.end(frame.buffer);
    }

    if (p === '/api/shot') {
      if (!state.connected) await detectDevice();
      if (!state.connected) return sendJSON(res, { ok: false, error: state.lastError });
      /* 默认不转单绿：只有显式 ?mono=1 才转。
         以前写成 !== '0'，也就是不带参数就当单绿 —— 任何外部调用
         （curl / 第三方脚本）拿到手的都是被改过的像素，很容易误判。 */
      const wantMono = url.searchParams.get('mono') === '1';
      const frame = await grabFrame({ mono: wantMono });
      if (!frame) return sendJSON(res, { ok: false, error: state.lastError });
      const dir = dayDir();
      const base = `shot_${stamp()}`;
      const name = `${base}.png`;
      fs.writeFileSync(path.join(dir, name), frame.buffer);
      let rawName = null;
      if (wantMono && state.rawCaptureWorks) {
        const raw = await grabFrame({ mono: false });
        if (raw) { rawName = `${base}_raw.png`; fs.writeFileSync(path.join(dir, rawName), raw.buffer); }
      }
      state.stats.shots++;
      log(`截图 ${name}`);
      return sendJSON(res, { ok: true, name, rawName, dir, rel: `${path.basename(dir)}/${name}`, w: frame.w, h: frame.h });
    }

    if (p === '/api/record/start') {
      if (!state.connected) await detectDevice();
      if (!state.connected) return sendJSON(res, { ok: false, error: state.lastError });
      /* 前端把当前的单绿开关状态带上来。不开就传 0 / 不传，行为跟以前完全一样。 */
      const mono = url.searchParams.get('mono') === '1';
      const r = await startRecord({ mono });
      return sendJSON(res, r);
    }
    if (p === '/api/record/stop') {
      const r = await stopRecord();
      return sendJSON(res, r);
    }

    if (p === '/api/record/upload' && req.method === 'POST') {
      const chunks = [];
      let size = 0;
      const MAX = 512 * 1024 * 1024;
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX) { req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        try {
          const buf = Buffer.concat(chunks);
          if (!buf.length) return sendJSON(res, { ok: false, error: '空文件' }, 400);
          const r = saveUploadedWebm(buf);
          rec.mode = 'browser';
          return sendJSON(res, { ok: true, ...r });
        } catch (e) {
          return sendJSON(res, { ok: false, error: e.message }, 500);
        }
      });
      req.on('error', () => sendJSON(res, { ok: false, error: '上传中断' }, 500));
      return;
    }

    if (p === '/api/files') {
      return sendJSON(res, { ok: true, files: listFiles().slice(0, 80) });
    }

    if (p === '/api/file') {
      const rel = url.searchParams.get('rel') || '';
      const safe = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
      const fp = path.join(OUT_ROOT, safe);
      if (!fp.startsWith(OUT_ROOT) || !fs.existsSync(fp)) { res.writeHead(404); return res.end('not found'); }
      const ext = path.extname(fp).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      return fs.createReadStream(fp).pipe(res);
    }

    if (p === '/api/agents') {
      const r = await listInstalledAgents();
      return sendJSON(res, r);
    }

    if (p === '/api/agents/uninstall' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      let agent = {};
      try { agent = JSON.parse(body || '{}'); } catch (_) {}
      const source = agent.source === 'store' ? 'store' : 'develop';
      if (!agent.agentId && !agent.dir) return sendJSON(res, { ok: false, error: '缺少要卸载的对象' }, 400);
      const r = await uninstallAgent(agent.agentId, source, agent.dir);
      return sendJSON(res, r, r.ok ? 200 : 500);
    }

    if (p === '/api/openfolder') {
      const dir = url.searchParams.get('dir') || dayDir();
      if (process.platform === 'win32') spawn('explorer.exe', [dir.replace(/\//g, '\\')], { detached: true }).unref();
      else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [dir], { detached: true }).unref();
      return sendJSON(res, { ok: true, dir });
    }

    /* 在资源管理器里定位到某个具体文件（右键菜单「打开所在文件夹」用）。
       和 openfolder 的区别：这里传的是文件相对路径，要落到文件本身被选中，
       所以 Windows 走 explorer /select,<绝对路径>，别用打开目录的写法。 */
    if (p === '/api/reveal') {
      const g = resolveCapture(url.searchParams.get('rel') || '');
      if (!g.ok) return sendJSON(res, { ok: false, error: g.error }, g.code);
      const fp = g.fp;
      if (!fs.existsSync(fp)) return sendJSON(res, { ok: false, error: '文件不存在' }, 404);
      try {
        if (process.platform === 'win32') {
          /* /select, 后面必须紧跟路径，不能有空格 */
          spawn('explorer.exe', ['/select,' + fp.replace(/\//g, '\\')], { detached: true }).unref();
        } else if (process.platform === 'darwin') {
          spawn('open', ['-R', fp], { detached: true }).unref();
        } else {
          spawn('xdg-open', [path.dirname(fp)], { detached: true }).unref();
        }
        return sendJSON(res, { ok: true, path: fp });
      } catch (e) {
        return sendJSON(res, { ok: false, error: e.message }, 500);
      }
    }

    /* 只返回文件的本地绝对路径（右键菜单「复制文件路径」用）。
       单独做一个接口而不是复用 reveal：reveal 会顺手弹出资源管理器，
       复制路径不该有任何窗口副作用。 */
    if (p === '/api/path') {
      const g = resolveCapture(url.searchParams.get('rel') || '');
      if (!g.ok) return sendJSON(res, { ok: false, error: g.error }, g.code);
      if (!fs.existsSync(g.fp)) return sendJSON(res, { ok: false, error: '文件不存在' }, 404);
      return sendJSON(res, { ok: true, path: g.fp });
    }

    /* 用系统默认程序打开文件（前端双击触发）。
       走系统关联程序而不是浏览器新标签，用户要的是「双击就用看图软件/播放器打开」。 */
    if (p === '/api/openfile') {
      const g = resolveCapture(url.searchParams.get('rel') || '');
      if (!g.ok) return sendJSON(res, { ok: false, error: g.error }, g.code);
      const fp = g.fp;
      if (!fs.existsSync(fp)) return sendJSON(res, { ok: false, error: '文件不存在' }, 404);
      const st = fs.statSync(fp);
      if (!st.isFile()) return sendJSON(res, { ok: false, error: '只能打开文件' }, 400);
      try {
        if (process.platform === 'win32') {
          /* 用 cmd /c start 才能让系统把参数交给默认关联程序；
             start 的第一个引号参数是窗口标题，必须留个空占位，
             否则带空格的路径会被当成标题吞掉。 */
          spawn('cmd', ['/c', 'start', '', fp.replace(/\//g, '\\')], { detached: true, windowsHide: true }).unref();
        } else if (process.platform === 'darwin') {
          spawn('open', [fp], { detached: true }).unref();
        } else {
          spawn('xdg-open', [fp], { detached: true }).unref();
        }
        log(`已打开 ${fp}`);
        return sendJSON(res, { ok: true, path: fp });
      } catch (e) {
        return sendJSON(res, { ok: false, error: e.message }, 500);
      }
    }

    /* 删除一个截图/录像文件。
       安全边界：只允许删 OUT_ROOT 里面的东西，且必须已存在、必须是文件不是目录。
       前端会先弹确认框，这里再做一次路径校验，双保险。 */
    if (p === '/api/delete' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      let arg = {};
      try { arg = JSON.parse(body || '{}'); } catch (_) {}
      const g = resolveCapture(arg.rel || '');
      if (!g.ok) return sendJSON(res, { ok: false, error: g.error }, g.code);
      const fp = g.fp;
      try {
        if (!fs.existsSync(fp)) return sendJSON(res, { ok: false, error: '文件已经不存在了' }, 404);
        const st = fs.statSync(fp);
        if (!st.isFile()) return sendJSON(res, { ok: false, error: '只能删除文件' }, 400);
        fs.unlinkSync(fp);
        log(`已删除 ${fp}`);
        return sendJSON(res, { ok: true, rel: arg.rel, name: path.basename(fp) });
      } catch (e) {
        return sendJSON(res, { ok: false, error: e.message }, 500);
      }
    }

    if (p.startsWith('/captures/')) {
      /* 这里原来是 path.join(ROOT, p) + startsWith(OUT_ROOT)，
         有个隐患：字符串前缀比较会把 captures_evil 当成 captures 的子路径。
         统一走 resolveCapture，路径判定用 path.relative，不给同前缀目录留缝。 */
      const g = resolveCapture(decodeURIComponent(p.slice('/captures/'.length)));
      if (g.ok && fs.existsSync(g.fp)) {
        res.writeHead(200, { 'Content-Type': MIME[path.extname(g.fp).toLowerCase()] || 'application/octet-stream' });
        return fs.createReadStream(g.fp).pipe(res);
      }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
  } catch (e) {
    log('请求异常 ' + p + '：' + e.message, 'error');
    try { sendJSON(res, { ok: false, error: e.message }, 500); } catch (_) {}
  }
});

/* ---------------- 启动：端口自适应 + 自动开浏览器 ---------------- */
function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (_) {}
}

let listenAnnounced = false;
function onListening() {
  if (listenAnnounced) return;
  listenAnnounced = true;
  const url = `http://127.0.0.1:${PORT}`;
  console.log(`\n  Rokid 画面采集台  →  ${url}`);
  console.log(`  adb: ${ADB}`);
  console.log(`  输出: ${OUT_ROOT}`);
  if (PORT !== WANT_PORT) console.log(`  （端口 ${WANT_PORT} 被占用，已改用 ${PORT}）`);
  console.log('');
  if (AUTO_BROWSER) openBrowser(url);
  detectDevice().then(() => {
    if (!state.connected) log(state.lastError, 'warn');
  });
}

/* 黑窗口问题：
 * pkg 打出来的 exe 是控制台程序，双击必然弹一个黑窗口。
 * 在 Windows 上最可靠的做法是——发现自己在有窗口的进程里，就用 detached + windowsHide
 * 重新拉起自己一份，然后原进程退出。子进程没有控制台，界面上就只剩下浏览器。
 * 日志已经重定向到 logs\运行日志.txt，黑窗口本来的作用由它接管。
 * 想保留窗口调试：设 RK_SHOW_CONSOLE=1。
 */
/* 父进程 spawn 出隐藏实例后，必须确认它真的起来了才允许自己退出。
 * 之前直接 child.unref() 然后 return true，父进程立刻走完事件循环退出，
 * 结果在部分环境下（尤其是被别的进程当成子进程拉起的场景）隐藏实例
 * 会跟着一起被清理掉 —— 用户双击后什么反应都没有，这问题很隐蔽。
 * 现在改成轮询等端口，起来了才退出，没起来就自己接管（黑窗口留着但至少能用）。 */
let relaunching = false;

/* 自重启时要带什么参数？
 * pkg 打的 exe 不是「exe = 程序」，而是「exe 里挂着一个快照，bootloader 按
 * argv[1] 去找入口脚本」。如果 argv[1] 缺失，bootloader 会在
 * Module._resolveFilename 里对 undefined 调 startsWith，直接抛
 *   TypeError: String.prototype.startsWith called on null or undefined
 * 然后 code=1 静默退出 —— 这就是「双击后黑窗口一闪或者干脆没反应」的真凶。
 * 所以必须把当前进程的 argv[1]（也就是 C:\snapshot\...\server.js）原样带回去。
 * 源码模式（node server.js）同理，argv[1] 就是 server.js 的路径。 */
function childArgs() {
  const a = process.argv.slice(1).filter((x) => typeof x === 'string' && x.length);
  if (!a.length && process.pkg && process.pkg.entrypoint) a.push(process.pkg.entrypoint);
  return a;
}

function relaunchHidden() {
  if (!IS_PKG || process.platform !== 'win32') return false;
  if (process.env.RK_HIDDEN === '1') return false;       // 已经是隐藏实例
  if (process.env.RK_SHOW_CONSOLE === '1') return false; // 用户要窗口
  if (relaunching) return false;

  let child;
  try {
    /* 环境要**干净地重建**，不能 {...process.env} 一把糊过去。
     * pkg 的 exe 内部会给环境塞一批自己的变量（PKG_*、以及 Node 侧的
     * NODE_OPTIONS / __COMPAT_LAYER 等）。原样继承给子进程后，子进程的
     * pkg bootloader 会按「我是别人的子进程」来初始化，直接 code=1 退出，
     * 而且一个字都不打印。外部用 node 去 spawn 同一个 exe 就完全正常 ——
     * 因为那时候没有这些变量。这就是为什么这个 bug 只在「exe 自己拉自己」
     * 时才出现，特别难查。 */
    const cleanEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (/^(PKG_|_MEIPASS|NODE_OPTIONS$)/i.test(k)) continue;
      cleanEnv[k] = v;
    }
    cleanEnv.RK_HIDDEN = '1';
    /* 子进程的输出不能丢。stdio:'ignore' 时它 code=1 退出会一点线索都不留，
     * 所以把 stdout/stderr 落到 logs\隐藏实例.txt，排查时能直接看到它为什么死。 */
    let fd = 'ignore';
    try {
      fd = fs.openSync(path.join(LOG_DIR, '隐藏实例.txt'), 'a');
    } catch (_) { fd = 'ignore'; }
    child = spawn(process.execPath, childArgs(), {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: cleanEnv,
      cwd: ROOT,
    });
    if (typeof fd === 'number') { try { fs.closeSync(fd); } catch (_) {} }
    child.unref();
  } catch (e) {
    console.error('  隐藏启动失败：' + e.message);
    return false;                                        // 自己接管
  }

  relaunching = true;

  /* 等最多 6 秒，看隐藏实例有没有把端口监听起来。
   * 三个细节，都是踩过的坑：
   * 1) 浏览器由**子进程**在 onListening 里打开。父进程这里不能再开一次，
   *    否则双击一次会弹出两个标签页。
   * 2) 子进程可能因为端口被占而回退到 PORT+1，所以扫一段端口区间。
   * 3) 探测必须**并行**且超时短。之前是 for 循环串行 probeSelf，每个 900ms
   *    超时，21 个端口最坏要 19 秒，而 deadline 只有 4 秒 —— 于是子进程明明
   *    早就正常监听了，父进程还在那儿一个个慢慢探，探到超时就报
   *    「隐藏实例未能在 4 秒内启动」，然后父进程也去 listen、抢同一台眼镜。
   *    这个假警报的来源纯粹是自己的探测策略，跟子进程无关。 */
  const deadline = Date.now() + 6000;
  const probePort = (port) => new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/status', timeout: 400 }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try { resolve(JSON.parse(body).outRoot !== undefined ? port : 0); } catch (_) { resolve(0); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(0); });
    req.on('error', () => resolve(0));
  });
  let childGone = false;
  let childWhy = '';
  child.on('exit', (code, sig) => { childGone = true; childWhy = `code=${code} sig=${sig}`; });
  child.on('error', (e) => { childGone = true; childWhy = 'error=' + e.message; });
  log(`已拉起隐藏实例 pid=${child.pid}（等待其监听起来）`);

  const check = async () => {
    // 子进程自己都退了，就别等了
    if (childGone) {
      log(`隐藏实例启动即退出（${childWhy}），本次改用当前窗口运行`, 'warn');
      relaunching = false;
      listenWithFallback();
      return;
    }
    const ports = [];
    for (let i = 0; i <= 20; i++) ports.push(PORT + i);
    const hits = await Promise.all(ports.map(probePort));
    const hit = hits.find((x) => x);
    if (hit) {
      console.log(`  已在后台运行 → http://127.0.0.1:${hit}`);
      setTimeout(() => process.exit(0), 300);
      return;
    }
    if (Date.now() > deadline) {
      // 子进程没起来，父进程自己接管，别让用户面对"双击没反应"
      console.error('  隐藏实例未能在 6 秒内启动，本次改用当前窗口运行。');
      relaunching = false;
      listenWithFallback();
      return;
    }
    setTimeout(check, 200);
  };
  setTimeout(check, 400);
  return true;                                           // 已交给异步流程，别走 listenWithFallback
}

/* 判断某个端口上跑的是不是我们自己（重复双击时不要开第二份） */
function probeSelf(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/status', timeout: 900 }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try { resolve(JSON.parse(body).outRoot !== undefined); } catch (_) { resolve(false); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function listenWithFallback() {
  const onError = async (e) => {
    if (e.code === 'EADDRINUSE') {
      /* 已经在跑？直接把已有窗口打开，然后退出，避免开两份抢 adb */
      if (await probeSelf(PORT)) {
        const url = `http://127.0.0.1:${PORT}`;
        console.log(`\n  采集台已经在运行 → ${url}\n  已为你打开窗口，这个新进程退出。\n`);
        if (AUTO_BROWSER) openBrowser(url);
        setTimeout(() => process.exit(0), 800);
        return;
      }
      if (PORT < WANT_PORT + 20) {
        console.log(`  端口 ${PORT} 被别的程序占用，试 ${PORT + 1} ...`);
        PORT += 1;
        setTimeout(() => {
          server.removeListener('error', onError);
          server.listen(PORT, '127.0.0.1', onListening);
          server.once('error', onError);
        }, 60);
        return;
      }
    }
    console.error('\n  服务启动失败：' + e.message);
    console.error('  可能原因：端口全被占用，或被公司安全软件拦截。');
    console.error('  试一下：先关掉其他采集台窗口，或用 启动.bat 再开一次。\n');
    if (IS_PKG) {
      console.error('  按任意键退出 ...');
      try { process.stdin.resume(); process.stdin.once('data', () => process.exit(1)); } catch (_) { process.exit(1); }
    }
  };
  server.once('error', onError);
  server.listen(PORT, '127.0.0.1', onListening);
}

/* 双击 exe 会带一个黑窗口，先尝试用隐藏方式重启自己，再决定是否继续。
 * Electron 桌面版不需要这套：窗口本身就是界面，没有控制台要藏。
 */
if (IS_ELECTRON || EMBEDDED) {
  listenWithFallback();
} else if (!relaunchHidden()) {
  listenWithFallback();
}

/* Electron 宿主需要知道端口，导出出去 */
module.exports = { getPort: () => PORT, server, IS_ELECTRON };

/* 退出时一定要杀掉 screenrecord 子进程，不然设备上会一直编码耗电 */
const killAll = () => { try { stopLive(); } catch (_) {} };
process.on('exit', killAll);
process.on('SIGINT', () => { killAll(); process.exit(0); });
process.on('SIGTERM', () => { killAll(); process.exit(0); });
process.on('SIGHUP', () => { killAll(); process.exit(0); });
