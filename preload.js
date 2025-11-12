const { contextBridge, ipcRenderer } = require('electron');

// Expose protected methods that allow the renderer process to use
// the ipcRenderer without exposing the entire object
contextBridge.exposeInMainWorld('electronAPI', {
  isDesktop: true,
  
  // Get installed mods
  getInstalledMods: () => ipcRenderer.invoke('get-installed-mods'),
  
  // Get mod inventory with usage tracking (for Mod Manager)
  getModInventory: () => ipcRenderer.invoke('get-mod-inventory'),
  
  // Get subscribed mods with Steam Workshop details
  getSubscribedMods: () => ipcRenderer.invoke('get-subscribed-mods'),
  
  // Refresh single mod with latest Steam Workshop data
  refreshSingleMod: (data) => ipcRenderer.invoke('refresh-single-mod', data),
  
  // Launch server with mods
  launchServer: (data) => ipcRenderer.invoke('launch-server', data),
  
  // Subscribe to Steam Workshop mods
  subscribeToMods: (data) => ipcRenderer.invoke('subscribe-to-mods', data),
  
  // Get download progress for mods
  getModsDownloadProgress: (data) => ipcRenderer.invoke('get-mods-download-progress', data),
  
  // Unsubscribe from mod
  unsubscribeFromMod: (data) => ipcRenderer.invoke('unsubscribe-from-mod', data),
  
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
  
  // Query server mods via A2S (enrichment for missing workshop IDs)
  queryServerMods: (data) => ipcRenderer.invoke('query-server-mods', data),
  
  // Listen for desktop ready event
  onDesktopReady: (callback) => {
    ipcRenderer.on('desktop-ready', (event, data) => callback(data));
  },
  
  // Listen for auth success event
  onAuthSuccess: (callback) => {
    ipcRenderer.on('auth-success', (event, data) => callback(data));
  },
  
  // Listen for deep link join event (from web browser)
  onDeepLinkJoin: (callback) => {
    ipcRenderer.on('deep-link-join', (event, data) => callback(data));
  },
  
  // Listen for join server request (new simplified flow with buffering)
  onJoinServerRequest: (() => {
    let bufferedJoinData = null;
    let listenerRegistered = false;
    
    // Buffer join requests that arrive before renderer is ready
    ipcRenderer.on('join-server-request', (event, data) => {
      bufferedJoinData = data;
      // If no listener registered yet, just buffer it
    });
    
    return (callback) => {
      if (listenerRegistered) {
        console.warn('[Preload] Join listener already registered, ignoring duplicate');
        return;
      }
      
      listenerRegistered = true;
      
      // Replay buffered data if it exists
      if (bufferedJoinData) {
        console.log('[Preload] Replaying buffered join request');
        callback(bufferedJoinData);
        bufferedJoinData = null; // Clear after replay
      }
      
      // Now listen for future join requests
      const handler = (event, data) => {
        callback(data);
      };
      
      ipcRenderer.on('join-server-request', handler);
      
      // Return cleanup function
      return () => {
        ipcRenderer.removeListener('join-server-request', handler);
        listenerRegistered = false;
      };
    };
  })(),
  
  // Remove listener for join server request  
  removeJoinServerRequestListener: (callback) => {
    ipcRenderer.removeListener('join-server-request', callback);
  }
});
