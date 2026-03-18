const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { exec } = require('child_process');
const Store = require('electron-store');
const log = require('electron-log');
const { findSteamPath, findDayZPath, launchDayZWithMods, getSteamLibraries, getLocalDayZBuild } = require('./steamLauncher');
const { checkMods, scanInstalledMods, buildJunctionNameMap, checkModUpdates, checkWorkshopAvailability, getModProgressFromFilesystem, markModsAsUpdated, setStampsPath, invalidateScanCache } = require('./modChecker');
const { queryServerModIds } = require('./a2sQuery');
const { findLatestRpt, parseRptLog } = require('./rptParser');

log.transports.file.level = 'info';
console.log = log.log.bind(log);
console.error = log.error.bind(log);
console.warn = log.warn.bind(log);
console.info = log.info.bind(log);

let steamClient = null;

// Module-level: intentionally unbounded — accumulates one entry per unique modId seen.
// Memory impact is negligible. Not cleared between server joins by design.
const modPreviousStates = new Map();

// Module-level cache for Steam library paths — avoids N filesystem reads per poll tick.
// Invalidated when the user changes their Steam path in Settings.
let _steamLibsCache = null;
let _steamLibsCacheTime = 0;
const STEAM_LIBS_CACHE_TTL = 30_000; // 30 seconds

function getCachedSteamLibraries() {
  const steamPath = store.get('steamPath') || null;
  if (!steamPath) return [];
  const now = Date.now();
  if (_steamLibsCache && (now - _steamLibsCacheTime) < STEAM_LIBS_CACHE_TTL) {
    return _steamLibsCache;
  }
  _steamLibsCache = getSteamLibraries(steamPath);
  _steamLibsCacheTime = now;
  return _steamLibsCache;
}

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

// ─── Deep Link Handling ───────────────────────────────────────────
// pendingDeepLink holds a parsed payload when mainWindow doesn't exist yet
// (macOS cold-launch: open-url fires before app.whenReady completes).
let pendingDeepLink = null;
// pendingAuthToken holds a ghb_ token from a gamehub://auth-complete deep link.
// The renderer pulls it via get-pending-auth-token IPC after mounting its listener,
// avoiding the race where the push IPC fired before React's useEffect registered.
let pendingAuthToken = null;

// Safe query-param extractor for custom-protocol deep links (gamehub://)
// new URL() handles these fine in modern Node but a regex fallback avoids edge cases.
function getDeepLinkParam(url, key) {
  try {
    return new URL(url).searchParams.get(key);
  } catch {
    const match = url.match(new RegExp('[?&]' + key + '=([^&]*)'));
    return match ? decodeURIComponent(match[1]) : null;
  }
}

// MUST be defined at module level — open-url can fire before app.whenReady on macOS.
function handleDeepLink(url) {
  try {
    log.info('[DeepLink] Received:', url);
    const parsed = new URL(url);

    if (parsed.hostname === 'auth-complete') {
      const token = getDeepLinkParam(url, 'token');
      log.info('[Auth] Deep link token received — mainWindow:', !!mainWindow, 'token prefix:', token ? token.substring(0, 6) : 'none');
      if (token) {
        store.set('authToken', token);
        pendingAuthToken = token; // renderer pulls this via get-pending-auth-token after mounting
      }
      if (mainWindow) {
        // Reload so initAuth() and the pull check both run with the new token in store.
        // No push IPC here — did-finish-load fires before React's useEffect registers its listener,
        // so push was a race. The renderer now pulls via get-pending-auth-token instead.
        mainWindow.loadURL(BACKEND_URL);
        mainWindow.focus();
      }
      return;
    }

    if (parsed.hostname !== 'join') {
      log.warn('[DeepLink] Unknown path:', parsed.hostname);
      return;
    }
    const serverAddress = parsed.searchParams.get('server') || '';
    const modsParam = parsed.searchParams.get('mods') || '';
    const serverName = decodeURIComponent(parsed.searchParams.get('name') || '');
    const modIds = modsParam ? modsParam.split(',').filter(Boolean) : [];
    // Shape must match DeepLinkJoinRequest in desktop-context.tsx
    const payload = {
      serverAddress,
      serverName,
      a2sSuccess: false,
      fallbackUsed: modIds.length > 0,
      requiredMods: modIds.map(id => ({ steamWorkshopId: parseInt(id, 10), name: id })),
      installedMods: [],
      missingMods: [],
      serverInfo: null,
    };
    log.info('[DeepLink] Parsed join request:', { serverAddress, serverName, modCount: modIds.length });
    if (mainWindow) {
      // App already running (second-instance / warm launch) — renderer listener is active, send directly
      mainWindow.webContents.send('deep-link-join', payload);
    } else {
      pendingDeepLink = payload; // replayed after createWindow via pull model
    }
  } catch (err) {
    log.error('[DeepLink] Failed to parse URL:', err.message, url);
  }
}

// Single-instance lock — must be at module level (outside whenReady).
// Second launches forward their gamehub:// URL to the running instance, then exit.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  // app.quit() is async; the gotLock guard inside whenReady prevents any further work.
}

// macOS: OS calls open-url for gamehub:// links (can fire before whenReady on cold launch)
app.on('open-url', (event, url) => {
  event.preventDefault();
  handleDeepLink(url);
});

