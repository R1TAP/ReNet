const { app, BrowserWindow, dialog, ipcMain, nativeTheme, powerMonitor } = require('electron');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const ConfigManager = require('./core/config');
const { DeviceManager, parseDevices } = require('./core/device');
const { GnirehtetManager } = require('./core/gnirehtet');
const TunnelJournal = require('./core/tunnels');
const { resolveAdbPath, readAdbVersion, runAdb, setManagedAdbRoot } = require('./core/tools');
const { mergeSettings } = require('./core/settings');
const TrayManager = require('./tray');

app.name = 'ReNet';
const realExePath = process.env.PORTABLE_EXECUTABLE_FILE || app.getPath('exe');
const rendererFile = path.join(__dirname, '..', 'renderer', 'index.html');
const rendererUrl = pathToFileURL(rendererFile).href;
const icon = path.join(__dirname, '..', 'assets', 'icon.ico');
const loginArgs = ['--hidden'];
const hiddenLaunch = process.argv.includes('--hidden');
let window;
let closing = false;
let exiting = false;

function createWindow(config) {
  window = new BrowserWindow({
    width: 720, height: 550, minWidth: 650, minHeight: 550, show: false,
    frame: false, title: 'ReNet', icon,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#111814' : '#f3f8f4',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true
    }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.on('close', event => {
    if (!closing && config.get('minimizeToTray')) {
      event.preventDefault();
      window.hide();
    }
  });
  window.on('closed', () => { window = null; });
  for (const action of ['maximize', 'unmaximize']) {
    window.on(action, () => window.webContents.send('window:maximized', window.isMaximized()));
  }
  window.once('ready-to-show', () => { if (!hiddenLaunch) window.show(); });
  void window.loadFile(rendererFile);
}

function showWindow() {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function registerIpc(handlers) {
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, ...args) => {
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
          event.senderFrame.url !== rendererUrl) throw new Error('Invalid ReNet IPC sender');
      return handler(...args);
    });
  }
}

