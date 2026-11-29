const { EventEmitter } = require('node:events');
const { serialPattern } = require('./settings');
const tools = require('./tools');

const knownNames = new Map([['SM-X810', 'Galaxy Tab S9+']]);
const nameQuery = [
  'ro.product.marketname', 'ro.product.vendor.marketname', 'ro.product.odm.marketname',
  'ro.vendor.oplus.market.enname', 'ro.vendor.oplus.market.name', 'ro.vivo.market.name', 'ro.config.marketing_name'
].map(property => 'getprop ' + property).join('; ');

function firstMarketingName(output, device) {
  return output.split(/\r?\n/).map(line => line.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replaceAll('_', ' ').trim().replace(/\s+/g, ' ')).find(name => name && name.length <= 96 &&
    !/^(?:null|undefined|unknown|none|n\/a|-)$/i.test(name) &&
    name.toLowerCase() !== device.model.toLowerCase() && name !== device.serial);
}

function parseDevices(output) {
  return output.split(/\r?\n/).flatMap(line => {
    const [serial, state, ...fields] = line.trim().split(/\s+/);
    if (!serialPattern.test(serial) || !['device', 'unauthorized', 'offline', 'recovery', 'sideload', 'bootloader', 'no'].includes(state)) return [];
    const model = fields.find(field => field.startsWith('model:'))?.slice(6).replaceAll('_', ' ');
    const transport = fields.some(field => field.startsWith('usb:')) ? 'usb'
      : serial.includes(':') || serial.endsWith('._adb-tls-connect._tcp') || serial.startsWith('emulator-') ? 'other' : 'unknown';
    const displayName = model && knownNames.get(model.toUpperCase().replace(/ +/g, '-'));
    return [{ serial, state, model: model || serial, transport, ...(displayName && { displayName }) }];
  });
}

class DeviceManager extends EventEmitter {
  constructor(onTool, runAdb = tools.runAdb) {
    super();
    this.onTool = onTool;
    this.runAdb = runAdb;
    this.snapshot = { devices: [], error: '', source: null, scanning: true };
    this.generation = 0;
    this.scan = null;
    this.names = new Map();
  }

  publish(next) {
    if (JSON.stringify(next) === JSON.stringify(this.snapshot)) return;
    this.snapshot = next;
    this.emit('changed', this.snapshot);
  }

  applyNames(next) {
    if (this.snapshot.source !== next.source) this.names.clear();
    const ready = new Map(next.devices.filter(device => device.state === 'device').map(device => [device.serial, device.model]));
    for (const [serial, entry] of this.names) {
      if (ready.get(serial) !== entry.model) this.names.delete(serial);
    }
    next.devices = next.devices.map(device => {
      const name = this.names.get(device.serial)?.name;
      return name ? { ...device, displayName: name } : device;
    });
  }

  enrichNames(devices, source, generation) {
    for (const device of devices) {
      if (device.state !== 'device' || device.displayName || this.names.has(device.serial)) continue;
      const entry = { model: device.model };
      this.names.set(device.serial, entry);
      void Promise.resolve().then(() => this.runAdb(source, ['-s', device.serial, 'shell', nameQuery], 1800))
        .then(output => {
          if (generation !== this.generation || this.names.get(device.serial) !== entry) return;
          const name = firstMarketingName(output, device);
          if (!name) return;
          entry.name = name;
          this.publish({ ...this.snapshot, devices: this.snapshot.devices.map(item =>
            item.serial === device.serial ? { ...item, displayName: name } : item) });
        }).catch(() => {});
    }
  }

  async refresh() {
    const generation = this.generation;
    if (this.scan?.generation === generation) return this.scan.promise;
    const promise = Promise.resolve().then(async () => {
      let source;
      let next;
      try {
        source = this.onTool();
        const output = await this.runAdb(source, ['devices', '-l']);
        next = { devices: parseDevices(output), error: '', source, scanning: false };
      } catch (error) {
        next = { devices: [], error: error.message, source: source || null, scanning: false };
      }
      if (generation === this.generation) {
        this.applyNames(next);
        this.publish(next);
        if (generation === this.generation && !next.error) this.enrichNames(next.devices, source, generation);
      }
      return this.snapshot;
    }).finally(() => {
      if (this.scan?.promise === promise) this.scan = null;
    });
    this.scan = { generation, promise };
    return promise;
  }

  reset() {
    this.generation += 1;
    this.names.clear();
    this.snapshot = { devices: [], error: '', source: null, scanning: true };
    this.emit('changed', this.snapshot);
    return this.refresh();
  }

  startPolling() {
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), 2500);
  }

  stopPolling() {
    clearInterval(this.timer);
    this.generation += 1;
  }
}

module.exports = { DeviceManager, parseDevices };
