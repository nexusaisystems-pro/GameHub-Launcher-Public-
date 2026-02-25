const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const Store = require('electron-store');
const log = require('electron-log');
const { findSteamPath, findDayZPath, launchDayZWithMods } = require('./steamLauncher');
const { checkMods, scanInstalledMods } = require('./modChecker');
const { queryServerModIds } = require('./a2sQuery');

log.transports.file.level = 'info';
console.log = log.log.bind(log);
console.error = log.error.bind(log);
console.warn = log.warn.bind(log);
console.info = log.info.bind(log);

const BACKEND_URL = process.env.NODE_ENV === 'development'
  ? 'http://localhost:5000'
  : 'https://gamehublauncher.com';

const store = new Store({
  defaults: {
    steamPath: null,
    dayzPath: null,
    additionalParameters: '',
    windowBounds: { width: 1280, height: 860 },
  }
});

let mainWindow;

function autoDetectPaths() {
  const currentSteam = store.get('steamPath');
  const currentDayZ = store.get('dayzPath');

  if (!currentSteam) {
    const detected = findSteamPath();
    if (detected) {
      store.set('steamPath', detected);
      log.info('[Setup] Auto-detected Steam path:', detected);
    }
  }

  const steamPath = store.get('steamPath');
  if (!currentDayZ && steamPath) {
    const detected = findDayZPath(steamPath);
    if (detected) {
      store.set('dayzPath', detected);
      log.info('[Setup] Auto-detected DayZ path:', detected);
    }
  }
}

function createWindow() {
  const bounds = store.get('windowBounds');

  mainWindow = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    minWidth: 900,
    minHeight: 600,
    title: 'GameHub Launcher',
    icon: path.join(__dirname, 'build', 'icon.png'),
    backgroundColor: '#0a0a0a',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    }
  });

  mainWindow.loadURL(BACKEND_URL);

  mainWindow.webContents.on('did-finish-load', () => {
    const steamPath = store.get('steamPath');
    const dayzPath = store.get('dayzPath');
    const steamOk = steamPath && fs.existsSync(path.join(steamPath, 'steam.exe'));
    const dayzOk = dayzPath && fs.existsSync(dayzPath);
    
    mainWindow.webContents.send('desktop-ready', {
      steamPath: steamPath || null,
      dayzPath: dayzPath || null,
      steamAvailable: !!steamOk,
      dayzDetected: !!dayzOk,
    });
    log.info('[App] Sent desktop-ready to renderer');
  });

  mainWindow.on('resize', () => {
    const [width, height] = mainWindow.getSize();
    store.set('windowBounds', { width, height });
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  log.info('[App] Window created, loading:', BACKEND_URL);
}

app.whenReady().then(() => {
  autoDetectPaths();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ─── IPC: Settings ───────────────────────────────────────────────

ipcMain.handle('load-settings', async () => {
  const settings = {
    steamPath: store.get('steamPath'),
    dayzPath: store.get('dayzPath'),
    additionalParameters: store.get('additionalParameters'),
  };

  const steamOk = settings.steamPath && fs.existsSync(path.join(settings.steamPath, 'steam.exe'));
  const dayzOk = settings.dayzPath && fs.existsSync(settings.dayzPath);

  return {
    ...settings,
    steamDetected: !!steamOk,
    dayzDetected: !!dayzOk,
  };
});

ipcMain.handle('save-settings', async (_event, settings) => {
  if (settings.steamPath !== undefined) store.set('steamPath', settings.steamPath);
  if (settings.dayzPath !== undefined) store.set('dayzPath', settings.dayzPath);
  if (settings.additionalParameters !== undefined) store.set('additionalParameters', settings.additionalParameters);
  log.info('[Settings] Saved:', JSON.stringify(settings));
  return { success: true };
});

ipcMain.handle('browse-folder', async (_event, { title }) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: title || 'Select folder',
    properties: ['openDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

// ─── IPC: Mod Checking ──────────────────────────────────────────

ipcMain.handle('check-mods', async (_event, { requiredModIds }) => {
  const steamPath = store.get('steamPath');
  if (!steamPath) {
    return { installedIds: [], missingIds: requiredModIds, error: 'Steam path not configured' };
  }
  return checkMods(requiredModIds, steamPath);
});

ipcMain.handle('get-installed-mods', async () => {
  const steamPath = store.get('steamPath');
  if (!steamPath) return [];
  const { installedIds } = scanInstalledMods(steamPath);
  return installedIds;
});

// ─── IPC: Direct A2S Query ───────────────────────────────────────

ipcMain.handle('query-server-mods', async (_event, { ip, port }) => {
  const gamePort = parseInt(port) || 2302;
  log.info(`[A2S] Direct query request: ${ip}:${gamePort}`);
  return queryServerModIds(ip, gamePort);
});

// ─── IPC: Launch Game ────────────────────────────────────────────

ipcMain.handle('join-server', async (_event, { ip, port, mods }) => {
  const settings = {
    steamPath: store.get('steamPath'),
    dayzPath: store.get('dayzPath'),
    additionalParameters: store.get('additionalParameters'),
  };

  log.info(`[Join] Server: ${ip}:${port}, Mods: ${mods ? mods.length : 0}`);
  return launchDayZWithMods(settings, ip, port, mods || []);
});

// ─── IPC: Open Workshop Pages ────────────────────────────────────

ipcMain.handle('open-workshop-pages', async (_event, { workshopIds }) => {
  const ids = workshopIds || [];
  for (const id of ids.slice(0, 20)) {
    shell.openExternal(`https://steamcommunity.com/sharedfiles/filedetails/?id=${id}`);
  }
  log.info(`[Workshop] Opened ${Math.min(ids.length, 20)} workshop pages`);
  return { success: true, opened: Math.min(ids.length, 20) };
});

// ─── IPC: Local Favorites ────────────────────────────────────────

ipcMain.handle('get-favorites', async () => {
  return {
    favorites: store.get('favorites', []),
    recent: store.get('recentServers', []),
    watchlist: store.get('watchlist', []),
  };
});

ipcMain.handle('save-favorites', async (_event, data) => {
  if (data.favorites !== undefined) store.set('favorites', data.favorites);
  if (data.recent !== undefined) store.set('recentServers', data.recent);
  if (data.watchlist !== undefined) store.set('watchlist', data.watchlist);
  log.info('[Favorites] Saved:', { favorites: (data.favorites || []).length, watchlist: (data.watchlist || []).length });
  return { success: true };
});

ipcMain.handle('get-session-id', async () => {
  let sessionId = store.get('sessionId');
  if (!sessionId) {
    sessionId = 'desktop-' + require('crypto').randomUUID();
    store.set('sessionId', sessionId);
    log.info('[Session] Generated new sessionId:', sessionId);
  }
  return sessionId;
});

// ─── IPC: Utility ────────────────────────────────────────────────

ipcMain.handle('close-app', () => {
  app.quit();
});

ipcMain.handle('get-app-info', async () => {
  return {
    version: app.getVersion(),
    isDesktop: true,
    platform: process.platform,
    backendUrl: BACKEND_URL,
  };
});

ipcMain.handle('open-log-folder', async () => {
  const logPath = log.transports.file.getFile().path;
  shell.showItemInFolder(logPath);
  log.info('[Log] Opened log folder for user:', logPath);
  return { success: true, path: logPath };
});

log.info('[App] GameHub Launcher Phase 1 initialized');
