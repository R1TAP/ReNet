const api = window.renetApi;
const $ = id => document.getElementById(id);
const nav = [...document.querySelectorAll('[data-page]')];
const views = {
  connection: ['网络共享', '通过 USB，把本电脑的网络共享给 Android。'],
  diagnostics: ['诊断', '查看 ADB、中继参数和会话日志。'],
  settings: ['设置', '管理网络参数、设备连接和托盘行为。']
};
const stateLabels = {
  STOPPED: ['未开启', 'neutral'],
  STARTING: ['启动中继', 'neutral'],
  WAITING: ['等待 Android', 'neutral'],
  CONNECTED: ['隧道已连接', 'good'],
  STOPPING: ['正在停止', 'neutral'],
  ERROR: ['需处理', 'error']
};
const adbLabels = { bundled: '内置 ADB', system: '系统 PATH', custom: '自定义 ADB' };
let state;
let dirty = false;
let optionsKey;
let toastTimer;
let logCount = 0;
let invokingShare = false;
const seenLogs = [];
const recentEvents = [];
let readyDevices = new Map();
let openedLog = false;
const darkMode = matchMedia('(prefers-color-scheme: dark)');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const gridColors = {
  light: { idle: [[0.12, 0.43, 0.56], [0.29, 0.66, 0.68]], linked: [[0.10, 0.55, 0.37], [0.35, 0.76, 0.54]] },
  dark: { idle: [[0.28, 0.62, 0.96], [0.56, 0.82, 0.97]], linked: [[0.26, 0.87, 0.54], [0.62, 0.95, 0.74]] }
};
let grid;

function updateGrid() {
  const visible = Boolean(state?.windowVisible && !document.hidden && !$('connection').hidden);
  if (visible && grid === undefined) {
    try {
      grid = new HeroFluidGrid($('connection-grid'));
    } catch (error) {
      console.warn('Connection grid unavailable:', error);
      grid = null;
    }
  }
  if (!grid) return;
  const connection = state.session.connectedCount ? 'linked' : 'idle';
  grid.setPalette(...gridColors[darkMode.matches ? 'dark' : 'light'][connection]);
  grid.setEnabled(visible, !reducedMotion.matches);
}