// Windows/Linux: already-running instance receives the URL here
app.on('second-instance', (_event, commandLine) => {
  const url = commandLine.find(arg => arg.startsWith('gamehub://'));
  if (url) handleDeepLink(url);
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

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

  // One-time guard: did-finish-load fires on every navigation (redirects, auth, etc).
  // Only send desktop-ready on the first fire per window session.
  let desktopReadySent = false;

  mainWindow = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    minWidth: 900,
    minHeight: 600,
    title: 'GameHub Launcher',
    icon: path.join(__dirname, 'build', 'icon.png'),
    backgroundColor: '#0a0a0a',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    }
  });

  // Show the window only after Chromium has painted the first frame — eliminates
  // the blank dark window shown while gamehublauncher.com loads over the network.
  mainWindow.once('ready-to-show', () => mainWindow.show());

  // Safety net: show after 5 s regardless, in case ready-to-show never fires
  // (e.g. page load failure or network error).
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
    }
  }, 5000);

  mainWindow.loadURL(BACKEND_URL);

  mainWindow.webContents.on('did-finish-load', () => {
    if (desktopReadySent) return;
    desktopReadySent = true;

    const steamPath = store.get('steamPath');
    const dayzPath = store.get('dayzPath');
    const steamOk = steamPath && fs.existsSync(path.join(steamPath, 'steam.exe'));
    const dayzOk = dayzPath && fs.existsSync(dayzPath);

    // Windows cold-start: if the app was launched via a gamehub:// URL, parse it into
    // pendingDeepLink / pendingAuthToken NOW — before desktop-ready is sent — so the
    // renderer can pull synchronously inside onDesktopReady without any timing race.
    const startUrl = process.argv.find(arg => arg.startsWith('gamehub://'));
    if (startUrl) {
      try {
        const parsed = new URL(startUrl);
        if (parsed.hostname === 'join' && !pendingDeepLink) {
          const serverAddress = parsed.searchParams.get('server') || '';
          const modsParam = parsed.searchParams.get('mods') || '';
          const serverName = decodeURIComponent(parsed.searchParams.get('name') || '');
          const modIds = modsParam ? modsParam.split(',').filter(Boolean) : [];
          pendingDeepLink = {
            serverAddress,
            serverName,
            a2sSuccess: false,
            fallbackUsed: modIds.length > 0,
            requiredMods: modIds.map(id => ({ steamWorkshopId: parseInt(id, 10), name: id })),
            installedMods: [],
            missingMods: [],
            serverInfo: null,
          };
          log.info('[DeepLink] Cold-start argv set before desktop-ready:', { serverAddress, serverName, modCount: modIds.length });
        } else if (parsed.hostname === 'auth-complete') {
          const token = getDeepLinkParam(startUrl, 'token');
          if (token) {
            store.set('authToken', token);
            pendingAuthToken = token;
            log.info('[Auth] Cold-start argv auth token saved — prefix:', token.substring(0, 6));
          }
        }
      } catch (err) {
        log.error('[DeepLink] Cold-start argv parse failed:', err.message);
      }
    }
    
    mainWindow.webContents.send('desktop-ready', {
      steamPath: steamPath || null,
      dayzPath: dayzPath || null,
      steamAvailable: !!steamOk,
      dayzDetected: !!dayzOk,
      steamworksAvailable: !!steamClient,
      hasPendingDeepLink: !!pendingDeepLink,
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
  if (!gotLock) return; // second instance already quit — nothing to do here

  // Load persisted mod-update grace stamps so we don't re-flag freshly-updated mods.
  setStampsPath(path.join(app.getPath('userData'), 'modUpdateStamps.json'));

  // Registers protocol at runtime (dev + repair installs).
  // Production installs ALSO register via the protocols key in electron-builder.yml.
  // Both are needed: builder config handles install/uninstall, this call handles dev and repairs.
  // NOTE: In dev (unpackaged), this registers the raw electron binary — deep links only work
  // correctly in a packaged build.
  app.setAsDefaultProtocolClient('gamehub');

  // Write steam_appid.txt unconditionally — idempotent, self-corrects stale/corrupt files.
  // Packaged: write next to the .exe (Steamworks SDK lookup location) with userData fallback.
  // process.resourcesPath points to resources\ which is read-only for standard users — don't use it.
  try {
    let appIdPath;
    if (app.isPackaged) {
      const execDir = path.dirname(process.execPath);
      const primaryPath = path.join(execDir, 'steam_appid.txt');
      try {
        fs.writeFileSync(primaryPath, '221100');
        appIdPath = primaryPath;
      } catch (_) {
        // Primary failed (e.g. locked-down install dir) — fall back to writable AppData folder
        try {
          appIdPath = path.join(app.getPath('userData'), 'steam_appid.txt');
          fs.writeFileSync(appIdPath, '221100');
        } catch (fallbackErr) {
          log.warn('[Steamworks] Both write paths failed:', fallbackErr.message);
          throw fallbackErr;
        }
      }
    } else {
      appIdPath = path.join(__dirname, 'steam_appid.txt');
      fs.writeFileSync(appIdPath, '221100');
    }
    log.info('[Steamworks] Wrote steam_appid.txt to:', appIdPath);
  } catch (e) {
    log.warn('[Steamworks] Could not write steam_appid.txt:', e.message);
  }

  // Initialize Steamworks SDK — requires Steam to be running
  try {
    const steamworks = require('steamworks.js');
    steamClient = steamworks.init(221100);
    log.info('[Steamworks] Initialized successfully');

    // One-time API surface dump — helps locate runCallbacks if it moves between versions.
    try {
      const swKeys = Object.getOwnPropertyNames(steamworks).join(', ');
      const scOwnKeys = Object.getOwnPropertyNames(steamClient).join(', ');
      const scProtoKeys = Object.getOwnPropertyNames(Object.getPrototypeOf(steamClient) || {}).join(', ');
      log.info(`[Steamworks] module keys: ${swKeys}`);
      log.info(`[Steamworks] client own keys: ${scOwnKeys}`);
      log.info(`[Steamworks] client proto keys: ${scProtoKeys}`);
    } catch (e) {
      log.info('[Steamworks] API surface dump failed:', e.message);
    }

    // CRITICAL: runCallbacks must be called on an interval or downloads never progress.
    // typeof is unreliable on NAPI native bindings in packaged Electron — use try-catch probe.
    const candidates = [
      ['steamClient.runCallbacks',        () => steamClient.runCallbacks()],
      ['steamworks.runCallbacks',         () => steamworks.runCallbacks()],
      ['require steamworks.js',           () => require('steamworks.js').runCallbacks()],
      ['steamClient.callback.run',        () => steamClient.callback.run()],
      ['steamworks.SteamApi.runCallbacks',() => steamworks.SteamApi.runCallbacks()],
    ];
    let runCbFn = null;
    for (const [label, probe] of candidates) {
      try {
        probe();
        runCbFn = probe;
        log.info(`[Steamworks] runCallbacks found via: ${label}`);
        break;
      } catch (e) {
        log.info(`[Steamworks] ${label} unavailable: ${e.message}`);
      }
    }
    if (runCbFn) {
      let runCbBusy = false;
      setInterval(() => {
        if (runCbBusy) {
          log.warn('[Steamworks] runCallbacks skipped — previous call still executing');
          return;
        }
        runCbBusy = true;
        try {
          runCbFn();
        } catch (e) {
          log.warn('[Steamworks] runCallbacks error:', e?.message ?? e);
        } finally {
          runCbBusy = false;
        }
      }, 1000);
      log.info('[Steamworks] runCallbacks loop started (1s, guarded)');
    } else {
      log.warn(`[Steamworks] runCallbacks not found — tried: ${candidates.map(c => c[0]).join(', ')}`);
    }
  } catch (err) {
    log.warn('[Steamworks] Failed to initialize (Steam not running?):', err.message);
    steamClient = null;
  }

  autoDetectPaths();
  createWindow();

  // ─── Auto-updater ─────────────────────────────────────────────────────────
  // Only runs in packaged builds — no update server exists in dev.
  // Workflow is workflow_dispatch-only so --publish always is safe (no accidental pushes).
  if (app.isPackaged) {
    autoUpdater.logger = log;
    // macOS: no notarisation yet — check only, never auto-download (Gatekeeper blocks it).
    if (process.platform === 'darwin') {
      autoUpdater.autoDownload = false;
    }
    autoUpdater.checkForUpdatesAndNotify().catch(err => {
      log.warn('[AutoUpdater] Update check failed:', err?.message);
    });
    // macOS: update-available fires once (autoDownload=false). Send banner with link.
    autoUpdater.on('update-available', (info) => {
      log.info('[AutoUpdater] Update available:', info.version);
      if (process.platform === 'darwin' && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update-ready', {
          version: info.version,
          platform: process.platform,
          downloadOnly: true,
        });
      }
    });
    // Windows / Linux: update-downloaded fires when the file is ready to install.
    autoUpdater.on('update-downloaded', (info) => {
      log.info('[AutoUpdater] Update downloaded:', info.version);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update-ready', {
          version: info.version,
          platform: process.platform,
          downloadOnly: false,
        });
      }
    });
  }

  // After the window loads: handle cold-start deep links (both Windows argv and macOS queue)
  // Test matrix:
  //   App running   + web link clicked  → second-instance fires  → renderer listener active → send directly
  //   App closed    + web link clicked  → app launches, argv has gamehub:// URL → queue into pendingDeepLink
  //   macOS cold launch via link        → open-url fires early   → pendingDeepLink queued → renderer pulls
  //   App not installed                 → 4 s timeout on web modal → download button shown
  //
  // Pull model: renderer calls get-pending-deep-link IPC invoke after registering its ipcRenderer.on listener.
  // This avoids the race where webContents.send fires before React mounts and the message is dropped.
  // The 3s fallback push covers rare cases where the renderer never invokes the pull (e.g. IPC not available).
  mainWindow.webContents.once('did-finish-load', () => {
    // argv is now parsed in HANDLER A (the .on handler above) so pendingDeepLink is already set
    // by the time desktop-ready is sent. The renderer pulls it inside onDesktopReady.

    // Fallback push — fires only if renderer never pulled via get-pending-deep-link.
    // 3000ms gives React time to mount, register context providers, and call the IPC invoke.
    if (pendingDeepLink) {
      setTimeout(() => {
        if (pendingDeepLink && mainWindow && !mainWindow.isDestroyed()) {
          log.info('[DeepLink] Fallback push (renderer did not pull in time)');
          mainWindow.webContents.send('deep-link-join', pendingDeepLink);
          pendingDeepLink = null;
        }
      }, 3000);
    }
  });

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
    logReportConsent: store.get('logReportConsent', false),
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
  if (settings.steamPath !== undefined) {
    store.set('steamPath', settings.steamPath);
    _steamLibsCache = null; // invalidate library cache when Steam path changes
    invalidateScanCache();
  }
  if (settings.dayzPath !== undefined) store.set('dayzPath', settings.dayzPath);
  if (settings.additionalParameters !== undefined) store.set('additionalParameters', settings.additionalParameters);
  if (settings.logReportConsent !== undefined) store.set('logReportConsent', Boolean(settings.logReportConsent));
  log.info('[Settings] Saved:', JSON.stringify(settings));
  return { success: true };
});

