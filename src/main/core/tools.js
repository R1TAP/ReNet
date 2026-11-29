const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createAdbRunner } = require('./adb-server');

const developmentRoot = path.resolve(__dirname, '..', '..', '..');
const resourceRoot = process.resourcesPath || developmentRoot;
const adbFiles = ['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll'];
const clientVersions = new Map();
let managedAdbRoot;
let managedAdb;

function setManagedAdbRoot(location) {
  managedAdbRoot = location;
}

function persistentBundledAdb(adb) {
  if (!managedAdbRoot) return adb;
  if (managedAdb) return managedAdb;
  const files = adbFiles.map(name => fs.readFileSync(path.join(path.dirname(adb), name)));
  const hashes = files.map(file => createHash('sha256').update(file).digest('hex'));
  // Include the whole tool set in its identity, including the two Windows DLLs.
  const toolset = path.join(managedAdbRoot, createHash('sha256').update(hashes.join('')).digest('hex').slice(0, 24));
  fs.mkdirSync(toolset, { recursive: true });
  for (const [index, name] of adbFiles.entries()) {
    const target = path.join(toolset, name);
    if (isFile(target) && fs.readFileSync(target).equals(files[index])) continue;
    const temporary = target + '.tmp';
    fs.writeFileSync(temporary, files[index]);
    fs.renameSync(temporary, target);
  }
  managedAdb = path.join(toolset, 'adb.exe');
  return managedAdb;
}

function isFile(file) {
  return Boolean(file && fs.statSync(file, { throwIfNoEntry: false })?.isFile());
}

function bundledFile(name) {
  const candidates = [
    path.join(resourceRoot, 'bin', name),
    path.join(developmentRoot, 'bin', name)
  ];
  return candidates.find(isFile);
}

function resolveAdbPath(config) {
  if (config.adbMode === 'custom') {
    const location = config.customAdbPath;
    const info = location && fs.statSync(location, { throwIfNoEntry: false });
    if (info?.isFile() && path.extname(location).toLowerCase() === '.exe') return location;
    if (info?.isDirectory()) {
      const adb = path.join(location, 'adb.exe');
      if (isFile(adb)) return adb;
    }
    throw new Error('找不到自定义 adb.exe，请检查文件或目录路径。');
  }
  if (config.adbMode === 'system') {
    const folders = (process.env.PATH || '').split(path.delimiter).map(value => value.trim().replace(/^"|"$/g, ''));
    const candidates = folders.filter(folder => path.isAbsolute(folder)).map(folder => path.join(folder, 'adb.exe'));
    const adb = candidates.find(isFile);
    if (adb) return adb;
    throw new Error('系统 PATH 中没有 adb.exe。请选择内置 ADB 或指定文件。');
  }
  const adb = bundledFile('adb.exe');
  if (adb) return persistentBundledAdb(adb);
  throw new Error('内置 ADB 缺失，请准备工具或在设置中切换 ADB 来源。');
}

function resolveGnirehtet() {
  const relay = bundledFile('gnirehtet.exe');
  const apk = bundledFile('gnirehtet.apk');
  if (!relay || !apk) throw new Error('Gnirehtet 中继或 Android 客户端缺失。');
  return { relay, apk };
}

function watchdogScript() {
  return bundledFile('watchdog.ps1') || path.join(developmentRoot, 'scripts', 'watchdog.ps1');
}

function executeAdb(adb, args, timeout = 5000, env = process.env) {
  return new Promise((resolve, reject) => {
    execFile(adb, args, { timeout, windowsHide: true, env }, (error, stdout, stderr) => {
      if (error) {
        const detail = (stderr || stdout || '').trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 400);
        const message = error.killed ? 'ADB 操作超时。'
          : detail || 'ADB 无法运行（' + (error.code ?? '未知错误') + '）。';
        reject(new Error(message));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

async function readAdbVersion(adb) {
  const output = await executeAdb(adb, ['version']);
  const lines = output.split(/\r?\n/);
  const version = /^Android Debug Bridge version \d+\.\d+\.(\d+)$/i.exec(lines[0]);
  if (!version) {
    throw new Error('所选程序没有返回 ADB 版本信息，请选择 Android Platform-Tools 中的 adb.exe。');
  }
  clientVersions.set(adb, { protocol: Number(version[1]), modified: fs.statSync(adb).mtimeMs });
  return lines.slice(0, 2).join(' · ');
}

const runAdb = createAdbRunner(executeAdb, async adb => {
  if (clientVersions.get(adb)?.modified !== fs.statSync(adb).mtimeMs) await readAdbVersion(adb);
  return clientVersions.get(adb).protocol;
});

module.exports = { resolveAdbPath, resolveGnirehtet, readAdbVersion, runAdb, watchdogScript, setManagedAdbRoot };
