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
const AUTO_BROWSER = process.env.NO_BROWSER !== '1';

/* 打包成 exe 时 __dirname 会指向 pkg 的虚拟快照，不能用来放输出文件。
 * - APP_DIR：程序资源（public / bin）所在位置，源码模式就是本目录，exe 模式是快照内
 * - ROOT：用户的当前目录，captures 和日志写这里，exe 模式取 exe 所在文件夹
 */
const IS_PKG = typeof process.pkg !== 'undefined';
const APP_DIR = __dirname;
const ROOT = IS_PKG ? path.dirname(process.execPath) : __dirname;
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

/** 转成真·单绿：亮度映射到绿色通道，红蓝归零 */
function toGreen(w, h, rgba) {
  const out = Buffer.alloc(rgba.length);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    const lum = (0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2]) | 0;
    const g = Math.min(255, Math.round(lum * 1.06));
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
 * 列出设备上所有 display，逐个抓一帧看有没有内容。
 * wm size / dumpsys display 在部分固件上不可靠，所以以「能不能抓到非空像素」为准。
 */
async function probeDisplays(serial) {
  const found = [];
  // 候选 displayId：0 是主屏，1-4 覆盖常见的副屏/HUD 层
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
    found.push({
      key,
      id: id === null ? -1 : id,
      w: p.w, h: p.h,
      format: p.format,
      lit,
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

async function keepAwakeOn_() {
  if (keepAwakeOn || MOCK || !state.connected) return;
  keepAwakeOn = true;
  try {
    keepAwakePrev = await adbQuick(['shell', 'settings', 'get', 'global', 'stay_on_while_plugged_in']);
    await adbQuick(['shell', 'svc', 'power', 'stayon', 'true']);
    await adbQuick(['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
    log('已开启屏幕常亮（看画面时防止眼镜休眠）');
  } catch (e) { log('开启常亮失败: ' + e, 'warn'); }
  /* 保险：编码器中途因任何原因断了，只要还有人在看就补一次唤醒 */
  if (!keepAwake.timer) {
    keepAwake.timer = setInterval(() => {
      if (live.clients.size > 0) adbQuick(['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
    }, 15000);
  }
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
  /* 常亮必须 await。以前这里是「不 await 直接往下走」，screenrecord 与三条
     settings/svc/input 的 adb shell 会话在同一个 adb server 上并发起跑，
     眼镜端 exec-out 会被顶掉，本地立刻拿到 code=5、0 字节、stderr 空，
     然后 cleanup→重启→再被顶掉，形成「画面永远 0 帧」的死循环。
     而单独手动跑 screenrecord 完全正常，所以特别难查。 */
  Promise.resolve(keepAwakeOn_()).catch(() => {});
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
      keepAwakeOff_();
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

function stopLive() {
  wantLive = false;
  const p = live.proc;
  live.proc = null;
  live.running = false;
  live.fails = 0;          // 下次重新开始时退避计数归零
  live.restarts = 0;
  if (p) { try { p.kill(); } catch (_) {} }
  for (const c of live.clients) { try { c.end(); } catch (_) {} }
  live.clients.clear();
  keepAwakeOff_();
}
let wantLive = false;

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
  captured: 0,
};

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

async function startRecord() {
  if (rec.active || rec.starting) return { ok: false, error: '已在录制中' };
  rec.starting = true;
  rec.error = '';
  rec.seg = 0;
  rec.files = [];
  rec.captured = 0;
  rec.startedAt = Date.now();
  rec.ts = stamp();
  rec.dir = dayDir();

  const deviceSide = !MOCK && (await hasScreenrecord());
  if (deviceSide) {
    rec.mode = 'screenrecord';
    rec.active = true;
    rec.starting = false;
    recLoop().then(() => { rec.active = false; rec.starting = false; log('录制结束'); });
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

/* ---------------- HTTP ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.mp4': 'video/mp4', '.ico': 'image/x-icon' };

function sendJSON(res, obj, code = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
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
          setTimeout(() => { if (live.clients.size === 0) stopLive(); }, 10000);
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
      const wantMono = url.searchParams.get('mono') !== '0';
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
      const r = await startRecord();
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

    if (p === '/api/openfolder') {
      const dir = url.searchParams.get('dir') || dayDir();
      if (process.platform === 'win32') spawn('explorer.exe', [dir.replace(/\//g, '\\')], { detached: true }).unref();
      else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [dir], { detached: true }).unref();
      return sendJSON(res, { ok: true, dir });
    }

    if (p.startsWith('/captures/')) {
      const fp = path.join(ROOT, decodeURIComponent(p));
      if (fp.startsWith(OUT_ROOT) && fs.existsSync(fp)) {
        res.writeHead(200, { 'Content-Type': MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream' });
        return fs.createReadStream(fp).pipe(res);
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

/* 双击 exe 会带一个黑窗口，先尝试用隐藏方式重启自己，再决定是否继续 */
if (!relaunchHidden()) {
  listenWithFallback();
}

/* 退出时一定要杀掉 screenrecord 子进程，不然设备上会一直编码耗电 */
const killAll = () => { try { stopLive(); } catch (_) {} };
process.on('exit', killAll);
process.on('SIGINT', () => { killAll(); process.exit(0); });
process.on('SIGTERM', () => { killAll(); process.exit(0); });
process.on('SIGHUP', () => { killAll(); process.exit(0); });