// Pull model for cold-start deep links — renderer calls this after registering its ipcRenderer.on listener.
// Clears pendingDeepLink so the 3s fallback push is a no-op.
ipcMain.handle('get-pending-deep-link', () => {
  const link = pendingDeepLink;
  pendingDeepLink = null;
  return link;
});

// Pull model for auth tokens from gamehub://auth-complete deep links.
// Renderer calls this after mounting (inside useEffect) so there is no race with React startup.
// Clears pendingAuthToken so it is consumed exactly once.
ipcMain.handle('get-pending-auth-token', () => {
  const token = pendingAuthToken;
  pendingAuthToken = null;
  if (token) log.info('[Auth] Renderer pulled pending auth token — prefix:', token.substring(0, 6));
  return token || null;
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
  const { installedIds, missingIds } = checkMods(requiredModIds, steamPath);
  return { installedIds, missingIds };
});

ipcMain.handle('check-mod-updates', async (_event, { modIds }) => {
  const steamPath = store.get('steamPath');
  if (!steamPath) return { outdated: [], upToDate: [], apiError: false };
  return checkModUpdates(modIds || [], steamPath);
});

ipcMain.handle('mark-mods-updated', async (_event, { modIds }) => {
  markModsAsUpdated(modIds || []);
  invalidateScanCache();
  return { success: true };
});

ipcMain.handle('get-installed-mods', async () => {
  const steamPath = store.get('steamPath');
  if (!steamPath) return [];
  // Returns Array<{ workshopId, size, timeupdated, timetouched }> — enriched from appworkshop_221100.acf
  const { installedIds } = scanInstalledMods(steamPath);
  return installedIds;
});

ipcMain.handle('get-dayz-build', async () => {
  const steamPath = store.get('steamPath');
  if (!steamPath) return null;
  return getLocalDayZBuild(steamPath);
});

// ─── IPC: Log forwarding ─────────────────────────────────────────

ipcMain.handle('log-info', (_event, tag, message) => {
  log.info(`[${tag}] ${message}`);
});

