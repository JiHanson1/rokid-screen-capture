/**
 * 构建脚本：把 public/index.html 内联成模块 + 打包成单文件 exe
 *
 * 为什么要内联？
 * pkg 打包后 __dirname 指向虚拟快照 C:\snapshot\...，某些情况下 readFileSync 读不到，
 * 页面就会 500。内联成 JS 字符串交给 pkg 静态分析，100% 能进包。
 *
 * 用法：node build.js
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = __dirname;
const htmlPath = path.join(ROOT, 'public', 'index.html');
const outJs = path.join(ROOT, 'inline-html.js');

if (!fs.existsSync(htmlPath)) {
  console.error('找不到 public/index.html');
  process.exit(1);
}

const html = fs.readFileSync(htmlPath, 'utf8');
fs.writeFileSync(
  outJs,
  '// 自动生成，请勿手工修改。构建时由 build.js 从 public/index.html 内联。\n' +
    'module.exports = ' + JSON.stringify(html) + ';\n',
  'utf8'
);
console.log(`已内联 index.html → inline-html.js (${(html.length / 1024).toFixed(1)} KB)`);

// 确保 bin/ 里的 adb 齐全
const binDir = path.join(ROOT, 'bin');
const need = ['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll'];
const miss = need.filter((f) => !fs.existsSync(path.join(binDir, f)));
if (miss.length) {
  console.warn(`[!] bin/ 缺少：${miss.join(', ')}`);
  console.warn('    别人拿到后如果没有装 Android SDK，会连不上眼镜。');
} else {
  console.log('bin/ 中 adb 依赖齐全');
}

const distDir = path.join(ROOT, 'dist');
fs.mkdirSync(distDir, { recursive: true });

const outExe = path.join(distDir, 'RokidCapture.exe');
console.log('开始打包 exe，第一次会下载 Node 基础镜像，可能要几分钟…');
execSync(
  `npx pkg server.js --target node18-win-x64 --output "${outExe}"`,
  { stdio: 'inherit', cwd: ROOT }
);

const size = fs.statSync(outExe).size;
console.log(`\n完成：dist/RokidCapture.exe  ${(size / 1048576).toFixed(1)} MB`);

/* 不要把 rcedit 加到这里。
 * pkg 打的 exe 末尾挂着它自己的快照数据段，rcedit 改写资源节时会把它写坏，
 * 现象是启动直接报 `Pkg: Error reading from file.`，而且不会给出任何线索。
 * 图标走桌面快捷方式（建桌面图标.ps1 里的 IconLocation）就够了。 */

console.log('分发时把 dist/RokidCapture.exe 和 bin/ 文件夹放在一起。');
