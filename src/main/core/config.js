const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');
const { defaults, validateSetting, mergeSettings } = require('./settings');

class ConfigManager {
  constructor() {
    this.configPath = path.join(app.getPath('userData'), 'renet-config.json');
    this.config = { ...defaults };
    try {
      const saved = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      for (const key of Object.keys(defaults)) {
        if (!Object.hasOwn(saved, key)) continue;
        try {
          this.config[key] = validateSetting(key, saved[key]);
        } catch (error) {
          console.warn('Ignored invalid ReNet setting', key, error.message);
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('Unable to load ReNet settings', error);
    }
    if (this.config.adbMode === 'custom' && !this.config.customAdbPath) this.config.adbMode = defaults.adbMode;
  }

  save(changes) {
    const updated = mergeSettings(this.config, changes);
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    const temporary = this.configPath + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(updated, null, 2), 'utf8');
    fs.renameSync(temporary, this.configPath);
    this.config = updated;
    return this.getAll();
  }

  get(key) {
    return this.config[key];
  }

  getAll() {
    return { ...this.config };
  }
}

module.exports = ConfigManager;