// ─── IPC: Direct A2S Query ───────────────────────────────────────

ipcMain.handle('query-server-mods', async (_event, { ip, port, name }) => {
  const gamePort = parseInt(port) || 2302;
  log.info(`[A2S] Direct query request: ${ip}:${gamePort}`);
  const steamPath = store.get('steamPath');
  const junctionMap = steamPath ? buildJunctionNameMap(steamPath) : {};
  const result = await queryServerModIds(ip, gamePort, junctionMap, name ?? '');
  if (result?.dzsaBanned === true) {
    const address = `${ip}:${gamePort}`;
    fetch(`https://gamehublauncher.com/api/servers/${encodeURIComponent(address)}/flag-banned`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
      .then(res => {
        if (!res.ok) log.warn(`[FlagBanned] Server not found in DB: ${address} (${res.status})`);
        else log.info(`[FlagBanned] Reported DZSA ban for ${address}`);
      })
      .catch(err => log.warn('[FlagBanned] Failed to report ban:', err.message));
  }
  return result;
});

// ─── DZSA Import ─────────────────────────────────────────────────

function safeReadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function normaliseAddress(addr) {
  if (!addr) return '';
  return String(addr)
    .replace(/^(steam|dayz):\/\/connect\//i, '')
    .replace(/\/$/, '')
    .trim();
}

function findDzsaData() {
  if (!process.env.APPDATA) {
    return { found: false, favourites: [], recentServers: [] };
  }
  const dzsaPath = path.join(process.env.APPDATA, 'DayZSALauncher');
  if (!fs.existsSync(dzsaPath)) {
    return { found: false, favourites: [], recentServers: [] };
  }

  const rawFavs = safeReadJson(path.join(dzsaPath, 'favourites.json'));
  const rawRecent = safeReadJson(path.join(dzsaPath, 'recentservers.json'));

  const favourites = [];
  if (Array.isArray(rawFavs)) {
    for (const entry of rawFavs) {
      const address = normaliseAddress(entry?.ip ? `${entry.ip}:${entry.port || 2302}` : entry?.address || entry);
      if (address) favourites.push({ address, name: entry?.name || '' });
    }
  }

  const recentServers = [];
  if (Array.isArray(rawRecent)) {
    for (const entry of rawRecent) {
      const address = normaliseAddress(entry?.ip ? `${entry.ip}:${entry.port || 2302}` : entry?.address || entry);
      if (address) recentServers.push({
        address,
        name: entry?.name || '',
        lastJoined: entry?.lastJoined || entry?.date || entry?.lastPlayed || null,
      });
    }
  }

  log.info(`[DZSA] Found data: ${favourites.length} favourites, ${recentServers.length} recent servers`);
  return { found: true, favCount: favourites.length, recentCount: recentServers.length, favourites, recentServers };
}

async function parseRptFileForServer(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const content = await fs.promises.readFile(filePath, 'utf8');
    const match = content.match(/-connect=([\d.]+)\s+-port=(\d+)/);
    if (!match) return null;
    return { address: `${match[1]}:${match[2]}`, date: stat.mtimeMs };
  } catch {
    return null;
  }
}

async function getAllRptHistory() {
  if (!process.env.LOCALAPPDATA) return [];
  const rptDir = path.join(process.env.LOCALAPPDATA, 'DayZ');
  let files;
  try {
    files = fs.readdirSync(rptDir).filter(f => f.endsWith('.RPT'));
  } catch {
    return [];
  }

  const BATCH = 10;
  const results = [];
  for (let i = 0; i < files.length; i += BATCH) {
    const batch = files.slice(i, i + BATCH);
    const parsed = await Promise.all(
      batch.map(f => parseRptFileForServer(path.join(rptDir, f)))
    );
    for (const r of parsed) if (r) results.push(r);
  }

  const map = new Map();
  for (const { address, date } of results) {
    if (!map.has(address) || date > map.get(address)) map.set(address, date);
  }
  return Array.from(map.entries())
    .map(([address, date]) => ({ address, date }))
    .sort((a, b) => b.date - a.date);
}

ipcMain.handle('get-dzsa-import-data', async () => {
  if (store.get('dzsaImportDone')) {
    return { dzsa: { found: false }, rptHistory: [] };
  }
  const [dzsaData, rptHistory] = await Promise.all([
    Promise.resolve(findDzsaData()),
    getAllRptHistory(),
  ]);
  log.info(`[DZSA] Import scan: dzsa.found=${dzsaData.found} rptHistory=${rptHistory.length}`);
  return { dzsa: dzsaData, rptHistory };
});

ipcMain.handle('mark-import-done', async () => {
  store.set('dzsaImportDone', true);
  log.info('[DZSA] Import marked as done');
  return true;
});

// ─── RPT Log Watcher ─────────────────────────────────────────────

async function readAndReportRpt(ip, port, preSessionMtime, win) {
  try {
    const rptFile = findLatestRpt();
    if (!rptFile) {
      log.warn('[RPT] No RPT file found after session');
      return;
    }
    if (rptFile.mtime <= preSessionMtime) {
      log.warn('[RPT] Latest RPT predates this session — skipping');
      return;
    }
    const content = fs.readFileSync(rptFile.full, 'utf8');
    const parsed = parseRptLog(content);
    log.info(`[RPT] Parsed — crashed:${parsed.crashed} missingMods:${parsed.missingMods.length} errors:${parsed.errors.length}`);

    if (win && !win.isDestroyed()) {
      win.webContents.send('rpt-result', {
        missingMods: parsed.missingMods,
        errors: parsed.errors,
        crashed: parsed.crashed,
        serverAddress: `${ip}:${port}`,
      });
    }

    const consent = store.get('logReportConsent', false);
    if (consent) {
      const reportId = `rpt-${Date.now().toString(36)}`;
      const errorSummary = JSON.stringify({
        missingMods: parsed.missingMods,
        errors: parsed.errors,
        crashed: parsed.crashed,
      });
      fetch('https://gamehublauncher.com/api/log-report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reportId,
          platform: process.platform,
          appVersion: app.getVersion(),
          trigger: 'rpt_auto',
          serverAddress: `${ip}:${port}`,
          errorSummary: errorSummary.slice(0, 500),
          logContent: content.slice(0, 150_000),
        }),
      })
        .then(() => log.info(`[RPT] Log report uploaded: ${reportId}`))
        .catch(err => log.warn('[RPT] Failed to upload log report:', err.message));
    }
  } catch (err) {
    log.warn('[RPT] readAndReportRpt error:', err.message);
  }
}

