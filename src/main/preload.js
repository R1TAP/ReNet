const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const handler = (_event, value) => callback(value);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

contextBridge.exposeInMainWorld('renetApi', {
  snapshot: () => ipcRenderer.invoke('renet:snapshot'),
  refresh: () => ipcRenderer.invoke('renet:refresh'),
  start: () => ipcRenderer.invoke('renet:start'),
  stop: () => ipcRenderer.invoke('renet:stop'),
  select: serial => ipcRenderer.invoke('renet:select', serial),
  save: changes => ipcRenderer.invoke('renet:save', changes),
  checkAdb: draft => ipcRenderer.invoke('renet:check-adb', draft),
  restartAdb: () => ipcRenderer.invoke('renet:restart-adb'),
  diagnostics: () => ipcRenderer.invoke('renet:diagnostics'),
  cleanup: () => ipcRenderer.invoke('renet:cleanup'),
  clearLog: () => ipcRenderer.invoke('renet:clear-log'),
  chooseAdb: suggested => ipcRenderer.invoke('renet:choose-adb', suggested),
  windowAction: action => ipcRenderer.invoke('window:action', action),
  onChanged: callback => subscribe('renet:changed', callback),
  onLog: callback => subscribe('renet:log', callback),
  onMaximized: callback => subscribe('window:maximized', callback)
});
