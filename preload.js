const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isDesktop: true,

  loadSettings: () => ipcRenderer.invoke('load-settings'),
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
  browseFolder: (opts) => ipcRenderer.invoke('browse-folder', opts),

  checkMods: (data) => ipcRenderer.invoke('check-mods', data),
  getInstalledMods: () => ipcRenderer.invoke('get-installed-mods'),

  joinServer: (data) => ipcRenderer.invoke('join-server', data),

  openWorkshopPages: (data) => ipcRenderer.invoke('open-workshop-pages', data),

  closeApp: () => ipcRenderer.invoke('close-app'),
  getAppInfo: () => ipcRenderer.invoke('get-app-info'),
});
