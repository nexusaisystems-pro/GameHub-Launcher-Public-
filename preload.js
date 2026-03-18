const { contextBridge, ipcRenderer } = require('electron');

const noop = () => {};
const noopAsync = async () => ({});
const noopFalse = async () => ({ success: false, error: 'Not implemented in Phase 1 launcher' });

let cachedDesktopReady = null;
const _crashedWrappers = new WeakMap();
ipcRenderer.on('desktop-ready', (_event, data) => {
  cachedDesktopReady = data;
});

contextBridge.exposeInMainWorld('electronAPI', {
  isDesktop: true,

  // ─── Phase 1: Implemented ─────────────────────────────────────
  loadSettings: () => ipcRenderer.invoke('load-settings'),
  getSettings: () => ipcRenderer.invoke('load-settings'),
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
  browseFolder: (opts) => ipcRenderer.invoke('browse-folder', opts),

  checkMods: (data) => ipcRenderer.invoke('check-mods', data),
  getInstalledMods: () => ipcRenderer.invoke('get-installed-mods'),
  queryServerMods: (data) => ipcRenderer.invoke('query-server-mods', data),

  joinServer: (data) => ipcRenderer.invoke('join-server', {
    ...data,
    mods: (data.mods || []).map(m =>
      typeof m === 'string' ? m : String(m.workshopId || m.steamWorkshopId || m.id || '')
    ).filter(id => id && id !== 'undefined' && id !== '[object Object]'),
  }),

  openWorkshopPages: (data) => ipcRenderer.invoke('open-workshop-pages', data),

  closeApp: () => ipcRenderer.invoke('close-app'),
  getAppInfo: () => ipcRenderer.invoke('get-app-info'),
  openLogFolder: () => ipcRenderer.invoke('open-log-folder'),

  onDayZDetected: (cb) => ipcRenderer.on('dayz-detected', cb),
  offDayZDetected: (cb) => ipcRenderer.removeListener('dayz-detected', cb),

  onDayZCrashed: (cb) => {
    const wrapper = (_event, data) => cb(data);
    _crashedWrappers.set(cb, wrapper);
    ipcRenderer.on('dayz-crashed', wrapper);
  },
  offDayZCrashed: (cb) => {
    const wrapper = _crashedWrappers.get(cb);
    if (wrapper) {
      ipcRenderer.removeListener('dayz-crashed', wrapper);
      _crashedWrappers.delete(cb);
    }
  },

  // ─── Phase 1: Simplified launch (uses Steam + workshop pages) ──
  launchGame: (data) => ipcRenderer.invoke('join-server', {
    ip: data.serverAddress?.split(':')[0],
    port: data.serverAddress?.split(':')[1],
    mods: (data.requiredMods || []).map(m =>
      typeof m === 'string' ? m : String(m.workshopId || m.steamWorkshopId || m.id || '')
    ).filter(id => id && id !== 'undefined' && id !== '[object Object]'),
  }),
  verifyLaunchReady: async (data) => {
    const result = await ipcRenderer.invoke('check-mods', {
      requiredModIds: (data.requiredMods || []).map(m => m.workshopId || m.steamWorkshopId).filter(Boolean),
    });
    return {
      canLaunch: result.missingIds.length === 0,
      enrichedMods: data.requiredMods || [],
      missingMods: (data.requiredMods || []).filter(m => 
        result.missingIds.includes(m.workshopId || String(m.steamWorkshopId))
      ),
    };
  },
  launchServer: async (data) => {
    const result = await ipcRenderer.invoke('check-mods', {
      requiredModIds: (data.requiredMods || []).map(m => m.workshopId || m.steamWorkshopId).filter(Boolean),
    });
    if (result.missingIds.length > 0) {
      return {
        canLaunch: false,
        enrichedMods: data.requiredMods || [],
        missingMods: (data.requiredMods || []).filter(m =>
          result.missingIds.includes(m.workshopId || String(m.steamWorkshopId))
        ),
      };
    }
    const [ip, port] = (data.serverAddress || '').split(':');
    const launchResult = await ipcRenderer.invoke('join-server', {
      ip, port,
      mods: (data.requiredMods || []).map(m =>
        typeof m === 'string' ? m : String(m.workshopId || m.steamWorkshopId || m.id || '')
      ).filter(id => id && id !== 'undefined' && id !== '[object Object]'),
    });
    return { canLaunch: true, enrichedMods: data.requiredMods || [], launchResult };
  },

  // ─── Local Favorites ───────────────────────────────────────────
  getFavorites: () => ipcRenderer.invoke('get-favorites'),
  saveFavorites: (data) => ipcRenderer.invoke('save-favorites', data),
  getSessionId: () => ipcRenderer.invoke('get-session-id'),

  // ─── Auth ───────────────────────────────────────────────────────
  getAuthToken: () => ipcRenderer.invoke('get-auth-token'),
  setAuthToken: (token) => ipcRenderer.invoke('set-auth-token', token),
  logout: () => ipcRenderer.invoke('logout'),
  // Returns a cleanup fn — call in useEffect return to prevent listener leaks on hot reload
  onAuthTokenReceived: (cb) => {
    const handler = (_event, token) => cb(token);
    ipcRenderer.on('auth-token-received', handler);
    return () => ipcRenderer.removeListener('auth-token-received', handler);
  },
  // Pull model: renderer calls this after mounting to drain any token that arrived
  // before React's useEffect registered the onAuthTokenReceived listener.
  getPendingAuthToken: () => ipcRenderer.invoke('get-pending-auth-token'),
  // ─── Stubs: not needed for this flow ────────────────────────────
  getAuthUser: async () => null,
  openLogin: async () => {},
  getSteamId: async () => ({ success: false, error: 'Not implemented' }),
  validateSession: async () => ({ success: false, error: 'Not implemented' }),
  linkSteamAccount: async () => ({ success: false, error: 'Not implemented' }),

  // ─── Phase 2: Implemented ──────────────────────────────────────
  // data?. guards against null/undefined data before property access.
  // modIds tried first in both — that's what mod-downloader.ts sends.
  // Filters to pure-numeric strings before reaching main.js BigInt().
  subscribeToMods: (data) => ipcRenderer.invoke('subscribe-mods', {
    workshopIds: ((data?.modIds || data?.workshopIds) || [])
      .map(id => String(id))
      .filter(id => /^\d+$/.test(id)),
  }),
  getModsDownloadProgress: (data) => ipcRenderer.invoke('get-mod-download-progress', {
    workshopIds: ((data?.modIds || data?.workshopIds) || [])
      .map(id => String(id))
      .filter(id => /^\d+$/.test(id)),
  }),
  checkModUpdates: (data) => ipcRenderer.invoke('check-mod-updates', {
    modIds: (data?.modIds || []).map(id => String(id)).filter(id => /^\d+$/.test(id)),
  }),
  markModsUpdated: (data) => ipcRenderer.invoke('mark-mods-updated', {
    modIds: (data?.modIds || []).map(id => String(id)).filter(id => /^\d+$/.test(id)),
  }),
  // Returns { buildid: string, lastUpdated: number } or null
  getDayZBuild: () => ipcRenderer.invoke('get-dayz-build'),
  checkWorkshopAvailability: (data) => ipcRenderer.invoke('check-workshop-availability', {
    modIds: (data?.modIds || []).map(id => String(id)).filter(id => /^\d+$/.test(id)),
  }),

  // ─── Log forwarding ─────────────────────────────────────────────
  logInfo: (tag, message) => ipcRenderer.invoke('log-info', tag, message).catch(() => {}),

  // ─── Log reporting ──────────────────────────────────────────────
  sendLogs: (data) => ipcRenderer.invoke('send-logs', data || {}),
  getLogConsent: () => ipcRenderer.invoke('get-log-consent'),
  setLogConsent: (value) => ipcRenderer.invoke('set-log-consent', value),

  // ─── Stubs: Mod Management (remaining Phase 2) ─────────────────
  getSubscribedMods: async () => [],
  getModsWithMetadata: async () => ({ success: false, mods: [], totalSize: 0, totalMods: 0 }),
  getUnusedMods: async () => ({ success: false, unusedMods: [], reclaimableSpace: 0, unusedCount: 0, activeServerCount: 0 }),
  refreshSingleMod: async () => ({ success: false, error: 'Not implemented in Phase 1' }),
  unsubscribeFromMod: (data) => ipcRenderer.invoke('unsubscribe-mods', { workshopIds: [data.workshopId] }),
  unsubscribeFromModsBulk: (data) => ipcRenderer.invoke('unsubscribe-mods', { workshopIds: data.workshopIds }),
  openModInWorkshop: async (data) => {
    if (data?.workshopId) {
      return require('electron').shell.openExternal(`steam://url/CommunityFilePage/${data.workshopId}`);
    }
  },
  steamConnect: (address) => {
    if (address) require('electron').shell.openExternal(`steam://connect/${address}`);
  },
  deleteModFiles: async () => ({ success: false, error: 'Not implemented in Phase 1' }),

  // ─── Stubs: Ping (Phase 2) ─────────────────────────────────────
  pingServer: async () => ({ success: false, ping: null, error: 'Not implemented in Phase 1' }),
  pingServers: async () => ({ success: false, results: {} }),

  // ─── Event Listeners ───────────────────────────────────────────
  onDesktopReady: (callback) => {
    if (cachedDesktopReady) {
      setTimeout(() => callback(cachedDesktopReady), 0);
    }
    ipcRenderer.on('desktop-ready', (_event, data) => {
      cachedDesktopReady = data;
      callback(data);
    });
  },
  onSteamInitialized: (callback) => {
    ipcRenderer.on('steam-initialized', (_event, data) => {
      callback(data);
    });
  },
  onAuthSuccess: (callback) => {
    ipcRenderer.on('auth-success', (_event, data) => {
      callback(data);
    });
  },
  onDeepLinkJoin: (callback) => {
    ipcRenderer.on('deep-link-join', (_event, data) => {
      callback(data);
    });
  },
  getPendingDeepLink: () => ipcRenderer.invoke('get-pending-deep-link'),
  onAutoSyncComplete: (callback) => {
    ipcRenderer.on('auto-sync-complete', (_event, data) => {
      callback(data);
    });
  },
  onRptResult: (cb) => ipcRenderer.on('rpt-result', (_e, data) => cb(data)),
  offRptResult: (cb) => ipcRenderer.removeListener('rpt-result', cb),
  readLatestRpt: () => ipcRenderer.invoke('read-latest-rpt'),

  getDzsaImportData: () => ipcRenderer.invoke('get-dzsa-import-data'),
  markImportDone: () => ipcRenderer.invoke('mark-import-done'),
  getDiskSpace: () => ipcRenderer.invoke('get-disk-space'),

  // ─── Auto-updater ──────────────────────────────────────────────
  // Payload: { version: string, platform: string, downloadOnly: boolean }
  // downloadOnly=true  → macOS, no notarisation — show download link
  // downloadOnly=false → Windows/Linux — show "restart to install" button
  onUpdateReady: (callback) => {
    ipcRenderer.on('update-ready', (_event, data) => {
      callback(data);
    });
  },
  installUpdate: () => ipcRenderer.invoke('install-update'),
});