function startRptWatcher(ip, port, win) {
  if (process.platform !== 'win32') return;

  const preSessionEntry = findLatestRpt();
  const preSessionMtime = preSessionEntry ? preSessionEntry.mtime : 0;

  let gameRunning = false;
  let iterations = 0;
  const APPEAR_TIMEOUT  = 10 * 60 * 1000 / 5_000;  // 10 min × 5s polls
  const SESSION_TIMEOUT = 3  * 60 * 60 * 1000 / 5_000; // 3 hr × 5s polls

  const poll = setInterval(() => {
    iterations++;

    if (!win || win.isDestroyed()) {
      clearInterval(poll);
      return;
    }

    if (!gameRunning && iterations > APPEAR_TIMEOUT) {
      log.warn('[RPT] DayZ_x64.exe never appeared — stopping RPT watcher');
      clearInterval(poll);
      return;
    }
    if (gameRunning && iterations > SESSION_TIMEOUT) {
      log.warn('[RPT] Session timeout (3h) — reading RPT anyway');
      clearInterval(poll);
      readAndReportRpt(ip, port, preSessionMtime, win);
      return;
    }

    exec('tasklist /FI "IMAGENAME eq DayZ_x64.exe" /NH', (err, stdout) => {
      if (err) return;
      const running = stdout.toLowerCase().includes('dayz_x64.exe');
      if (!gameRunning && running) {
        gameRunning = true;
        log.info('[RPT] DayZ_x64.exe detected — watching for exit');
        iterations = 0; // reset counter for session timeout
      } else if (gameRunning && !running) {
        clearInterval(poll);
        log.info('[RPT] DayZ_x64.exe exited — parsing RPT');
        readAndReportRpt(ip, port, preSessionMtime, win);
      }
    });
  }, 5_000);

  if (win) win.once('closed', () => clearInterval(poll));
}

// ─── Crash Log Watcher ───────────────────────────────────────────

function startCrashWatcher(mainWindow) {
  if (process.platform !== 'win32') return;

  const crashDir = path.join(process.env.LOCALAPPDATA || '', 'DayZ');

  let baseline = new Set();
  try {
    baseline = new Set(fs.readdirSync(crashDir));
  } catch (_) {
    // Directory doesn't exist yet on a clean install — baseline stays empty
  }

  let iterations = 0;
  const MAX_ITERATIONS = 24; // 2 minutes at 5s intervals

  const watcher = setInterval(() => {
    iterations++;

    if (!mainWindow || mainWindow.isDestroyed() || iterations >= MAX_ITERATIONS) {
      clearInterval(watcher);
      return;
    }

    try {
      const files = fs.readdirSync(crashDir);
      const newCrashFiles = files.filter(f =>
        !baseline.has(f) && f.startsWith('crash_') && f.endsWith('.log')
      );

      if (newCrashFiles.length > 0) {
        clearInterval(watcher);
        const filename = newCrashFiles[0];
        const filepath  = path.join(crashDir, filename);

        let excerpt = '';
        try {
          excerpt = fs.readFileSync(filepath, 'utf8').slice(0, 300);
        } catch (_) {}

        log.info(`[DayZ] Crash log detected: ${filename}`);
        mainWindow.webContents.send('dayz-crashed', { filename, excerpt });
      }
    } catch (_) {}
  }, 5_000);

  mainWindow.once('closed', () => clearInterval(watcher));
}

// ─── IPC: Launch Game ────────────────────────────────────────────

ipcMain.handle('join-server', async (_event, { ip, port, mods, queryPort }) => {
  const settings = {
    steamPath: store.get('steamPath'),
    dayzPath: store.get('dayzPath'),
    additionalParameters: store.get('additionalParameters'),
  };

  log.info(`[Join] Server: ${ip}:${port}, Mods: ${mods ? mods.length : 0}`);
  const result = await launchDayZWithMods(settings, ip, port, mods || []);

  // Fire-and-forget: record confirmed mod list back to the server so future joins are instant.
  // Use launchedMods (includes injected frameworks like CF/Dabs) rather than the raw server
  // list so the database cache grows to reflect what was actually loaded.
  if (result?.success !== false && mods && mods.length > 0) {
    const address = `${ip}:${port}`;
    const confirmedIds = result.launchedMods || mods;
    fetch(`https://gamehublauncher.com/api/servers/${encodeURIComponent(address)}/confirm-mods`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workshopIds: confirmedIds, source: 'confirmed_join', queryPort: queryPort ?? null }),
    })
      .then(() => log.info(`[ConfirmMods] Posted ${confirmedIds.length} confirmed workshop IDs for ${address}`))
      .catch(err => log.warn('[ConfirmMods] Failed to post confirmed mods:', err.message));
  }

  // Fire-and-forget: watch for crash logs appearing within 2 min of launch
  if (result?.success !== false) {
    startCrashWatcher(mainWindow);
  }

  // Fire-and-forget: watch for DayZ to exit, then parse the RPT log
  if (result?.success !== false) {
    startRptWatcher(ip, port, mainWindow);
  }

  // Fire-and-forget: watch for DayZ_x64.exe to appear, then notify renderer and minimize after 60s
  if (result?.success !== false && process.platform === 'win32') {
    const POLL_INTERVAL_MS = 5_000;
    const POLL_TIMEOUT_MS  = 15 * 60 * 1000; // 15 minutes safety net
    const pollStart = Date.now();

    const poll = setInterval(() => {
      if (Date.now() - pollStart > POLL_TIMEOUT_MS) {
        clearInterval(poll);
        log.warn('[DayZ] Process watch timed out after 15 minutes.');
        return;
      }

      exec('tasklist /FI "IMAGENAME eq DayZ_x64.exe" /NH', (err, stdout) => {
        if (err) return;
        if (stdout.toLowerCase().includes('dayz_x64.exe')) {
          clearInterval(poll);
          log.info('[DayZ] Process detected — notifying renderer');
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('dayz-detected');
          }
          // Keep user on GameHub screen for 120s (ad + tip rotation), then minimize
          setTimeout(() => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.minimize();
            }
          }, 120_000);
        }
      });
    }, POLL_INTERVAL_MS);
  }

  return result;
});

