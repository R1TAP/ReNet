const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createInterface } = require('node:readline');
const path = require('node:path');
const tools = require('./tools');

const reverseName = 'localabstract:gnirehtet';
const packageName = 'com.genymobile.gnirehtet';
const clientVersion = 9;
const activity = packageName + '/.GnirehtetActivity';

function waitForClose(closed, timeout) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), timeout);
    closed.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function startWatchdog(child, relay, onError) {
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32',
    'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const watcher = spawn(powershell, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tools.watchdogScript(),
    '-ParentId', String(process.pid), '-RelayId', String(child.pid),
    '-RelayPath', relay, '-StartedAfter', String(Date.now() - 5000)
  ], { windowsHide: true, detached: true, stdio: 'ignore' });
  watcher.on('error', onError);
  watcher.unref();
  return watcher;
}

class GnirehtetManager extends EventEmitter {
  constructor(journal, dependencies = {}) {
    super();
    this.journal = journal;
    this.runAdb = dependencies.runAdb || tools.runAdb;
    this.resolveTools = dependencies.resolveTools || tools.resolveGnirehtet;
    this.spawnRelay = dependencies.spawnRelay || ((relay, port) => spawn(relay, ['relay', '-p', String(port)], {
      cwd: path.dirname(relay), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    }));
    this.watchRelay = dependencies.watchRelay || startWatchdog;
    this.session = null;
    this.cleanups = new Map();
    this.status = this.getStatus();
  }

  get activeAdb() {
    return this.session?.adb;
  }

  getStatus() {
    return this.status || {
      state: 'STOPPED', active: false, relayReady: false, connectedCount: 0, clients: [],
      pendingCount: this.journal.records.size, startTime: null, parameters: null, error: ''
    };
  }

  publish(error = '') {
    const session = this.session;
    if (!session) {
      this.status = { state: error ? 'ERROR' : 'STOPPED', error, active: false, relayReady: false,
        connectedCount: 0, clients: [], pendingCount: this.journal.records.size, startTime: null, parameters: null };
    } else {
      const clients = [...session.clients.values()];
      const available = clients.filter(client => client.online &&
        ['starting-vpn', 'waiting-vpn'].includes(client.phase)).length;
      const connectedCount = session.relayReady ? Math.min(available, session.peers.size) : 0;
      if (!connectedCount) session.startTime = null;
      else if (!session.startTime) session.startTime = Date.now();
      this.status = {
        state: session.stopping ? 'STOPPING' : connectedCount ? 'CONNECTED' : session.relayReady ? 'WAITING' : 'STARTING',
        error, active: true, relayReady: session.relayReady, connectedCount,
        clients: clients.map(client => ({ ...client })),
        pendingCount: [...this.journal.records.keys()].filter(serial => !session.owned.has(serial)).length,
        startTime: session.startTime, parameters: { ...session.parameters }
      };
    }
    this.emit('changed', this.status);
  }

  log(level, text) {
    this.emit('log', { time: Date.now(), level, text });
  }

  start({ adb, adbMode, serial, devices, dns, port, route, automatic = false }) {
    if (this.session || this.cleanups.size) return { success: false, message: '当前操作尚未结束，请稍候。' };
    const ready = devices.filter(device => device.state === 'device' && (serial === 'all' || device.serial === serial));
    if (!ready.length || !adb) return { success: false, message: '没有可用的目标设备，请检查 USB 调试授权。' };
    const session = {
      adb, automatic, parameters: { serial, dns, port, route, adbMode }, owned: new Set(), peers: new Set(), clients: new Map(),
      operations: new Map(), stopping: false, relayReady: false, startTime: null, latestDevices: devices
    };
    this.session = session;
    session.boot = Promise.resolve().then(() => this.boot(session));
    this.publish();
    session.boot.catch(error => {
      if (session.stopping) return;
      this.log('error', error.message);
      void this.finish(session, error.message);
    });
    return { success: true };
  }

  async boot(session) {
    if (session.stopping) return;
    const { relay, apk } = this.resolveTools();
    session.apk = apk;
    this.log('info', '正在启动 Windows 中继（端口 ' + session.parameters.port + '）。');
    await this.openRelay(session, relay);
    if (session.stopping) return;
    await Promise.all(this.syncDevices(session.latestDevices));
    const clients = [...session.clients.values()];
    if (clients.length && clients.every(client => client.phase === 'error')) {
      throw new Error(clients[0].error);
    }
  }

