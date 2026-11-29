const { isIPv4 } = require('node:net');
const path = require('node:path');

const defaults = Object.freeze({
  dns: '223.5.5.5,119.29.29.29',
  port: 31416,
  route: '',
  autoConnect: false,
  minimizeToTray: true,
  autoStart: false,
  selectedDevice: '',
  adbMode: 'bundled',
  customAdbPath: '',
  theme: 'system'
});

const serialPattern = /^[a-zA-Z0-9._:[\]%-]{1,160}$/;
const routePattern = /^([^/]+)\/(\d{1,2})$/;

function validateSetting(key, value) {
  if (['autoConnect', 'minimizeToTray', 'autoStart'].includes(key) && typeof value === 'boolean') return value;
  if (key === 'port' && Number.isInteger(value) && value >= 1 && value <= 65535) return value;
  if (key === 'serial' || key === 'selectedDevice') {
    if (value === '' || (typeof value === 'string' && serialPattern.test(value))) return value;
  }
  if (key === 'dns' && typeof value === 'string') {
    const entries = value.split(',').map(ip => ip.trim());
    if (entries.length <= 8 && entries.every(isIPv4)) return entries.join(',');
  }
  if (key === 'route' && typeof value === 'string') {
    if (!value.trim()) return '';
    const entries = value.split(',').map(route => route.trim());
    if (entries.length <= 32 && entries.every(route => {
      const match = route.match(routePattern);
      return match && isIPv4(match[1]) && Number(match[2]) <= 32;
    })) return entries.join(',');
  }
  if (key === 'adbMode' && ['bundled', 'system', 'custom'].includes(value)) return value;
  if (key === 'customAdbPath' && typeof value === 'string' && value.length < 1024 && !value.includes('\0')) {
    const location = value.trim().replace(/^"(.*)"$/, '$1');
    if (!location || path.isAbsolute(location)) return location;
  }
  if (key === 'theme' && ['light', 'dark', 'system'].includes(value)) return value;
  const messages = {
    port: '中继端口必须是 1 到 65535 之间的整数。',
    dns: '请填写 IPv4 DNS 地址，多个地址用逗号分隔。',
    route: '请填写 IPv4 CIDR，例如 192.168.1.0/24，多个地址段用逗号分隔。',
    customAdbPath: '请输入 adb.exe 或其所在目录的完整路径。',
    selectedDevice: '设备标识无效，请刷新设备列表。',
    serial: '设备标识无效，请刷新设备列表。'
  };
  throw new Error(messages[key] || '设置值无效，请检查输入。');
}

function mergeSettings(current, changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('设置格式无效。');
  const config = { ...current };
  for (const [key, value] of Object.entries(changes)) {
    if (!Object.hasOwn(defaults, key)) throw new Error('设置包含未知字段。');
    config[key] = validateSetting(key, value);
  }
  if (config.adbMode === 'custom' && !config.customAdbPath) throw new Error('请选择 adb.exe 或输入其所在目录。');
  return config;
}

module.exports = { defaults, validateSetting, mergeSettings, serialPattern };