// ─── IPC: Mod Download (Phase 2) ─────────────────────────────────

ipcMain.handle('subscribe-mods', async (_event, { workshopIds }) => {
  const ids = workshopIds || [];
  if (ids.length === 0) return { success: false, error: 'No mod IDs provided' };

  if (!steamClient) {
    return { success: false, error: 'Steam must be running to download mods automatically' };
  }

  // Log available workshop methods once so we can see what this build exposes
  const workshopKeys = Object.getOwnPropertyNames(Object.getPrototypeOf(steamClient.workshop))
    .concat(Object.keys(steamClient.workshop));
  log.info('[Subscribe] steamClient.workshop methods:', workshopKeys.join(', '));

  // Try known method names in order — steamworks.js varies by version
  // 'subscribe' is the correct name in current builds; 'subscribeItem' was used in older builds
  // Attach .catch() to any returned Promise to prevent UnhandledPromiseRejectionWarning
  const trySubscribe = (bigId) => {
    if (typeof steamClient.workshop.subscribe === 'function') {
      const ret = steamClient.workshop.subscribe(bigId);
      if (ret && typeof ret.then === 'function') {
        ret.catch(e => log.warn('[Subscribe] subscribe() rejected for', String(bigId), e?.message));
      }
      return 'subscribe';
    }
    if (typeof steamClient.workshop.subscribeItem === 'function') {
      const ret = steamClient.workshop.subscribeItem(bigId);
      if (ret && typeof ret.then === 'function') {
        ret.catch(e => log.warn('[Subscribe] subscribeItem() rejected for', String(bigId), e?.message));
      }
      return 'subscribeItem';
    }
    if (typeof steamClient.workshop.ugcSubscribeItem === 'function') {
      const ret = steamClient.workshop.ugcSubscribeItem(bigId);
      if (ret && typeof ret.then === 'function') {
        ret.catch(e => log.warn('[Subscribe] ugcSubscribeItem() rejected for', String(bigId), e?.message));
      }
      return 'ugcSubscribeItem';
    }
    return null;
  };

  const steamFallbackIds = [];
  const failed = [];
  for (const id of ids) {
    try {
      const method = trySubscribe(BigInt(id));
      if (!method) {
        log.warn('[Subscribe] No subscribe method found for mod', id, '— will use Steam protocol');
        steamFallbackIds.push(id);
      } else {
        log.info(`[Subscribe] Queued mod ${id} via ${method}`);
      }
    } catch (e) {
      log.warn('[Subscribe] Failed to queue mod', id, e.message);
      failed.push(id);
    }
  }

  // For mods we couldn't subscribe via Steamworks, open steam:// protocol URLs
  // These open inside the Steam app (not a browser) and allow one-click subscribe
  if (steamFallbackIds.length > 0) {
    for (const id of steamFallbackIds) {
      shell.openExternal(`steam://url/CommunityFilePage/${id}`);
    }
    log.info(`[Subscribe] Opened ${steamFallbackIds.length} mod(s) in Steam app via protocol URL`);
  }

  // Priority nudge: tell Steam to start downloading subscribed mods immediately
  if (typeof steamClient.workshop?.download === 'function') {
    const subscribedIds = ids.filter(id => !failed.includes(id) && !steamFallbackIds.includes(id));
    for (const id of subscribedIds) {
      try {
        const ret = steamClient.workshop.download(BigInt(id), true);
        if (ret && typeof ret.then === 'function') ret.catch(() => {});
      } catch (_) {}
    }
    log.info('[Subscribe] Priority nudge sent for', subscribedIds.length, 'mod(s)');
  }

  const queued = ids.length - failed.length - steamFallbackIds.length;
  const steamOpened = steamFallbackIds.length;
  const total = queued + steamOpened;
  log.info(`[Subscribe] Queued ${queued}/${ids.length} via Steamworks, opened ${steamOpened} via Steam app`);
  return {
    success: total > 0,
    subscribed: queued,
    steamOpened,
    failed,
    usedSteamApp: steamOpened > 0,
  };
});

ipcMain.handle('unsubscribe-mods', async (_event, { workshopIds }) => {
  const ids = workshopIds || [];
  if (ids.length === 0) return { success: true, results: [], successful: 0, total: 0 };
  if (!steamClient) {
    return { success: false, error: 'Steam not running', results: [], successful: 0, total: ids.length };
  }
  // Note: deleteFiles param is silently ignored for now — a future feature would call
  // steamClient.workshop.deleteItem() or fs.rm() to reclaim disk space immediately.
  const results = [];
  let successful = 0;
  for (const id of ids) {
    try {
      const bigId = BigInt(id);
      if (typeof steamClient.workshop.unsubscribe === 'function') {
        const ret = steamClient.workshop.unsubscribe(bigId);
        if (ret && typeof ret.then === 'function') ret.catch(() => {});
      } else if (typeof steamClient.workshop.unsubscribeItem === 'function') {
        const ret = steamClient.workshop.unsubscribeItem(bigId);
        if (ret && typeof ret.then === 'function') ret.catch(() => {});
      }
      results.push({ id, success: true });
      successful++;
      log.info(`[Unsubscribe] Unsubscribed mod ${id}`);
    } catch (e) {
      results.push({ id, success: false, error: e.message });
      log.warn(`[Unsubscribe] Failed to unsubscribe mod ${id}:`, e.message);
    }
  }
  return { success: successful > 0, results, successful, total: ids.length };
});