  openRelay(session, relay) {
    const child = this.spawnRelay(relay, session.parameters.port);
    session.child = child;
    let markClosed;
    session.closed = new Promise(resolve => { markClosed = resolve; });
    return new Promise((resolve, reject) => {
      let errorDetail = '';
      let startupFinished = false;
      const settle = error => {
        if (startupFinished) return;
        startupFinished = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => settle(new Error('中继未在规定时间内开始监听。')), 6000);
      session.cancelRelayWait = () => settle();
      const onLine = line => {
        const level = /\bERROR\b/.test(line) ? 'error' : 'relay';
        if (level === 'error') errorDetail = line;
        this.log(level, line.replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+\s+/, ''));
        if (session.stopping || this.session !== session) return;
        if (line.includes('Relay server started')) {
          session.relayReady = true;
          settle();
          this.publish();
          return;
        }
        const match = line.match(/\bTunnelServer:\s+Client #(\d+) (connected|disconnected)\s*$/);
        if (!match) return;
        if (match[2] === 'connected') session.peers.add(match[1]);
        else session.peers.delete(match[1]);
        this.publish();
      };
      for (const input of [child.stdout, child.stderr]) {
        createInterface({ input, crlfDelay: Infinity }).on('line', onLine);
      }
      child.on('error', error => {
        if (!startupFinished) settle(new Error('无法启动 Gnirehtet 中继。'));
        else if (!session.stopping) this.log('error', error.message);
      });
      child.once('spawn', () => {
        try {
          session.watcher = this.watchRelay(child, relay, () => this.log('warn', '后台中继监护启动失败。'));
        } catch {
          this.log('warn', '后台中继监护启动失败。');
        }
      });
      child.once('close', (code, signal) => {
        session.relayClosed = true;
        session.watcher?.kill();
        markClosed();
        const conflict = /(?:10048|10013|address already in use|permission denied)/i.test(errorDetail);
        const message = conflict ? '中继端口不可用。请在设置中更换端口并重试。'
          : '中继进程已退出（' + (signal || code || 0) + '）。';
        settle(new Error(message));
        if (!session.stopping && session.relayReady) {
          session.relayReady = false;
          this.log('error', message);
          void this.finish(session, message);
        }
      });
    });
  }

  syncDevices(devices) {
    const session = this.session;
    if (!session || session.stopping) return [];
    session.latestDevices = devices;
    if (!session.relayReady) return [];
    const ready = devices.filter(device => device.state === 'device' && (!session.automatic || device.transport !== 'other') &&
      (session.parameters.serial === 'all' || session.parameters.serial === device.serial));
    const online = new Set(ready.map(device => device.serial));
    for (const client of session.clients.values()) {
      if (!online.has(client.serial)) {
        client.online = false;
        client.phase = 'offline';
      }
    }
    const operations = [];
    for (const device of ready) {
      const client = session.clients.get(device.serial);
      if (client?.online) continue;
      if (session.operations.has(device.serial)) continue;
      const current = { serial: device.serial, model: device.model, online: true, phase: 'preparing', error: '' };
      session.clients.set(device.serial, current);
      const operation = this.attach(session, current).catch(error => {
        if (session.stopping || !current.online) return;
        current.phase = 'error';
        current.error = error.message;
        this.log('error', 'Android 客户端启动失败。' + error.message);
      }).finally(() => {
        session.operations.delete(device.serial);
        if (!session.stopping) {
          this.publish();
          if (!current.online) this.syncDevices(session.latestDevices);
        }
      });
      session.operations.set(device.serial, operation);
      operations.push(operation);
    }
    this.publish();
    return operations;
  }

  async mapping(adb, serial) {
    const output = await this.runAdb(adb, ['-s', serial, 'reverse', '--list'], 3000);
    for (const line of output.split(/\r?\n/)) {
      const fields = line.trim().split(/\s+/);
      if (fields.at(-2) === reverseName) return fields.at(-1);
    }
    return null;
  }

  async callActivity(adb, serial, action, extras = []) {
    const response = await this.runAdb(adb,
      ['-s', serial, 'shell', 'am', 'start', '-a', packageName + '.' + action, '-n', activity, ...extras], 4000);
    if (/^(?:Error|Exception|Security exception)\b/im.test(response)) {
      throw new Error('Android 未接受 Gnirehtet 的 ' + (action === 'STOP' ? '停止' : '启动') + '请求。');
    }
  }

