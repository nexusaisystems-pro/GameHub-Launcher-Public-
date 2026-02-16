const { contextBridge, ipcRenderer } = require('electron');

// Expose protected methods that allow the renderer process to use
// the ipcRenderer without exposing the entire object
contextBridge.exposeInMainWorld('electronAPI', {
  isDesktop: true,
  
  // Get installed mods
  getInstalledMods: () => ipcRenderer.invoke('get-installed-mods'),
  
  // Get subscribed mods with Steam Workshop details
  getSubscribedMods: () => ipcRenderer.invoke('get-subscribed-mods'),
  
  // Get installed mods with enriched metadata (size, last used, usage stats)
  getModsWithMetadata: () => ipcRenderer.invoke('get-mods-with-metadata'),
  
  // Get unused mods (not required by any favorited or recent servers)
  getUnusedMods: () => ipcRenderer.invoke('get-unused-mods'),
  
  // Refresh single mod with latest Steam Workshop data
  refreshSingleMod: (data) => ipcRenderer.invoke('refresh-single-mod', data),
  
  // Verify launch readiness (staging without launching)
  verifyLaunchReady: (data) => ipcRenderer.invoke('verify-launch-ready', data),
  
  // Launch server with mods
  launchServer: (data) => ipcRenderer.invoke('launch-server', data),
  
  // Launch game (joins server with mods)
  launchGame: (data) => ipcRenderer.invoke('launch-game', data),
  
  // Close desktop app
  closeApp: () => ipcRenderer.invoke('close-app'),
  
  // Subscribe to Steam Workshop mods
  subscribeToMods: (data) => ipcRenderer.invoke('subscribe-to-mods', data),
  
  // Get download progress for mods
  getModsDownloadProgress: (data) => ipcRenderer.invoke('get-mods-download-progress', data),
  
  // Unsubscribe from mod
  unsubscribeFromMod: (data) => ipcRenderer.invoke('unsubscribe-from-mod', data),
  
  // Bulk unsubscribe from multiple mods
  unsubscribeFromModsBulk: (data) => ipcRenderer.invoke('unsubscribe-from-mods-bulk', data),
  
  // Open mod in Steam Workshop
  openModInWorkshop: (data) => ipcRenderer.invoke('open-mod-in-workshop', data),
  
  // Open multiple mods in Steam Workshop
  openModsInSteam: (workshopIds) => ipcRenderer.invoke('open-mods-in-steam', workshopIds),
  
  // Delete mod files
  deleteModFiles: (data) => ipcRenderer.invoke('delete-mod-files', data),
  
  // Settings
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
  
  // Session management (for backend sync)
  getSessionId: () => ipcRenderer.invoke('get-session-id'),
  saveSessionId: (sessionId) => ipcRenderer.invoke('save-session-id', sessionId),
  
  // Favorites & Watchlist (for desktop local storage)
  getFavorites: () => ipcRenderer.invoke('get-favorites'),
  saveFavorites: (data) => ipcRenderer.invoke('save-favorites', data),
  
  // Auth
  getAuthToken: () => ipcRenderer.invoke('get-auth-token'),
  getAuthUser: () => ipcRenderer.invoke('get-auth-user'),
  openLogin: () => ipcRenderer.invoke('open-login'),
  logout: () => ipcRenderer.invoke('logout'),
  
  // Steam Auth
  getSteamId: () => ipcRenderer.invoke('get-steam-id'),
  validateSession: () => ipcRenderer.invoke('validate-session'),
  linkSteamAccount: () => ipcRenderer.invoke('link-steam-account'),
  
  // Ping servers
  pingServer: (data) => ipcRenderer.invoke('ping-server', data),
  pingServers: (data) => ipcRenderer.invoke('ping-servers', data),
  
  // Listen for desktop ready event
  onDesktopReady: (callback) => {
    ipcRenderer.on('desktop-ready', (event, data) => callback(data));
  },
  
  // Listen for Steam async initialization completion
  onSteamInitialized: (callback) => {
    ipcRenderer.on('steam-initialized', (event, data) => callback(data));
  },
  
  // Listen for auth success event
  onAuthSuccess: (callback) => {
    ipcRenderer.on('auth-success', (event, data) => callback(data));
  },
  
  // Listen for deep link join event (from web browser)
  onDeepLinkJoin: (callback) => {
    ipcRenderer.on('deep-link-join', (event, data) => callback(data));
  },

  // Listen for automatic mod sync completion
  onAutoSyncComplete: (callback) => {
    ipcRenderer.on('auto-sync-complete', (event, data) => callback(data));
  }
});