ipcMain.handle('get-mod-download-progress', async (_event, { workshopIds }) => {
  const ids = workshopIds || [];
  if (ids.length === 0) return { success: true, progress: {} };

  // Fetch library paths once per invocation using a 30s module-level TTL cache.
  // Previously this called getSteamLibraries() inside the per-mod loop (N disk reads per tick).
  const libraries = getCachedSteamLibraries();

  const progress = {};
  for (const modId of ids) {
    let modState = 'subscribed';
    let modProgress = 0;
    let dlInfo = null;

    if (steamClient) try {
      const bigId = BigInt(modId);

      // 'state' is the correct method in current builds; 'getItemState' was used in older builds
      // Always convert to Number — newer builds return BigInt, older builds return Number
      const getState = steamClient.workshop.state ?? steamClient.workshop.getItemState;
      const state = Number(getState.call(steamClient.workshop, bigId));

      // 'downloadInfo' is the correct method in current builds; falls back to 'getItemDownloadInfo'
      // Both THROW (not return null) for non-downloading mods — always wrap in try/catch
      const getDlInfo = steamClient.workshop.downloadInfo ?? steamClient.workshop.getItemDownloadInfo;
      try { dlInfo = getDlInfo.call(steamClient.workshop, bigId); } catch (_) {}

      // Check downloading (8) BEFORE installed (4):
      // a mod being updated simultaneously has both flags set
      if (state & 8) {
        modState = 'downloading';
        // Convert to Number — newer API returns BigInt for byte counts
        const total = Number(dlInfo?.total ?? 0);
        const current = Number(dlInfo?.current ?? 0);
        // Guard div-by-zero: Steam returns total=0 while resolving file size
        modProgress = (total > 0) ? Math.round((current / total) * 100) : 0;
      } else if (state & 4) {
        modState = 'installed';
        modProgress = 100;
      } else if (state & 32) {
        modState = 'pending';
      } else {
        modState = 'subscribed';
      }
    } catch (err) {
      log.warn('[Progress] Error getting state for mod', modId, err.message);
      modState = 'error';
    }

    // ── Two-pass filesystem fallback ──────────────────────────────────────────
    //
    // All filesystem fallback paths are O(1): existsSync + top-level readdirSync only.
    // getFolderSize (recursive stat of all staging files) has been removed — it blocked
    // the main thread for seconds when 16+ large mods hit the 0/0 dlInfo window
    // simultaneously at batch-completion.
    //
    // Pass 1 — downloading with valid dlInfo:
    //   Check content dir existence only. Catches "download done, Steamworks callback
    //   not yet fired" (runCallbacks gap). O(1).
    //
    // Pass 2 — subscribed / error / downloading with 0/0 dlInfo:
    //   Calls getModProgressFromFilesystem() which does existsSync + top-level
    //   readdirSync on the content dir, then the staging dir. O(1). Only runs when
    //   Steamworks data is genuinely absent or broken.

    const dlInfoTotal = Number(dlInfo?.total ?? 0);
    const dlInfoCurrent = Number(dlInfo?.current ?? 0);

    if (modState === 'downloading' && (dlInfoTotal > 0 || dlInfoCurrent > 0)) {
      // Pass 1: cheap content-dir check — O(1)
      for (const lib of libraries) {
        const contentDir = path.join(lib, 'steamapps', 'workshop', 'content', '221100', modId);
        try {
          if (fs.existsSync(contentDir) && fs.readdirSync(contentDir).length > 0) {
            log.info(`[Progress] Mod ${modId}: content dir exists → installed (Steamworks reported downloading)`);
            modState = 'installed';
            modProgress = 100;
            dlInfo = { current: 0, total: 0 };
            break;
          }
        } catch (_) {}
      }
    } else if (
      modState === 'subscribed' ||
      modState === 'error' ||
      (modState === 'downloading' && dlInfoTotal === 0 && dlInfoCurrent === 0)
    ) {
      // Pass 2: filesystem existence check (O(1)) — only runs when Steamworks data is absent/broken
      if (libraries.length > 0) {
        const fsResult = getModProgressFromFilesystem(modId, libraries);
        if (fsResult) {
          if (fsResult.state === 'installed') {
            // Filesystem confirms mod is fully on disk — override regardless of Steamworks state
            const prevModState = modState;
            modState = 'installed';
            modProgress = 100;
            if (prevModState !== 'installed') {
              log.info(`[Progress] Mod ${modId}: filesystem override → installed (Steamworks reported ${prevModState})`);
            }
            dlInfo = { current: fsResult.bytesDownloaded, total: fsResult.bytesTotal };
          } else if (modState !== 'downloading' || (dlInfoTotal === 0 && dlInfoCurrent === 0)) {
            // Only replace a non-downloading Steamworks state, or a 0/0 paused state, with filesystem data
            const prevModState = modState;
            modState = fsResult.state;
            modProgress = fsResult.progress;
            if (modState !== prevModState) {
              log.info(`[Progress] Mod ${modId}: filesystem override → ${modState} (${modProgress}%)`);
            }
            dlInfo = { current: fsResult.bytesDownloaded, total: fsResult.bytesTotal };
          }
        } else if (modState === 'downloading' && dlInfoTotal === 0 && dlInfoCurrent === 0) {
          // dlInfo=0/0 AND nothing on disk — Steam paused this download (e.g. disk space full)
          log.info(`[Progress] Mod ${modId}: detected as paused (dlInfo=0/0, no staging/content on disk)`);
          modState = 'pending';
          modProgress = 0;
        }
      }
    }
    // installed / pending: no filesystem check needed

    // Log only on state transitions to prevent spam
    const prevState = modPreviousStates.get(modId);
    if (prevState !== modState) {
      log.info(`[Progress] Mod ${modId}: ${prevState ?? 'new'} → ${modState}`);
      modPreviousStates.set(modId, modState);
    }

    progress[modId] = {
      state: modState,
      progress: modProgress,
      bytesDownloaded: Number(dlInfo?.current ?? 0),
      bytesTotal: Number(dlInfo?.total ?? 0),
      name: 'Mod ' + modId,
    };
  }

  return { success: true, progress };
});

// ─── IPC: Workshop Availability Pre-flight ───────────────────────

ipcMain.handle('check-workshop-availability', async (_event, { modIds }) => {
  const ids = (modIds || []).map(String).filter(id => /^\d+$/.test(id));
  if (ids.length === 0) return { success: true, availability: {} };
  try {
    const availability = await checkWorkshopAvailability(ids);
    const summary = Object.entries(availability)
      .map(([id, v]) => `${id}=${v.available ? 'OK' : `UNAVAIL(result=${v.result},banned=${v.banned})`}`)
      .join(', ');
    log.info('[Workshop] Availability:', summary);
    return { success: true, availability };
  } catch (err) {
    log.warn('[Workshop] Availability check error:', err.message);
    return { success: false, availability: {} };
  }
});