function openPage(name) {
  for (const [page] of Object.entries(views)) $(page).hidden = page !== name;
  $('settings-actions').hidden = name !== 'settings';
  for (const button of nav) {
    if (button.dataset.page === name) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  $('page-title').textContent = views[name][0];
  $('page-description').textContent = views[name][1];
  $('page-scroll').scrollTop = 0;
  $('page-title').focus({ preventScroll: true });
  updateGrid();
}

function setStatus(id, label, tone = 'neutral') {
  const element = $(id);
  if (element.textContent !== label) element.textContent = label;
  element.dataset.tone = tone;
}

function toast(message, tone = 'neutral') {
  if (!message) return;
  const element = $('toast');
  clearTimeout(toastTimer);
  element.textContent = message;
  element.dataset.tone = tone;
  element.hidden = false;
  toastTimer = setTimeout(() => { element.hidden = true; }, 5100);
}

function targetOptions(selected, devices) {
  const select = $('target');
  const options = [];
  if (!devices.length || !selected) options.push(['', devices.length ? '选择设备' : '等待设备接入']);
  if (selected && selected !== 'all' && !devices.some(device => device.serial === selected)) {
    options.push([selected, '上次选择的设备未接入']);
  }
  for (const device of devices) {
    const status = { device: '', unauthorized: ' · 未授权', offline: ' · 离线' }[device.state] ?? ' · 不可用';
    options.push([device.serial, (device.displayName || device.model) + status]);
  }
  if (devices.length || selected === 'all') options.push(['all', '全部已授权设备']);
  const key = JSON.stringify(options);
  if (key !== optionsKey) {
    optionsKey = key;
    for (const option of [...select.options]) option.remove();
    select.append(...options.map(([value, label]) => {
      const option = document.createElement('option');
      const text = document.createElement('span');
      option.value = value;
      option.title = label;
      text.className = 'option-label';
      text.textContent = label;
      option.append(text);
      return option;
    }));
  }
  select.value = selected || '';
  select.title = select.selectedOptions[0]?.textContent || '';
}

function deviceStatus(deviceState, selected, session) {
  if (deviceState.scanning) return ['正在检查', 'neutral', '正在读取 ADB 设备列表。'];
  if (deviceState.error) {
    const serviceError = /无法读取 ADB 服务状态|failed to check server version|protocol fault|cannot connect to daemon|cannot start server|failed to start daemon/i.test(deviceState.error);
    return ['ADB 不可用', 'error', serviceError
      ? '无法连接 ADB 服务。可在设置中测试或切换来源，并在诊断页查看详情。' : deviceState.error];
  }
  const devices = deviceState.devices;
  if (selected === 'all') {
    const ready = devices.filter(item => item.state === 'device').length;
    if (ready) return [ready + ' 台已授权', 'good', session.active
      ? '已启动全部设备模式。' : '共享期间，新接入并完成授权的设备也可加入。'];
  }
  const target = devices.find(item => item.serial === selected) ||
    (selected === 'all' ? devices[0] : null);
  if (!target) return ['未接入', 'neutral', devices.length
    ? '请选择要共享的设备，或重新接入上次选择的设备。'
    : '接上 USB 数据线，并开启 USB 调试。'];
  if (target.state === 'unauthorized') return ['等待 USB 授权', 'warn', '请在 Android 上确认「允许 USB 调试」。'];
  if (target.state === 'offline') return ['设备离线', 'warn', '请解锁设备，或重新插拔数据线。'];
  if (target.state !== 'device') return ['设备当前不可用', 'warn', '请将设备正常启动后重新连接。'];
  return ['ADB 已就绪', 'good', 'USB 调试已授权。'];
}

function render(next) {
  state = next;
  const { version, session, config, device, restartingAdb } = state;
  $('version').textContent = 'v' + version;
  const [statusLabel, statusTone] = stateLabels[session.state];
  setStatus('global-status', statusLabel, statusTone);
  const changing = ['STARTING', 'WAITING', 'STOPPING'].includes(session.state);
  $('transfer-path').dataset.tone = session.error ? 'error' : changing ? 'warn' : statusTone;
  const selected = session.parameters?.serial || config.selectedDevice ||
    device.devices.find(item => item.state === 'device')?.serial || device.devices[0]?.serial || '';
  targetOptions(selected, device.devices);
  const availability = deviceStatus(device, selected, session);
  recordDeviceEvents(device);
  setStatus('check-device', availability[0], availability[1]);
  $('device-hint').textContent = availability[2];
  $('target').disabled = session.active || restartingAdb || !device.devices.length;
  const ready = device.devices.some(item => item.state === 'device' && (selected === 'all' || item.serial === selected));
  $('share').disabled = invokingShare || restartingAdb ||
    (session.active ? session.state === 'STOPPING' && !session.error : !ready || Boolean(device.error));
  $('share').classList.toggle('destructive', session.active);
  $('share-text').textContent = session.state === 'STOPPING' ? (session.error ? '重试停止' : '正在停止')
    : session.active ? '停止共享' : '开始共享';
  $('share-icon').setAttribute('href', session.active ? '#icon-stop' : '#icon-play');

  const parameters = session.parameters || config;
  setStatus('check-relay', session.relayReady ? '已监听 · ' + parameters.port
    : session.state === 'STARTING' ? '正在启动' : '未监听', session.relayReady ? 'good' : 'neutral');
  const count = session.connectedCount;
  setStatus('check-tunnel', count ? count + ' 条已连接' : session.state === 'WAITING' ? '等待连接' : '未连接',
    count ? 'good' : 'neutral');
  const hint = session.error || (session.state === 'WAITING'
    ? '请查看 Android 是否弹出 VPN 连接请求。在设备确认后，ReNet 才会显示隧道已连接。'
    : !session.active && session.pendingCount ? '检测到上次共享的残留记录，可在诊断页清理。' : '');
  const feedback = $('connection-feedback');
  feedback.hidden = !hint;
  setStatus('connection-feedback', hint, session.error ? 'error' : !session.active && session.pendingCount ? 'warn' : 'neutral');

  const displayClients = session.clients.length > 0 && (session.parameters?.serial === 'all' || session.clients.some(item => item.error));
  $('client-section').hidden = !displayClients;
  $('client-count').textContent = session.connectedCount + ' 条活跃隧道';
  if (displayClients) {
    const phases = { preparing: '正在准备', 'starting-vpn': '正在请求 VPN', 'waiting-vpn': '已发起 VPN 请求', offline: '设备离线', error: '启动失败' };
    $('clients').replaceChildren(...session.clients.map(item => {
      const row = document.createElement('li');
      const label = document.createElement('span');
      const result = document.createElement('span');
      label.textContent = device.devices.find(candidate => candidate.serial === item.serial)?.displayName || item.model;
      result.textContent = item.error || phases[item.phase];
      result.dataset.tone = item.error ? 'error' : 'neutral';
      row.append(label, result);
      return row;
    }));
  }
  $('duration').hidden = !session.startTime;
  updateDuration();
  $('adb-source').textContent = adbLabels[parameters.adbMode || config.adbMode];
  $('relay-port').textContent = parameters.port;
  const dns = $('dns-current');
  if (dns.title !== parameters.dns) {
    dns.title = parameters.dns;
    dns.replaceChildren(...parameters.dns.split(',').map((address, index) => {
      const line = document.createElement('span');
      line.textContent = address.trim();
      if (index > 0) line.className = 'parameter-detail';
      return line;
    }));
  }
  $('pending-count').textContent = session.pendingCount;
  $('parameters-mode').textContent = session.active ? '本次会话' : '下次生效';
  renderDiagnosticHint(session, availability);
  $('restart-adb').disabled = session.active || restartingAdb;
  $('clean-tunnels').disabled = restartingAdb || !session.pendingCount;
  $('settings-notice').textContent = session.active ? '网络参数和 ADB 来源将于下次共享生效。' : '';
  if (!dirty) populateForm(config);
  updateGrid();
}

function updateDuration() {
  if (!state?.session.startTime) return;
  const seconds = Math.max(0, Math.floor((Date.now() - state.session.startTime) / 1000));
  const minutes = Math.floor(seconds / 60);
  $('duration').textContent = '已连接 ' + [Math.floor(minutes / 60), minutes % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
}

function syncFields() {
  $('dns-custom-field').hidden = $('setting-dns-preset').value !== 'custom';
  $('adb-custom-field').hidden = $('setting-adb').value !== 'custom';
}

function populateForm(config) {
  const isPreset = [...$('setting-dns-preset').options].some(option => option.value === config.dns);
  $('setting-dns-preset').value = isPreset ? config.dns : 'custom';
  $('setting-dns').value = isPreset ? '' : config.dns;
  $('setting-port').value = config.port;
  $('setting-route').value = config.route;
  $('setting-adb').value = config.adbMode;
  $('setting-adb-path').value = config.customAdbPath;
  $('setting-theme').value = config.theme;
  $('setting-connect').checked = config.autoConnect;
  $('setting-tray').checked = config.minimizeToTray;
  $('setting-login').checked = config.autoStart;
  $('setting-login').disabled = !state.loginEnabled;
  $('login-hint').textContent = state.loginEnabled ? '启动后静默停留在托盘。' : '此选项在便携包中可用。';
  syncFields();
}

function renderDiagnosticHint(session, availability) {
  let message = session.error;
  let tone = 'error';
  if (!message && ['warn', 'error'].includes(availability[1])) {
    [, tone, message] = availability;
    const error = state.device.error;
    if (error && message !== error) message += ' ' + error;
  }
  if (!message && session.state === 'WAITING') {
    message = '中继已监听，Android 隧道尚未接入。请检查设备上的 VPN 授权。';
    tone = 'warn';
  }
  if (!message && session.pendingCount) {
    message = '存在待清理的共享记录。确认原设备已接入后，可选择「清理残留」。';
    tone = 'warn';
  }
  $('diagnostic-hint').hidden = !message;
  setStatus('diagnostic-hint', message || '', tone);
}

function logRow(timestamp, message, tone, level) {
  const row = document.createElement('li');
  const time = document.createElement('time');
  const date = new Date(timestamp);
  time.textContent = date.toLocaleTimeString('zh-CN', { hour12: false });
  time.dateTime = date.toISOString();
  row.append(time);
  if (level) {
    const label = document.createElement('span');
    label.className = 'log-level';
    label.textContent = level;
    label.dataset.tone = tone;
    row.append(label);
  }
  const body = document.createElement('span');
  body.className = 'log-message';
  body.textContent = message;
  if (!level) body.dataset.tone = tone;
  row.append(body);
  return row;
}

function recordEvent(time, message, tone = 'neutral', group = false) {
  const repeated = group && recentEvents.find(item => item.group && item.message === message && Math.abs(time - item.time) <= 15000);
  if (repeated) {
    repeated.time = Math.max(time, repeated.time);
    repeated.count += 1;
  } else {
    recentEvents.unshift({ time, message, tone, group, count: 1 });
  }
  recentEvents.sort((a, b) => b.time - a.time);
  if (recentEvents.length > 5) recentEvents.length = 5;
  $('session-events').replaceChildren(...recentEvents.map(item => logRow(item.time,
    item.count > 1 ? item.message + '（' + item.count + ' 次）' : item.message, item.tone)));
  $('no-event').hidden = true;
}

function recordDeviceEvents(device) {
  if (device.scanning || device.error) return;
  const current = new Map();
  const now = Date.now();
  for (const item of device.devices) {
    if (item.state !== 'device') continue;
    const model = item.displayName || (item.model && item.model !== item.serial ? item.model : 'Android 设备');
    current.set(item.serial, model);
    if (!readyDevices.has(item.serial)) recordEvent(now, model + ' 调试已就绪');
  }
  for (const [serial, model] of readyDevices) {
    if (!current.has(serial)) recordEvent(now, model + ' 调试连接已失效', 'warn');
  }
  readyDevices = current;
}

function recordLogEvent(time, message, tone) {
  if (/^(?:TcpConnection|UdpConnection):/.test(message)) {
    if (tone === 'neutral' || /Unexpected first packet/i.test(message)) return;
    let summary = '部分网络连接出现异常';
    if (/TimedOut|timed out|os error 10060/i.test(message)) summary = '部分网络连接超时';
    else if (/ConnectionRefused|connection refused|os error 10061/i.test(message)) summary = '部分网络连接被目标拒绝';
    else if (/ConnectionReset|connection reset|os error 10054/i.test(message)) summary = '部分网络连接被对端重置';
    recordEvent(time, summary, 'warn', true);
  } else if (tone !== 'neutral') recordEvent(time, message, tone);
  else if (message.startsWith('正在启动 Windows 中继')) recordEvent(time, '开始共享');
  else if (message === 'Relay: Relay server started') recordEvent(time, 'Windows 中继已开始监听');
  else if (/^TunnelServer: Client #\d+ connected$/.test(message)) recordEvent(time, 'Android 隧道已接入', 'good');
  else if (/^TunnelServer: Client #\d+ disconnected$/.test(message)) recordEvent(time, 'Android 隧道已断开');
  else if (message.startsWith('共享已停止')) recordEvent(time, '共享已停止');
}

function addLog(entry) {
  if (seenLogs.includes(entry.id)) return;
  seenLogs.push(entry.id);
  if (seenLogs.length > 300) seenLogs.shift();
  const list = $('logs');
  const scroll = $('log-scroll');
  const follow = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 30;
  const prefix = /^(TRACE|DEBUG|INFO|WARN|ERROR)\s+/.exec(entry.text);
  const level = prefix?.[1] || (entry.level === 'relay' ? 'INFO' : entry.level.toUpperCase());
  const tone = level === 'ERROR' ? 'error' : level === 'WARN' ? 'warn' : 'neutral';
  const message = prefix ? entry.text.slice(prefix[0].length) : entry.text;
  list.append(logRow(entry.time, message, tone, level));
  recordLogEvent(entry.time, message, tone);
  if (logCount === 300) list.firstElementChild.remove();
  else logCount += 1;
  $('log-count').textContent = logCount + ' 条';
  $('no-log').hidden = true;
  if (follow) scroll.scrollTop = scroll.scrollHeight;
}

function onButton(id, handler) {
  $(id).addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await handler();
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      button.disabled = false;
      if (state) render(state);
    }
  });
}

for (const button of nav) button.addEventListener('click', () => openPage(button.dataset.page));
for (const button of document.querySelectorAll('[data-window]')) {
  button.addEventListener('click', () => void api.windowAction(button.dataset.window).catch(error => toast(error.message, 'error')));
}
api.onMaximized(maximized => {
  $('maximize').setAttribute('aria-label', maximized ? '还原窗口' : '最大化');
  $('maximize').querySelector('use').setAttribute('href', maximized ? '#icon-restore' : '#icon-max');
});

$('target').addEventListener('change', async event => {
  try {
    const result = await api.select(event.currentTarget.value);
    if (!result.success) toast(result.message, 'error');
  } catch (error) {
    toast(error.message, 'error');
  }
  render(state);
});

onButton('share', async () => {
  invokingShare = true;
  try {
    const result = await (state.session.active ? api.stop() : api.start());
    if (!result.success) toast(result.message, 'error');
  } finally {
    invokingShare = false;
  }
});
onButton('refresh', async () => render(await api.refresh()));
for (const [id, action] of Object.entries({
  'check-adb': api.checkAdb,
  'clean-tunnels': api.cleanup,
  'restart-adb': api.restartAdb
})) {
  onButton(id, async () => {
    const result = await action();
    toast(result.message, result.success ? 'good' : 'error');
  });
}
onButton('copy-report', async () => {
  await navigator.clipboard.writeText(JSON.stringify(await api.diagnostics(), null, 2));
  toast('诊断摘要已复制。', 'good');
});
$('log-details').addEventListener('toggle', event => {
  if (!event.currentTarget.open || openedLog) return;
  openedLog = true;
  const scroll = $('log-scroll');
  scroll.scrollTop = scroll.scrollHeight;
});
onButton('clear-log', async () => {
  await api.clearLog();
  $('logs').replaceChildren();
  $('session-events').replaceChildren();
  logCount = 0;
  seenLogs.length = 0;
  recentEvents.length = 0;
  $('log-count').textContent = '0 条';
  $('no-log').hidden = false;
  $('no-event').hidden = false;
});
onButton('choose-adb', async () => {
  const file = await api.chooseAdb($('setting-adb-path').value);
  if (file) {
    $('setting-adb-path').value = file;
    $('setting-adb-path').dispatchEvent(new Event('input', { bubbles: true }));
  }
});

function adbFormValues() {
  return { adbMode: $('setting-adb').value, customAdbPath: $('setting-adb-path').value };
}

onButton('test-adb-source', async () => {
  const draft = adbFormValues();
  const output = $('adb-source-result');
  output.hidden = false;
  setStatus('adb-source-result', '正在检查 ADB…');
  const result = await api.checkAdb(draft);
  if (JSON.stringify(adbFormValues()) !== JSON.stringify(draft)) return;
  setStatus('adb-source-result', [result.message, result.version, result.executable].filter(Boolean).join('\n'),
    result.success ? 'good' : 'error');
});

function editSettings(event) {
  dirty = true;
  $('settings-error').hidden = true;
  if (event.target.id === 'setting-adb' || event.target.id === 'setting-adb-path') $('adb-source-result').hidden = true;
  syncFields();
}

$('settings-form').addEventListener('input', editSettings);
$('settings-form').addEventListener('change', editSettings);
$('settings-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    const preset = $('setting-dns-preset').value;
    const changes = {
      dns: preset === 'custom' ? $('setting-dns').value : preset,
      port: $('setting-port').valueAsNumber,
      route: $('setting-route').value,
      ...adbFormValues(),
      theme: $('setting-theme').value,
      autoConnect: $('setting-connect').checked,
      minimizeToTray: $('setting-tray').checked
    };
    if (state.loginEnabled) changes.autoStart = $('setting-login').checked;
    const result = await api.save(changes);
    if (!result.success) throw new Error(result.message);
    dirty = false;
    render({ ...state, config: result.config });
    $('settings-error').hidden = true;
    toast('设置已保存。', 'good');
  } catch (error) {
    $('settings-error').textContent = error.message;
    $('settings-error').hidden = false;
  } finally {
    button.disabled = false;
  }
});

api.onChanged(render);
api.onLog(addLog);
document.addEventListener('visibilitychange', updateGrid);
darkMode.addEventListener('change', updateGrid);
reducedMotion.addEventListener('change', updateGrid);
api.snapshot().then(initial => {
  if (!state) render(initial);
  for (const entry of initial.logs) addLog(entry);
}).catch(error => toast(error.message, 'error'));
setInterval(updateDuration, 1000);
