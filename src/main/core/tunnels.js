const fs = require('node:fs');
const path = require('node:path');
const { serialPattern } = require('./settings');

class TunnelJournal {
  constructor(file) {
    this.file = file;
    this.records = new Map();
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const record of saved) {
        if (typeof record?.serial !== 'string' || !serialPattern.test(record.serial) ||
            typeof record.adb !== 'string' || !path.isAbsolute(record.adb) ||
            !Number.isInteger(record.port) || record.port < 1 || record.port > 65535) continue;
        this.records.set(record.serial, { ...record, stopApp: record.stopApp === true });
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('Unable to load ReNet tunnel journal', error);
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = this.file + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify([...this.records.values()]), 'utf8');
    fs.renameSync(temporary, this.file);
  }

  set(record) {
    this.records.set(record.serial, record);
    this.save();
  }

  delete(serial) {
    const previous = this.records.get(serial);
    this.records.delete(serial);
    try {
      this.save();
    } catch (error) {
      if (previous) this.records.set(serial, previous);
      throw error;
    }
  }
}

module.exports = TunnelJournal;
