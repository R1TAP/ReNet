const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const targetDir = path.join(root, 'bin');
const checkOnly = process.argv.includes('--check');
const sourceIndex = process.argv.indexOf('--source');
const sourceDir = sourceIndex === -1 ? path.join(root, 'Gnirehtet') : process.argv[sourceIndex + 1];
const platformIndex = process.argv.indexOf('--platform-tools');
const platformTools = platformIndex === -1 ? sourceDir : process.argv[platformIndex + 1];
const binaries = {
  'adb.exe': 'bae5ce98846b19caa74a34900850caa8b21d01976932b2ad83baeb5de5651aee',
  'AdbWinApi.dll': 'ed20abfb8b423029a2278d3947c1a1235774afd1b0e0e08405591e6f1d237a49',
  'AdbWinUsbApi.dll': 'ac658211ac7991ce581f4f2efff86358abdca8eb1bc0f38d7686cbf4215f7c1f',
  'gnirehtet.apk': 'c1ac2b869a48e3c836046aac5a168f3ade510288f3304a87ddb671315c564b9a',
  'gnirehtet.exe': 'd5daefbb48143fbc2b01f24be79135fc11959fe4553b00f5a454801ed5ff720d'
};
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function prepare() {
  if (!sourceDir) throw new Error('--source requires a directory');
  if (!platformTools) throw new Error('--platform-tools requires a directory');
  const failures = [];
  for (const [name, expected] of Object.entries(binaries)) {
    const target = path.join(targetDir, name);
    if (fs.existsSync(target)) {
      if (hash(target) !== expected) failures.push(name + ' does not match its pinned SHA-256');
      continue;
    }
    const source = path.resolve(name.startsWith('gnirehtet') ? sourceDir : platformTools, name);
    if (checkOnly || !fs.existsSync(source)) {
      failures.push(name + ' is missing');
      continue;
    }
    if (hash(source) !== expected) {
      failures.push(name + ' in the source directory does not match its pinned SHA-256');
      continue;
    }
    fs.mkdirSync(targetDir, { recursive: true });
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  }
  if (failures.length) {
    throw new Error(failures.join('\n') + '\nPrepare Gnirehtet 2.5.1 and Windows Platform-Tools 37.0.3 (see README).');
  }
  console.log('Verified all five ReNet tool binaries.');
}

try {
  prepare();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