// ─── IPC: Open Workshop Pages ────────────────────────────────────

ipcMain.handle('open-workshop-pages', async (_event, { workshopIds }) => {
  const ids = workshopIds || [];
  for (const id of ids.slice(0, 50)) {
    shell.openExternal(`https://steamcommunity.com/sharedfiles/filedetails/?id=${id}`);
  }
  log.info(`[Workshop] Opened ${Math.min(ids.length, 50)} workshop pages`);
  return { success: true, opened: Math.min(ids.length, 50) };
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

ipcMain.handle('get-auth-token', () => store.get('authToken', null));
ipcMain.handle('set-auth-token', (_event, token) => { store.set('authToken', token); });
ipcMain.handle('logout', () => { store.delete('authToken'); });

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

ipcMain.handle('read-latest-rpt', async () => {
  try {
    const rptFile = findLatestRpt();
    if (!rptFile) {
      const dayZDir = path.join(process.env.LOCALAPPDATA || '', 'DayZ');
      const dirExists = fs.existsSync(dayZDir);
      const hint = dirExists
        ? `DayZ folder found at ${dayZDir} but no .RPT files exist yet. Launch DayZ at least once to generate logs.`
        : `DayZ log folder not found at ${dayZDir}. Make sure DayZ is installed and has been launched at least once.`;
      return { content: null, error: hint };
    }
    const content = fs.readFileSync(rptFile.full, 'utf8');
    return { content: content.slice(0, 10_000_000), path: rptFile.full };
  } catch (err) {
    log.warn('[RPT] read-latest-rpt error:', err.message);
    return { content: null, error: err.message };
  }
});

// ─── IPC: Log Consent ────────────────────────────────────────────
ipcMain.handle('install-update', () => {
  // isSilent=false so Windows shows the UAC prompt; isForceRunAfter=true so it relaunches.
  autoUpdater.quitAndInstall(false, true);
});

ipcMain.handle('get-disk-space', async () => {
  try {
    const checkPath = store.get('dayzPath') || os.homedir();
    const stats = await fs.promises.statfs(checkPath);
    return {
      availableBytes: stats.bavail * stats.bsize,
      totalBytes: stats.blocks * stats.bsize,
    };
  } catch {
    return null;
  }
});

ipcMain.handle('get-log-consent', () => store.get('logReportConsent', false));
ipcMain.handle('set-log-consent', (_event, value) => {
  store.set('logReportConsent', Boolean(value));
  return true;
});

// ─── Log submission (shared by IPC handler + auto crash reporters) ───────────
// Reads log files, generates a report ID, and POSTs to the server.
// Always resolves — never throws. Returns { success, reportId }.
async function submitLogsToServer({ trigger = 'manual', errorSummary = null, serverAddress = null } = {}) {
  const logDir = app.getPath('logs');
  const MAX_BYTES = 50_000;
  let logContent = '';
  try {
    const files = fs.readdirSync(logDir)
      .filter(f => f.endsWith('.log'))
      .sort((a, b) => {
        if (a === 'main.log') return 1;
        if (b === 'main.log') return -1;
        return a.localeCompare(b);
      });
    for (const file of files) {
      const raw = fs.readFileSync(path.join(logDir, file), 'utf8');
      const tail = raw.length > MAX_BYTES ? raw.slice(-MAX_BYTES) : raw;
      logContent += `\n\n=== ${file} ===\n${tail}`;
    }
  } catch (e) {
    logContent = `[Could not read logs: ${e.message}]`;
  }

  const reportId = Math.random().toString(16).slice(2, 6).toUpperCase()
    + '-' + Math.random().toString(16).slice(2, 6).toUpperCase();

  let sessionId = null;
  try { sessionId = store.get('sessionId') || null; } catch (_) {}
  let appVersion = 'unknown';
  try { appVersion = require('./package.json').version; } catch (_) {}

  try {
    const res = await fetch('https://gamehublauncher.com/api/log-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reportId,
        platform: process.platform,
        appVersion,
        trigger,
        sessionId,
        serverAddress: serverAddress || null,
        errorSummary: errorSummary ? String(errorSummary).slice(0, 500) : null,
        logContent: logContent.trim(),
      }),
      signal: AbortSignal.timeout(15000),
    });
    const json = await res.json();
    log.info('[Logs] Report sent successfully:', json.reportId);
    return { success: true, reportId: json.reportId || reportId };
  } catch (err) {
    log.warn('[Logs] Failed to send report:', err.message);
    return { success: false, error: err.message, reportId };
  }
}

// ─── Auto crash reporting ─────────────────────────────────────────────────────
// One report per 60 seconds max — prevents log spam if an error loops before exit.
let _lastAutoCrashReport = 0;
const AUTO_CRASH_COOLDOWN_MS = 60_000;

function maybeAutoReport(errorSummary) {
  const now = Date.now();
  if (now - _lastAutoCrashReport < AUTO_CRASH_COOLDOWN_MS) return;
  _lastAutoCrashReport = now;
  submitLogsToServer({ trigger: 'crash', errorSummary }).catch(() => {});
}

process.on('uncaughtException', (err) => {
  log.error('[Crash] uncaughtException:', err?.message, err?.stack);
  maybeAutoReport(`uncaughtException: ${err?.message ?? String(err)}`);
});

process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  log.error('[Crash] unhandledRejection:', msg);
  maybeAutoReport(`unhandledRejection: ${msg.slice(0, 300)}`);
});

app.on('render-process-gone', (_event, _webContents, details) => {
  log.error('[Crash] Renderer process gone:', details.reason, 'exitCode:', details.exitCode);
  if (details.reason === 'clean-exit') return;
  maybeAutoReport(`Renderer crash: ${details.reason} (exit ${details.exitCode})`);
});

// ─── IPC: Send Logs ──────────────────────────────────────────────
ipcMain.handle('send-logs', async (_event, opts = {}) => {
  return submitLogsToServer(opts);
});

log.info('[App] GameHub Launcher Phase 1 initialized');
