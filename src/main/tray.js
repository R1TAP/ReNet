const path = require('node:path');
const { Menu, Tray, nativeImage } = require('electron');

class TrayManager {
  init(commands) {
    this.commands = commands;
    const images = path.join(__dirname, '..', 'assets');
    this.idle = nativeImage.createFromPath(path.join(images, 'icon.png')).resize({ width: 16, height: 16 });
    this.active = nativeImage.createFromPath(path.join(images, 'icon-active.png')).resize({ width: 16, height: 16 });
    this.tray = new Tray(this.idle);
    this.tray.on('click', commands.show);
  }

  update({ device, session, config, restartingAdb, loginEnabled }) {
    if (!this.tray) return;
    const status = {
      STOPPED: '空闲', ERROR: '需处理', STARTING: '中继启动中',
      WAITING: '等待设备隧道', CONNECTED: session.connectedCount + ' 条隧道已连接', STOPPING: '正在停止'
    }[session.state];
    this.tray.setImage(session.state === 'CONNECTED' ? this.active : this.idle);
    this.tray.setToolTip('ReNet · ' + status);

    const action = async (command, ...args) => {
      const result = await command(...args);
      if (result?.success === false) {
        this.commands.notice(result.message);
        this.commands.show();
      }
    };
    const selected = config.selectedDevice || device.devices.find(item => item.state === 'device')?.serial;
    const choices = device.devices.map(item => ({
      label: (item.displayName || (item.model === item.serial ? 'Android 设备' : item.model)) + (item.state === 'device' ? '' : ' · 未就绪'),
      type: 'radio', checked: selected === item.serial, enabled: item.state === 'device',
      click: () => void action(this.commands.select, item.serial)
    }));
    if (choices.length) choices.push({ label: '全部已授权设备', type: 'radio', checked: selected === 'all',
      click: () => void action(this.commands.select, 'all') });

    this.tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'ReNet · ' + status, enabled: false },
      { label: '显示主窗口', click: this.commands.show },
      { label: session.active ? '停止共享' : '开始共享',
        enabled: (session.state !== 'STOPPING' || Boolean(session.error)) && !restartingAdb,
        click: () => void action(session.active ? this.commands.stop : this.commands.start) },
      { label: '共享设备', enabled: choices.length > 0 && !session.active, submenu: choices },
      { type: 'separator' },
      { label: '登录 Windows 时启动', type: 'checkbox', checked: config.autoStart, enabled: loginEnabled,
        click: item => void action(this.commands.save, { autoStart: item.checked }) },
      { label: '退出 ReNet', click: this.commands.quit }
    ]));
  }

  destroy() {
    this.tray?.destroy();
  }
}

module.exports = TrayManager;