function setup() {
  if (app.isPackaged) setManagedAdbRoot(path.join(app.getPath('userData'), 'adb'));
  const config = new ConfigManager();
  const journal = new TunnelJournal(path.join(app.getPath('userData'), 'pending-tunnels.json'));
  const sharing = new GnirehtetManager(journal);
  const currentAdb = () => sharing.activeAdb || resolveAdbPath(config.getAll());
  const devices = new DeviceManager(currentAdb);
  const tray = new TrayManager();
  const logs = [];
  let nextLogId = 1;
  const paused = new Set();
  let previouslyReady = new Set();
  let restartingAdb = false;
  let applyingLogin = false;
  let recovering = Promise.resolve();

  nativeTheme.themeSource = config.get('theme');

  function snapshot() {
    return {
      version: app.getVersion(), config: config.getAll(), device: devices.snapshot,
      session: sharing.getStatus(), restartingAdb,
      loginEnabled: app.isPackaged,
      windowVisible: Boolean(window?.isVisible() && !window.isMinimized())
    };
  }

  function render() {
    const state = snapshot();
    if (window && !window.isDestroyed()) window.webContents.send('renet:changed', state);
    tray.update(state);
  }

  function log(level, text) {
    const entry = { id: nextLogId++, time: Date.now(), level, text };
    if (logs.length === 300) logs.shift();
    logs.push(entry);
    if (window && !window.isDestroyed()) window.webContents.send('renet:log', entry);
  }

  function start() {
    if (closing || restartingAdb) return { success: false, message: '当前操作尚未结束。' };
    const target = config.get('selectedDevice') || devices.snapshot.devices.find(device => device.state === 'device')?.serial;
    return sharing.start({ ...config.getAll(), serial: target, adb: devices.snapshot.source, devices: devices.snapshot.devices });
  }

  function stop() {
    for (const device of devices.snapshot.devices) {
      if (device.state === 'device') paused.add(device.serial);
    }
    return sharing.stop();
  }

  function setLoginItem(enabled) {
    app.setLoginItemSettings({ path: realExePath, args: loginArgs, openAtLogin: enabled });
    const actual = app.getLoginItemSettings({ path: realExePath, args: loginArgs }).openAtLogin;
    if (actual !== enabled) throw new Error('Windows 登录启动设置未生效。');
  }

  async function save(changes) {
    const previous = config.getAll();
    try {
      const updated = mergeSettings(previous, changes);
      if (updated.adbMode === 'custom' &&
          (updated.adbMode !== previous.adbMode || updated.customAdbPath !== previous.customAdbPath)) {
        await readAdbVersion(resolveAdbPath(updated));
      }
      if (updated.autoStart !== previous.autoStart) {
        if (!app.isPackaged) throw new Error('请在打包版中配置 Windows 登录启动。');
        applyingLogin = true;
        setLoginItem(updated.autoStart);
      }
      const saved = config.save(changes);
      applyingLogin = false;
      nativeTheme.themeSource = saved.theme;
      const adbChanged = previous.adbMode !== saved.adbMode || previous.customAdbPath !== saved.customAdbPath;
      if (adbChanged && !sharing.activeAdb) void devices.reset();
      render();
      return { success: true, config: saved };
    } catch (error) {
      if (applyingLogin) {
        applyingLogin = false;
        try { setLoginItem(previous.autoStart); } catch (restoreError) { log('warn', restoreError.message); }
      }
      return { success: false, message: error.message };
    }
  }

  function select(serial) {
    if (sharing.getStatus().active) return { success: false, message: '请在停止共享后切换设备。' };
    if (serial !== 'all' && !devices.snapshot.devices.some(device => device.serial === serial)) {
      return { success: false, message: '该设备已离开，请刷新设备列表。' };
    }
    return save({ selectedDevice: serial });
  }

  async function refresh() {
    await devices.refresh();
    return snapshot();
  }

  async function restartAdb() {
    if (closing || restartingAdb || sharing.getStatus().active || sharing.cleanups.size) {
      return { success: false, message: '请在共享及清理操作结束后重启 ADB。' };
    }
    restartingAdb = true;
    render();
    try {
      const result = await dialog.showMessageBox(window, {
        type: 'warning', buttons: ['取消', '重启 ADB'], defaultId: 0, cancelId: 0,
        message: '重启 ADB 服务？', detail: '当前电脑上的调试、投屏及其他 ADB 会话都会中断。'
      });
      if (result.response !== 1 || closing) return { cancelled: true };
      for (const device of devices.snapshot.devices) paused.add(device.serial);
      const adb = currentAdb();
      await runAdb(adb, ['kill-server']);
      await runAdb(adb, ['start-server']);
      await runAdb(adb, ['devices', '-l']);
      return { success: true, message: 'ADB 服务已重启。' };
    } catch (error) {
      return { success: false, message: error.message };
    } finally {
      restartingAdb = false;
      if (!closing) void devices.reset();
      render();
    }
  }

  async function checkAdb(draft) {
    let executable;
    let version;
    try {
      executable = draft ? resolveAdbPath(mergeSettings(config.getAll(), {
        adbMode: draft.adbMode, customAdbPath: draft.customAdbPath
      })) : currentAdb();
      version = await readAdbVersion(executable);
      const result = draft
        ? { devices: parseDevices(await runAdb(executable, ['devices', '-l'])) }
        : await devices.refresh();
      if (result.error) throw new Error(result.error);
      return { success: true, executable, version, message: 'ADB 服务可用，发现 ' + result.devices.length + ' 台设备。' };
    } catch (error) {
      const message = version ? 'ADB 程序可运行，但设备枚举失败：' + error.message : error.message;
      return { success: false, executable, version, message };
    }
  }

  async function diagnostics() {
    const adb = await checkAdb();
    const state = snapshot();
    return {
      ReNet: state.version, Windows: os.release(), Electron: process.versions.electron,
      ADB: adb.version || '不可用', ADB服务: adb.success ? '可用' : '不可用', ADB来源: state.config.adbMode,
      设备: state.device.devices.map(device => ({ 型号: device.model === device.serial ? 'Android 设备' : device.model, 状态: device.state })),
      中继端口: state.session.parameters?.port ?? state.config.port,
      连接状态: state.session.state, 已连接隧道: state.session.connectedCount, 待清理设备: state.session.pendingCount,
      日志条数: logs.length
    };
  }

  registerIpc({
    'renet:snapshot': () => ({ ...snapshot(), logs: [...logs] }),
    'renet:refresh': refresh,
    'renet:start': start,
    'renet:stop': stop,
    'renet:select': select,
    'renet:save': save,
    'renet:check-adb': checkAdb,
    'renet:restart-adb': restartAdb,
    'renet:diagnostics': diagnostics,
    'renet:cleanup': () => {
      if (restartingAdb || closing) return { success: false, message: '当前操作尚未结束。' };
      return sharing.cleanupPending();
    },
    'renet:clear-log': () => { logs.length = 0; },
    'renet:choose-adb': async suggested => {
      let defaultPath;
      if (typeof suggested === 'string') {
        try {
          defaultPath = resolveAdbPath(mergeSettings(config.getAll(), { adbMode: 'custom', customAdbPath: suggested }));
        } catch {}
      }
      const selection = await dialog.showOpenDialog(window, {
        title: '选择 adb.exe', defaultPath, properties: ['openFile'],
        filters: [{ name: 'Windows 可执行文件', extensions: ['exe'] }]
      });
      return selection.filePaths[0] || '';
    },
    'window:action': action => {
      if (action === 'minimize') window.minimize();
      if (action === 'maximize') {
        if (window.isMaximized()) window.unmaximize();
        else window.maximize();
      }
      if (action === 'close') window.close();
    }
  });

  sharing.on('log', entry => log(entry.level, entry.text));
  sharing.on('changed', state => {
    render();
    if (!state.active && !closing) {
      let selectedPath;
      try { selectedPath = currentAdb(); } catch {}
      if (selectedPath !== (devices.snapshot.source || undefined)) void devices.reset();
    }
  });

  devices.on('changed', state => {
    if (closing) return;
    render();
    if (restartingAdb || state.error || state.scanning) return;
    sharing.syncDevices(state.devices);
    const ready = new Set(state.devices.filter(device => device.state === 'device').map(device => device.serial));
    for (const serial of paused) {
      if (!ready.has(serial)) paused.delete(serial);
    }
    const arrived = new Set([...ready].filter(serial => !previouslyReady.has(serial)));
    previouslyReady = ready;
    if (!arrived.size) return;
    recovering = recovering.then(async () => {
      if (closing || restartingAdb) return;
      if ([...arrived].some(serial => journal.records.has(serial))) await sharing.cleanupPending(arrived);
      if (closing || restartingAdb || !config.get('autoConnect') || sharing.getStatus().active) return;
      const target = config.get('selectedDevice');
      const current = devices.snapshot.devices;
      if (target === 'all' && paused.size) return;
      if (!current.some(device => device.state === 'device' && device.transport !== 'other' &&
          arrived.has(device.serial) && !paused.has(device.serial) && (!target || target === 'all' || device.serial === target))) return;
      const automaticTarget = target || current.find(device => device.state === 'device' && device.transport !== 'other' &&
        arrived.has(device.serial) && !paused.has(device.serial))?.serial;
      const result = sharing.start({ ...config.getAll(), serial: automaticTarget, adb: devices.snapshot.source,
        devices: current.filter(device => device.transport !== 'other'), automatic: true });
      if (!result.success) log('warn', result.message);
    }).catch(error => log('warn', error.message));
  });

  createWindow(config);
  for (const event of ['show', 'hide', 'minimize', 'restore']) window.on(event, render);
  tray.init({ show: showWindow, start, stop, select, save, quit: () => app.quit(), notice: message => log('warn', message) });
  render();
  devices.startPolling();
  powerMonitor.on('resume', () => { if (!closing) void devices.refresh(); });

  app.on('before-quit', event => {
    if (exiting) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    devices.stopPolling();
    const deadline = setTimeout(() => {
      sharing.terminateRelay();
      exiting = true;
      app.exit(0);
    }, 38000);
    void sharing.stop().then(() => Promise.allSettled([...sharing.cleanups.values()])).finally(() => {
      clearTimeout(deadline);
      tray.destroy();
      exiting = true;
      app.exit(0);
    });
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.on('window-all-closed', () => app.quit());
  void app.whenReady().then(setup);
}