  async attach(session, client) {
    const { adb, parameters, apk } = session;
    const { serial } = client;
    const connected = () => !session.stopping && client.online;
    const source = ['-s', serial];
    const previous = this.journal.records.get(serial);
    if (previous && !session.owned.has(serial)) await this.clearRecord(previous);
    if (!connected()) return;
    const remote = 'tcp:' + parameters.port;
    const existing = await this.mapping(adb, serial);
    if (!connected()) return;
    if (existing && (existing !== remote || !session.owned.has(serial))) {
      throw new Error('设备已有 Gnirehtet 映射。请先在原共享工具中停止，再启用 ReNet。');
    }

    const metadata = await this.runAdb(adb, [...source, 'shell', 'dumpsys', 'package', packageName]);
    if (!connected()) return;
    const installed = Number(metadata.match(/^\s*versionCode=(\d+)\b/m)?.[1] || 0);
    if (installed < clientVersion) {
      this.log('info', '正在安装或更新 Android 端 Gnirehtet。');
      await this.runAdb(adb, [...source, 'install', '-r', apk], 25000);
      if (!connected()) return;
    }

    const record = { adb, serial, port: parameters.port, stopApp: false };
    if (!existing) {
      await this.runAdb(adb, [...source, 'reverse', '--no-rebind', reverseName, remote], 4000);
      session.owned.add(serial);
      this.journal.set(record);
    }
    if (!connected()) return;
    const extras = ['--esa', 'dnsServers', parameters.dns];
    if (parameters.route) extras.push('--esa', 'routes', parameters.route);
    client.phase = 'starting-vpn';
    this.publish();
    this.journal.set({ ...record, stopApp: true });
    await this.callActivity(adb, serial, 'START', extras);
    if (connected()) client.phase = 'waiting-vpn';
  }

  clearRecord(record) {
    const { serial, adb, port, stopApp } = record;
    if (this.cleanups.has(serial)) return this.cleanups.get(serial);
    const operation = Promise.resolve().then(async () => {
      const existing = await this.mapping(adb, serial);
      const ownDestination = 'tcp:' + port;
      if (existing && existing !== ownDestination) {
        this.journal.delete(serial);
        return;
      }
      let failure;
      if (stopApp) {
        try {
          await this.callActivity(adb, serial, 'STOP');
        } catch (error) {
          failure = error;
        }
      }
      if (existing) {
        const current = await this.mapping(adb, serial);
        if (current === ownDestination) {
          await this.runAdb(adb, ['-s', serial, 'reverse', '--remove', reverseName], 3000);
        }
      }
      if (failure) throw failure;
      this.journal.delete(serial);
    }).finally(() => this.cleanups.delete(serial));
    this.cleanups.set(serial, operation);
    return operation;
  }

  async cleanupPending(onlyReady) {
    const previousError = this.status.error;
    const records = [...this.journal.records.values()].filter(record =>
      (!onlyReady || onlyReady.has(record.serial)) && !this.session?.clients.has(record.serial));
    const outcomes = await Promise.allSettled(records.map(record => this.clearRecord(record)));
    const failed = outcomes.filter(outcome => outcome.status === 'rejected').length;
    const message = failed ? failed + ' 台设备仍待清理。请确认原设备已接入并获准 USB 调试。'
      : records.length ? '已处理保存的共享会话。' : '没有待清理的共享会话。';
    this.publish(failed || !records.length ? previousError : '');
    return { success: failed === 0, message };
  }

  stop() {
    return this.session ? this.finish(this.session) : Promise.resolve({ success: true, message: '共享已停止。' });
  }

  finish(session, reason = '') {
    if (session.stopPromise) return session.stopPromise;
    session.stopping = true;
    session.stopPromise = Promise.resolve().then(async () => {
      let relayStopped = true;
      if (session.child && !session.relayClosed) {
        this.terminateRelay();
        relayStopped = await waitForClose(session.closed, 2500);
      }
      session.cancelRelayWait?.();
      await session.boot.catch(() => {});
      await Promise.allSettled([...session.operations.values()]);
      const outcomes = await Promise.allSettled([...session.owned].map(serial => {
        const record = this.journal.records.get(serial);
        return record ? this.clearRecord(record) : Promise.resolve();
      }));
      const pending = outcomes.filter(outcome => outcome.status === 'rejected').length;
      const errors = [];
      if (reason) errors.push(reason);
      if (pending) errors.push(pending + ' 台设备仍待清理，可在诊断页重试。');
      if (!relayStopped) errors.push('中继还未退出，请重试停止。');
      if (relayStopped) this.session = null;
      else session.stopPromise = null;
      const message = errors.join(' ');
      this.publish(message);
      this.log(errors.length ? 'warn' : 'info', message || '共享已停止，已处理本次会话。');
      return { success: errors.length === 0, message: message || '共享已停止。' };
    });
    this.publish();
    return session.stopPromise;
  }

  terminateRelay() {
    const session = this.session;
    try {
      if (session?.child && !session.relayClosed) session.child.kill();
    } catch (error) {
      this.log('error', '无法停止中继。' + error.message);
    }
  }
}

module.exports = { GnirehtetManager };
