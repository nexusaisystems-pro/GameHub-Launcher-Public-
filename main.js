const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { exec, spawn } = require('child_process');
const Store = require('electron-store');
const http = require('http');
const https = require('https');
const { autoUpdater } = require('electron-updater');
const log = require('electron-log');
const { queryGameServerRules, queryGameServerInfo } = require('steam-server-query');

// Configure logging for auto-updater
log.transports.file.level = 'info';
autoUpdater.logger = log;

// Redirect console to electron-log so all logs write to file
console.log = log.log.bind(log);
console.error = log.error.bind(log);
console.warn = log.warn.bind(log);
console.info = log.info.bind(log);

// Initialize settings store (like DZSA's settings.json)
const store = new Store({
  defaults: {
    dayzPath: null,
    steamPath: null,
    favorites: [],
    latestJoined: [],
    watchlist: [],
    additionalParameters: '',
    authToken: null,
    authUser: null,
    sessionId: null // CRITICAL: Shared sessionId for backend sync with web browser
  }
});

// Production backend URL (or localhost for dev)
const BACKEND_URL = process.env.NODE_ENV === 'development' 
  ? 'http://localhost:5000'
  : 'https://gamehublauncher.com';

// Cache for installed mods scan (avoid disk I/O on every join)
let installedModsCache = {
  mods: null,
  timestamp: null,
  CACHE_TTL_MS: 5 * 60 * 1000 // 5 minutes
};

// Protocol registration will happen in app.whenReady() for Windows compatibility

let mainWindow;
let steam; // Steamworks FFI SDK instance
let steamCallbackInterval; // Interval for polling Steam callbacks
let pendingProtocolUrl = null; // Buffer for protocol URLs that arrive before window is ready
let callbackServer = null; // Local HTTP server for OAuth callbacks
let callbackServerTimeout = null; // Timeout to close server if no callback received

// Ensure Steamworks SDK is accessible in packaged app
function ensureSteamworksSDK() {
  try {
    // Determine platform-specific SDK library file
    let sdkSubDir, sdkFileName;
    if (process.platform === 'win32') {
      sdkSubDir = 'win64';
      sdkFileName = 'steam_api64.dll';
    } else if (process.platform === 'darwin') {
      sdkSubDir = 'osx';
      sdkFileName = 'libsteam_api.dylib';
    } else if (process.platform === 'linux') {
      sdkSubDir = 'linux64';
      sdkFileName = 'libsteam_api.so';
    } else {
      console.warn('[Steam SDK] Unsupported platform:', process.platform);
      return;
    }
    
    // In packaged apps, SDK is in app.asar.unpacked
    // Copy it to userData where steamworks-ffi-node can find it
    const userDataPath = app.getPath('userData');
    const targetSDKPath = path.join(userDataPath, 'steamworks_sdk', 'redistributable_bin', sdkSubDir);
    const targetLib = path.join(targetSDKPath, sdkFileName);
    
    if (fs.existsSync(targetLib) && fs.statSync(targetLib).size > 0) {
      console.log('[Steam SDK] Already accessible at:', targetLib);
      return;
    }
    
    // Find the source library from either extraResources or development location
    let sourceLib = null;
    const possibleSources = [
      // Development
      path.join(__dirname, '..', 'steamworks_sdk', 'redistributable_bin', sdkSubDir, sdkFileName),
      // Packaged (extraResources - recommended)
      path.join(process.resourcesPath, 'steamworks_sdk', 'redistributable_bin', sdkSubDir, sdkFileName),
      // Packaged (unpacked ASAR - fallback)
      path.join(process.resourcesPath, 'app.asar.unpacked', 'steamworks_sdk', 'redistributable_bin', sdkSubDir, sdkFileName),
      // Packaged (alternative unpacked location)
      path.join(app.getAppPath(), '..', 'app.asar.unpacked', 'steamworks_sdk', 'redistributable_bin', sdkSubDir, sdkFileName)
    ];
    
    for (const source of possibleSources) {
      if (fs.existsSync(source)) {
        sourceLib = source;
        console.log('[Steam SDK] Found source library at:', source);
        break;
      }
    }
    
    if (!sourceLib) {
      console.error(`[Steam SDK] Could not find ${sdkFileName} in any expected location`);
      console.error('[Steam SDK] Searched:', possibleSources);
      return;
    }
    
    // Create target directory
    fs.mkdirSync(targetSDKPath, { recursive: true });
    
    // Copy library to userData
    fs.copyFileSync(sourceLib, targetLib);
    console.log('[Steam SDK] ✓ Copied SDK to accessible location:', targetLib);
    
    // On Unix systems, ensure the library is executable
    if (process.platform !== 'win32') {
      fs.chmodSync(targetLib, 0o755);
      console.log('[Steam SDK] ✓ Made library executable');
    }
    
  } catch (error) {
    console.error('[Steam SDK] Failed to ensure SDK accessibility:', error.message);
  }
}

// Initialize Steamworks using steamworks-ffi-node (FFI-based, Electron 38 compatible)
function initSteam() {
  try {
    console.log('[Steam] Initializing Steamworks FFI...');
    
    // Clear existing callback interval if reinitializing
    if (steamCallbackInterval) {
      clearInterval(steamCallbackInterval);
      steamCallbackInterval = null;
    }
    
    // Create steam_appid.txt in userData directory (always writable, even in ASAR-packaged apps)
    // Set SteamAppId env var instead of process.chdir to avoid breaking relative paths
    const userDataPath = app.getPath('userData');
    const steamAppIdPath = path.join(userDataPath, 'steam_appid.txt');
    
    try {
      fs.writeFileSync(steamAppIdPath, '221100'); // DayZ App ID
      process.env.SteamAppId = '221100';
      console.log('[Steam] Created steam_appid.txt at:', steamAppIdPath);
    } catch (writeError) {
      console.warn('[Steam] Failed to write steam_appid.txt:', writeError.message);
      process.env.SteamAppId = '221100';
    }
    
    const SteamworksSDK = require('steamworks-ffi-node').default;
    steam = new SteamworksSDK();
    
    const initialized = steam.init({ appId: 221100 }); // DayZ App ID
    
    if (!initialized) {
      console.error('[Steam] Failed to initialize - Steam not running or DayZ not owned');
      steam = null;
      return null;
    }
    
    // Start callback polling (required for async operations like downloads)
    steamCallbackInterval = setInterval(() => {
      if (steam) {
        steam.runCallbacks();
      }
    }, 100); // Poll every 100ms for responsive download progress
    
    console.log('[Steam] Initialized successfully');
    console.log('[Steam] Workshop API available:', !!steam.workshop);
    
    return steam;
  } catch (error) {
    console.error('[Steam] Not available or initialization failed:', error.message);
    steam = null;
    return null;
  }
}

// Ensure Steamworks is initialized, retry once if needed
function ensureSteamworks() {
  if (steam && steam.workshop) {
    return steam;
  }
  
  console.log('[Steam] Steamworks not initialized, attempting initialization...');
  const client = initSteam();
  
  if (!client || !client.workshop) {
    console.warn('[Steam] Steamworks not available - mod downloads will be disabled');
    return null;
  }
  
  return client;
}

// Detect Steam installation path
function detectSteamPath() {
  const commonPaths = [
    'C:\\Program Files (x86)\\Steam',
    'C:\\Program Files\\Steam',
    process.env.PROGRAMFILES + '\\Steam',
    process.env['PROGRAMFILES(X86)'] + '\\Steam'
  ];

  for (const steamPath of commonPaths) {
    if (fs.existsSync(steamPath)) {
      store.set('steamPath', steamPath);
      return steamPath;
    }
  }

  return null;
}

// Parse Steam's libraryfolders.vdf to find all Steam library locations
function parseLibraryFolders(steamPath) {
  if (!steamPath) return [];

  const libraryFoldersPath = path.join(steamPath, 'steamapps', 'libraryfolders.vdf');
  
  if (!fs.existsSync(libraryFoldersPath)) {
    console.log('[Steam] libraryfolders.vdf not found:', libraryFoldersPath);
    return [steamPath]; // Return primary Steam path as fallback
  }

  try {
    const vdfContent = fs.readFileSync(libraryFoldersPath, 'utf8');
    const libraries = [steamPath]; // Always include primary Steam path
    
    // Parse VDF format manually (simple regex approach for "path" fields)
    // Format: "path" "C:\\SteamLibrary" or "path" "D:\\Games\\Steam"
    const pathMatches = vdfContent.matchAll(/"path"\s+"([^"]+)"/g);
    
    for (const match of pathMatches) {
      const libraryPath = match[1].replace(/\\\\/g, '\\'); // Normalize path separators
      if (libraryPath && !libraries.includes(libraryPath)) {
        libraries.push(libraryPath);
      }
    }
    
    console.log(`[Steam] Found ${libraries.length} Steam libraries:`, libraries);
    return libraries;
  } catch (error) {
    console.error('[Steam] Error parsing libraryfolders.vdf:', error);
    return [steamPath]; // Return primary Steam path as fallback
  }
}

// Detect DayZ installation path (checks all Steam libraries)
function detectDayZPath(steamPath) {
  if (!steamPath) return null;

  // Get all Steam library locations
  const libraries = parseLibraryFolders(steamPath);
  
  // Check each library for DayZ installation
  for (const library of libraries) {
    const dayzPath = path.join(library, 'steamapps', 'common', 'DayZ');
    
    if (fs.existsSync(dayzPath)) {
      console.log(`[Steam] DayZ found in library: ${library}`);
      store.set('dayzPath', dayzPath);
      return dayzPath;
    }
  }

  console.log('[Steam] DayZ not found in any Steam library');
  return null;
}

// Scan installed mods from Steam Workshop (DZSA Launcher approach: check ALL libraries)
function scanInstalledMods(steamPath) {
  if (!steamPath) {
    console.log('[Mods] No Steam path provided');
    return [];
  }

  // Get all Steam library locations
  const libraries = parseLibraryFolders(steamPath);
  console.log(`[Mods] Scanning ${libraries.length} Steam libraries for workshop mods...`);

  const allMods = [];
  let totalScanned = 0;

  // Check workshop folder in each library
  for (const library of libraries) {
    const workshopPath = path.join(library, 'steamapps', 'workshop', 'content', '221100');
    
    if (!fs.existsSync(workshopPath)) {
      console.log(`[Mods] Workshop path not found: ${workshopPath}`);
      continue;
    }

    try {
      const modFolders = fs.readdirSync(workshopPath);
      console.log(`[Mods] Found ${modFolders.length} mods in library: ${library}`);
      totalScanned += modFolders.length;

      for (const workshopId of modFolders) {
        const modPath = path.join(workshopPath, workshopId);
        
        try {
          const stat = fs.statSync(modPath);

          if (stat.isDirectory()) {
            // Try to read mod.cpp or meta.cpp for mod name
            let modName = `Mod_${workshopId}`;
            
            const metaFiles = ['mod.cpp', 'meta.cpp', 'addons/mod.cpp'];
            for (const metaFile of metaFiles) {
              const metaPath = path.join(modPath, metaFile);
              if (fs.existsSync(metaPath)) {
                try {
                  const content = fs.readFileSync(metaPath, 'utf8');
                  const nameMatch = content.match(/name\s*=\s*"([^"]+)"/);
                  if (nameMatch) {
                    modName = nameMatch[1];
                    break;
                  }
                } catch (e) {
                  // Continue with default name
                }
              }
            }

            allMods.push({
              workshopId,
              name: modName,
              path: modPath,
              size: getFolderSize(modPath)
            });
          }
        } catch (statError) {
          console.warn(`[Mods] Error reading mod folder ${workshopId}:`, statError.message);
        }
      }
    } catch (error) {
      console.error(`[Mods] Error scanning library ${library}:`, error);
    }
  }

  console.log(`[Mods] ✓ Scan complete: Found ${allMods.length} installed mods across ${libraries.length} libraries`);
  return allMods;
}

// Get folder size
function getFolderSize(folderPath) {
  let totalSize = 0;
  
  try {
    const files = fs.readdirSync(folderPath);
    
    for (const file of files) {
      const filePath = path.join(folderPath, file);
      const stat = fs.statSync(filePath);
      
      if (stat.isDirectory()) {
        totalSize += getFolderSize(filePath);
      } else {
        totalSize += stat.size;
      }
    }
  } catch (error) {
    // Skip errors
  }
  
  return totalSize;
}

// Fetch mod details from Steam Workshop API
async function fetchWorkshopModDetails(workshopIds) {
  return new Promise((resolve, reject) => {
    if (!workshopIds || workshopIds.length === 0) {
      resolve([]);
      return;
    }

    // Build form data for POST request
    const formData = `itemcount=${workshopIds.length}&${workshopIds.map((id, i) => `publishedfileids[${i}]=${id}`).join('&')}`;

    const options = {
      hostname: 'api.steampowered.com',
      path: '/ISteamRemoteStorage/GetPublishedFileDetails/v1/',
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(formData)
      }
    };

    const req = https.request(options, (res) => {
      let data = '';

      res.on('data', (chunk) => {
        data += chunk;
      });

      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.response && json.response.publishedfiledetails) {
            resolve(json.response.publishedfiledetails);
          } else {
            resolve([]);
          }
        } catch (error) {
          console.error('[Steam API] Parse error:', error);
          resolve([]);
        }
      });
    });

    req.on('error', (error) => {
      console.error('[Steam API] Request error:', error);
      resolve([]);
    });

    req.write(formData);
    req.end();
  });
}

// Get subscribed mods with Steam Workshop metadata
async function getSubscribedModsWithDetails(steamPath) {
  const installedMods = scanInstalledMods(steamPath);
  
  if (installedMods.length === 0) {
    return [];
  }

  // Fetch details from Steam API
  const workshopIds = installedMods.map(m => m.workshopId);
  const workshopDetails = await fetchWorkshopModDetails(workshopIds);

  // Merge local data with Steam API data
  return installedMods.map(mod => {
    const workshopData = workshopDetails.find(w => w.publishedfileid === mod.workshopId);
    
    return {
      ...mod,
      title: workshopData?.title || mod.name,
      subscriptions: workshopData?.subscriptions || 0,
      timeUpdated: workshopData?.time_updated || null,
      workshopFileSize: workshopData?.file_size ? parseInt(workshopData.file_size) : null,
      previewUrl: workshopData?.preview_url || null,
      status: 'Subscribed'
    };
  });
}

// Refresh single mod with latest Steam Workshop metadata
async function refreshSingleMod(steamPath, workshopId) {
  const installedMods = scanInstalledMods(steamPath);
  const mod = installedMods.find(m => m.workshopId === workshopId);
  
  if (!mod) {
    return { success: false, error: 'Mod not found' };
  }

  // Fetch details from Steam API for this mod
  const workshopDetails = await fetchWorkshopModDetails([workshopId]);
  const workshopData = workshopDetails[0];
  
  if (!workshopData) {
    return { success: false, error: 'Failed to fetch mod details from Steam' };
  }

  return {
    success: true,
    mod: {
      ...mod,
      title: workshopData.title || mod.name,
      subscriptions: workshopData.subscriptions || 0,
      timeUpdated: workshopData.time_updated || null,
      workshopFileSize: workshopData.file_size ? parseInt(workshopData.file_size) : null,
      previewUrl: workshopData.preview_url || null,
      status: 'Subscribed'
    }
  };
}

// Normalize mod name for matching
function normalizeModName(name) {
  if (!name) return '';
  
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '') // Remove all special characters and spaces
    .trim();
}

// Common mod abbreviations and their full names
const MOD_ABBREVIATIONS = {
  'bbp': 'basebuildingplus',
  'cf': 'communityframework',
  'dabs': 'dabsframework',
  'expansion': 'dayzexpansion',
  'trader': 'dayzexpansionmarket',
  'dzeditor': 'dayzeditorloader',
  'gamelabs': 'gamelabs'
};

// Fuzzy match server mod name to installed mods
function matchModByName(serverModName, installedMods) {
  if (!serverModName || !installedMods || installedMods.length === 0) {
    return null;
  }
  
  const normalizedSearch = normalizeModName(serverModName);
  
  // Check abbreviations first
  const expandedSearch = MOD_ABBREVIATIONS[normalizedSearch] || normalizedSearch;
  
  let bestMatch = null;
  let bestScore = 0;
  
  for (const mod of installedMods) {
    const normalizedModName = normalizeModName(mod.name);
    
    // Calculate similarity score
    let score = 0;
    
    // Exact match
    if (normalizedModName === expandedSearch || normalizedModName === normalizedSearch) {
      score = 100;
    }
    // Contains full search term
    else if (normalizedModName.includes(expandedSearch) || normalizedModName.includes(normalizedSearch)) {
      score = 80;
    }
    // Search term contains mod name (for abbreviations)
    else if (expandedSearch.includes(normalizedModName) || normalizedSearch.includes(normalizedModName)) {
      score = 70;
    }
    // Word boundary matching - split into words and check overlap
    else {
      const searchWords = expandedSearch.match(/[a-z0-9]+/g) || [];
      const modWords = normalizedModName.match(/[a-z0-9]+/g) || [];
      
      const matchingWords = searchWords.filter(w => modWords.some(mw => mw.includes(w) || w.includes(mw)));
      if (matchingWords.length > 0) {
        score = (matchingWords.length / Math.max(searchWords.length, modWords.length)) * 60;
      }
    }
    
    // Prefer exact length matches
    if (score > 0 && Math.abs(normalizedModName.length - expandedSearch.length) < 3) {
      score += 10;
    }
    
    if (score > bestScore) {
      bestScore = score;
      bestMatch = mod;
    }
  }
  
  // Only return matches with high confidence (>=80%)
  // Raised from 50% to prevent false matches with similar mod names
  const SIMILARITY_THRESHOLD = 80;
  
  if (bestScore >= SIMILARITY_THRESHOLD) {
    console.log(`[Mod Matcher] ✓ Matched "${serverModName}" to "${bestMatch.name}" (score: ${bestScore})`);
    return bestMatch;
  }
  
  console.log(`[Mod Matcher] ✗ No confident match for "${serverModName}" (best score: ${bestScore}, threshold: ${SIMILARITY_THRESHOLD})`);
  return null;
}

// Multi-port A2S probing - tries multiple candidate ports in parallel (like DZSA Launcher)
// Returns FIRST successful response with the port that worked
async function queryServerWithPortProbing(ip, gamePort, queryFunction, queryType = 'info') {
  const PROBE_TIMEOUT_MS = 5000; // 5 seconds per port attempt (DayZ servers can be slow)
  
  // Generate candidate ports to try (DayZ-specific offsets + common fallbacks)
  const candidatePorts = [
    gamePort + 1,      // Most common: game port + 1 (e.g. 2302 → 2303)
    gamePort + 24404,  // DayZ default query port offset (e.g. 2302 → 26706)
    27016,             // Steam default query port
    gamePort + 4,      // Less common: game port + 4
  ];
  
  // Remove duplicates and invalid ports
  const uniquePorts = [...new Set(candidatePorts)].filter(p => p > 0 && p <= 65535);
  
  console.log(`[A2S Multi-Port] Probing ${ip} for ${queryType} on ports: ${uniquePorts.join(', ')}`);
  const startTime = Date.now();
  
  // Create controller to track if we've already succeeded (for logging cleanup)
  let firstSuccess = null;
  const timeoutIds = [];
  
  // Try all ports in parallel - return on FIRST success
  const probePromises = uniquePorts.map(async (port) => {
    const portStartTime = Date.now();
    try {
      const address = `${ip}:${port}`;
      
      // Create timeout promise for this specific port
      let timeoutId;
      const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error(`Port ${port} timeout`)), PROBE_TIMEOUT_MS);
        timeoutIds.push(timeoutId);
      });
      
      // Race the query against timeout
      const result = await Promise.race([
        queryFunction(address, 2, PROBE_TIMEOUT_MS), // 2 retries per port
        timeoutPromise
      ]);
      
      // Clear timeout on success
      clearTimeout(timeoutId);
      
      const elapsed = Date.now() - portStartTime;
      console.log(`[A2S Multi-Port] ✓ Port ${port} responded in ${elapsed}ms`);
      
      // Return success immediately (first one wins the race)
      return { success: true, result, port, elapsed };
    } catch (error) {
      const elapsed = Date.now() - portStartTime;
      
      // Only log if we haven't succeeded yet (avoid spam after first success)
      if (!firstSuccess) {
        console.log(`[A2S Multi-Port] ✗ Port ${port} failed after ${elapsed}ms: ${error.message}`);
      }
      
      // Throw to signal failure (Promise.any will ignore this if another succeeds)
      throw { port, error: error.message, elapsed };
    }
  });
  
  // Use Promise.any to return the FIRST successful probe
  try {
    const result = await Promise.any(probePromises);
    firstSuccess = result;
    
    const totalElapsed = Date.now() - startTime;
    console.log(`[A2S Multi-Port] ✓ SUCCESS on port ${result.port} (total time: ${totalElapsed}ms)`);
    
    // Clean up all pending timeouts
    timeoutIds.forEach(id => clearTimeout(id));
    
    const cacheKey = `a2s_${queryType}_port_${ip}`;
    store.set(cacheKey, result.port);
    console.log(`[A2S Multi-Port] Cached successful ${queryType} port ${result.port} for ${ip}`);
    
    return { 
      success: true, 
      result: result.result, 
      port: result.port,
      cacheHit: false
    };
  } catch (aggregateError) {
    // All ports failed - aggregateError.errors contains all failures
    const totalElapsed = Date.now() - startTime;
    const attemptedPorts = uniquePorts.join(', ');
    
    // Clean up all pending timeouts
    timeoutIds.forEach(id => clearTimeout(id));
    
    console.error(`[A2S Multi-Port] ✗ All ports failed after ${totalElapsed}ms (tried: ${attemptedPorts})`);
    
    return { 
      success: false, 
      error: `No response on any query port (tried: ${attemptedPorts})`,
      attemptedPorts: uniquePorts
    };
  }
}

// Query server for mod list using A2S protocol with multi-port probing
async function queryServerMods(serverAddress) {
  try {
    console.log(`[A2S Query] Querying server ${serverAddress} for mod list...`);
    
    // Parse server address to extract IP and game port
    const { ip, port: gamePort } = parseServerAddress(serverAddress);
    console.log(`[A2S Query] Parsed address: IP=${ip}, game port=${gamePort}`);
    
    const cacheKey = `a2s_rules_port_${ip}`;
    const cachedPort = store.get(cacheKey);
    
    let probeResult;
    
    if (cachedPort) {
      console.log(`[A2S Query] Using cached rules port ${cachedPort} for ${ip}`);
      const cachedAddress = `${ip}:${cachedPort}`;
      
      try {
        const result = await Promise.race([
          queryGameServerRules(cachedAddress, 2, 3000),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Cached port timeout')), 3000))
        ]);
        
        console.log(`[A2S Query] ✓ Cached port ${cachedPort} still works`);
        probeResult = { success: true, result, port: cachedPort, cacheHit: true };
      } catch (error) {
        console.warn(`[A2S Query] Cached port ${cachedPort} failed, falling back to multi-port probe`);
        // Cache miss - do full probe
        probeResult = await queryServerWithPortProbing(ip, gamePort, queryGameServerRules, 'rules');
      }
    } else {
      // No cache - do full multi-port probe
      probeResult = await queryServerWithPortProbing(ip, gamePort, queryGameServerRules, 'rules');
    }
    
    // Check if probe was successful
    if (!probeResult.success) {
      throw new Error(probeResult.error || 'A2S query failed on all ports');
    }
    
    const result = probeResult.result;
    
    console.log(`[A2S Query] ✓ Received ${result.ruleCount} rules from server`);
    
    // Extract workshop IDs from server rules
    // DayZ servers expose mods in the modIds rule as comma-separated workshop IDs
    const modIdsRule = result.rules.find(r => r.name === 'modIds' || r.name === 'modid');
    
    if (!modIdsRule || !modIdsRule.value) {
      console.log('[A2S Query] Server has no mods or modIds rule not found');
      return { success: true, mods: [] };
    }
    
    const workshopIds = modIdsRule.value.split(',').filter(id => id && id.trim());
    console.log(`[A2S Query] ✓ Found ${workshopIds.length} workshop IDs:`, workshopIds.slice(0, 10));
    
    // Create initial mod list with generic names
    const mods = workshopIds.map(id => ({
      name: `Mod_${id}`,
      steamWorkshopId: parseInt(id.trim())
    }));
    
    // Fetch real mod names from Steam Workshop API (DZSA Launcher approach)
    try {
      console.log(`[A2S Query] Fetching mod names from Steam Workshop API...`);
      const modDetails = await fetchWorkshopModDetails(workshopIds);
      
      // Update mod names with real titles from Steam API
      for (let i = 0; i < mods.length; i++) {
        const detail = modDetails.find(d => d.publishedfileid === workshopIds[i]);
        if (detail && detail.title) {
          mods[i].name = detail.title;
          console.log(`[A2S Query] ✓ Resolved mod name: "${detail.title}" (${workshopIds[i]})`);
        }
      }
      
      console.log(`[A2S Query] ✓ Resolved ${modDetails.length}/${workshopIds.length} mod names from Steam API`);
    } catch (error) {
      console.warn('[A2S Query] Failed to fetch mod names from Steam API:', error.message);
      console.warn('[A2S Query] Continuing with generic mod names (Mod_{id})');
      // Continue with generic names - not a fatal error
    }
    
    return { success: true, mods };
  } catch (error) {
    console.error(`[A2S Query] ✗ Failed:`, error.message);
    return { success: false, mods: [], error: error.message };
  }
}

// Parse server address to extract IP and port (handles IPv4, IPv6 with/without brackets)
function parseServerAddress(serverAddress) {
  const DEFAULT_PORT = 2302; // DayZ default port
  
  // Trim whitespace
  const trimmed = serverAddress.trim();
  
  // Handle bracketed IPv6 addresses like [2001:db8::1]:2302 or [2001:db8::1]
  if (trimmed.startsWith('[')) {
    const closeBracket = trimmed.indexOf(']');
    if (closeBracket === -1) {
      console.warn(`[Address Parser] Invalid IPv6 format (missing ']'), using as-is: ${trimmed}`);
      return { ip: trimmed, port: DEFAULT_PORT };
    }
    
    const ip = trimmed.substring(1, closeBracket);
    if (!ip) {
      console.warn(`[Address Parser] Empty IPv6 address in brackets, using as-is: ${trimmed}`);
      return { ip: trimmed, port: DEFAULT_PORT };
    }
    
    // Check if there's a port after the closing bracket
    const remainder = trimmed.substring(closeBracket + 1).trim();
    if (!remainder) {
      // Pure [addr] format, use default port
      return { ip, port: DEFAULT_PORT };
    }
    
    if (!remainder.startsWith(':')) {
      console.warn(`[Address Parser] Invalid format after ']' (expected ':'), using default port: ${trimmed}`);
      return { ip, port: DEFAULT_PORT };
    }
    
    const portStr = remainder.substring(1).trim();
    const parsedPort = portStr ? parseInt(portStr) : DEFAULT_PORT;
    
    // Validate port range, fall back to default with warning
    if (isNaN(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      console.warn(`[Address Parser] Invalid port '${portStr}', falling back to ${DEFAULT_PORT}`);
      return { ip, port: DEFAULT_PORT };
    }
    
    return { ip, port: parsedPort };
  }
  
  // Detect bare IPv6 (contains multiple colons, no brackets)
  const colonCount = (trimmed.match(/:/g) || []).length;
  if (colonCount > 1) {
    // Bare IPv6 address like 2001:db8::1 or 2001:db8::1:2302
    // Try to extract port from last segment if it's a valid number
    const lastColon = trimmed.lastIndexOf(':');
    const possiblePort = trimmed.substring(lastColon + 1);
    const parsedPort = parseInt(possiblePort);
    
    // If last segment is a valid port number, extract it; otherwise treat whole string as IPv6
    if (!isNaN(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 && possiblePort.length <= 5) {
      const ip = trimmed.substring(0, lastColon);
      return { ip, port: parsedPort };
    }
    
    // Whole string is IPv6 address, use default port
    return { ip: trimmed, port: DEFAULT_PORT };
  }
  
  // Handle IPv4 addresses like 192.168.1.1:2302 or 192.168.1.1
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon === -1) {
    // No port specified, use default
    return { ip: trimmed, port: DEFAULT_PORT };
  }
  
  const ip = trimmed.substring(0, lastColon).trim();
  const portStr = trimmed.substring(lastColon + 1).trim();
  const parsedPort = portStr ? parseInt(portStr) : DEFAULT_PORT;
  
  // Validate port range, fall back to default with warning
  if (isNaN(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    console.warn(`[Address Parser] Invalid port '${portStr}', falling back to ${DEFAULT_PORT}`);
    return { ip, port: DEFAULT_PORT }; // Use parsed host portion with default port
  }
  
  return { ip, port: parsedPort };
}

// Query server for info using A2S protocol with multi-port probing
async function queryServerInfo(serverAddress) {
  // Default structure returned on failure
  const emptyInfo = {
    name: null,
    map: null,
    players: null,
    maxPlayers: null,
    game: null,
    version: null,
    folder: null,
    gameId: null,
    queue: null, // Not available via A2S info query
    perspective: null // Not available via A2S info query
  };
  
  try {
    console.log(`[A2S Info Query] Querying server ${serverAddress} for info...`);
    
    // Parse server address to extract IP and game port
    const { ip, port: gamePort } = parseServerAddress(serverAddress);
    console.log(`[A2S Info Query] Parsed address: IP=${ip}, game port=${gamePort}`);
    
    if (!gamePort || isNaN(gamePort)) {
      throw new Error(`Invalid port in server address: ${serverAddress}`);
    }
    
    const cacheKey = `a2s_info_port_${ip}`;
    const cachedPort = store.get(cacheKey);
    
    let probeResult;
    
    if (cachedPort) {
      console.log(`[A2S Info Query] Using cached info port ${cachedPort} for ${ip}`);
      const cachedAddress = `${ip}:${cachedPort}`;
      
      try {
        const result = await Promise.race([
          queryGameServerInfo(cachedAddress, 2, 3000),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Cached port timeout')), 3000))
        ]);
        
        console.log(`[A2S Info Query] ✓ Cached port ${cachedPort} still works`);
        probeResult = { success: true, result, port: cachedPort, cacheHit: true };
      } catch (error) {
        console.warn(`[A2S Info Query] Cached port ${cachedPort} failed, falling back to multi-port probe`);
        // Cache miss - do full probe
        probeResult = await queryServerWithPortProbing(ip, gamePort, queryGameServerInfo, 'info');
      }
    } else {
      // No cache - do full multi-port probe
      probeResult = await queryServerWithPortProbing(ip, gamePort, queryGameServerInfo, 'info');
    }
    
    // Check if probe was successful
    if (!probeResult.success) {
      throw new Error(probeResult.error || 'A2S info query failed on all ports');
    }
    
    const result = probeResult.result;
    
    console.log(`[A2S Info Query] ✓ Received server info:`, {
      name: result.name,
      map: result.map,
      players: `${result.players}/${result.maxPlayers}`,
      game: result.game,
      version: result.version
    });
    
    // Normalize result - ensure all fields are present (use null for missing/undefined)
    return { 
      success: true, 
      info: {
        name: result.name ?? null,
        map: result.map ?? null,
        players: result.players ?? null,
        maxPlayers: result.maxPlayers ?? null,
        game: result.game ?? null,
        version: result.version ?? null,
        folder: result.folder ?? null,
        gameId: result.gameId ?? null,
        queue: null, // Not available via A2S info query
        perspective: null // Not available via A2S info query
      }
    };
  } catch (error) {
    console.error(`[A2S Info Query] ✗ Failed:`, error.message);
    return { success: false, info: emptyInfo, error: error.message };
  }
}

// Sanitize mod name to create safe @FolderName alias
function sanitizeModAlias(modName, workshopId) {
  // Remove special characters, keep only alphanumeric, spaces, and hyphens
  let sanitized = modName
    .replace(/[^a-zA-Z0-9\s\-_]/g, '')
    .replace(/\s+/g, '_')
    .trim();
  
  // Truncate to reasonable length (50 chars) to avoid path length issues
  if (sanitized.length > 50) {
    sanitized = sanitized.substring(0, 50);
  }
  
  // Ensure it starts with a letter (DayZ requirement)
  if (!/^[a-zA-Z]/.test(sanitized)) {
    sanitized = 'Mod_' + sanitized;
  }
  
  // Append workshop ID for uniqueness
  return `@${sanitized}_${workshopId}`;
}

// Create directory junction on Windows (or symlink on Linux)
async function createModJunction(targetPath, junctionPath) {
  return new Promise((resolve) => {
    // Check if junction already exists and is valid
    if (fs.existsSync(junctionPath)) {
      try {
        const stats = fs.lstatSync(junctionPath);
        if (stats.isSymbolicLink() || stats.isDirectory()) {
          // Verify it points to the right target
          const realPath = fs.realpathSync(junctionPath);
          if (realPath === targetPath) {
            console.log(`[Junction] ✓ Already exists and valid: ${junctionPath}`);
            resolve({ success: true });
            return;
          }
          // Junction exists but points to wrong target, remove it
          console.log(`[Junction] Removing stale junction: ${junctionPath}`);
          fs.rmSync(junctionPath, { recursive: true, force: true });
        }
      } catch (error) {
        console.warn(`[Junction] Error checking existing junction:`, error.message);
        // Try to remove it anyway
        try {
          fs.rmSync(junctionPath, { recursive: true, force: true });
        } catch {}
      }
    }
    
    // Create junction using fs.symlink with 'junction' type for Windows
    fs.symlink(targetPath, junctionPath, 'junction', (error) => {
      if (!error) {
        console.log(`[Junction] ✓ Created: ${junctionPath} → ${targetPath}`);
        resolve({ success: true });
        return;
      }
      
      // Fallback to PowerShell if fs.symlink fails (permission issues)
      console.warn(`[Junction] fs.symlink failed, trying PowerShell: ${error.message}`);
      
      // Use single quotes to avoid escaping issues and add execution policy bypass
      const psCommand = `New-Item -ItemType Junction -Path '${junctionPath}' -Target '${targetPath}' -Force`;
      const psArgs = [
        '-ExecutionPolicy', 'Bypass',
        '-NoProfile',
        '-NonInteractive',
        '-Command', psCommand
      ];
      
      console.log(`[Junction] PowerShell command: ${psCommand}`);
      
      const psProc = spawn('powershell.exe', psArgs, { 
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      
      let stdout = '';
      let stderr = '';
      
      psProc.stdout.on('data', (data) => { 
        stdout += data.toString(); 
      });
      
      psProc.stderr.on('data', (data) => { 
        stderr += data.toString(); 
      });
      
      psProc.on('error', (spawnError) => {
        console.error(`[Junction] ✗ PowerShell spawn error:`, spawnError.message);
        resolve({ 
          success: false, 
          error: `Failed to spawn PowerShell: ${spawnError.message}` 
        });
      });
      
      psProc.on('close', (code) => {
        if (code === 0) {
          console.log(`[Junction] ✓ Created via PowerShell: ${junctionPath}`);
          resolve({ success: true });
        } else {
          const errorMsg = stderr.trim() || stdout.trim() || `PowerShell exited with code ${code}`;
          console.error(`[Junction] ✗ PowerShell failed (exit ${code}):`, errorMsg);
          resolve({ 
            success: false, 
            error: `PowerShell failed: ${errorMsg}` 
          });
        }
      });
    });
  });
}

// Copy mod bikey files to DayZ Keys folder for server verification
async function copyModBikeys(requiredMods, libraries, dayzPath) {
  const result = {
    copied: 0,
    modsWithBikeys: 0,
    errors: []
  };
  
  // Ensure DayZ Keys folder exists
  const dayzKeysPath = path.join(dayzPath, 'Keys');
  if (!fs.existsSync(dayzKeysPath)) {
    try {
      fs.mkdirSync(dayzKeysPath, { recursive: true });
      console.log(`[Bikey] Created DayZ Keys directory: ${dayzKeysPath}`);
    } catch (error) {
      result.errors.push(`Failed to create Keys directory: ${error.message}`);
      return result;
    }
  }
  
  // Process each required mod
  for (const mod of requiredMods) {
    const workshopId = (mod.steamWorkshopId || mod.workshopId || '').toString();
    
    if (!workshopId) {
      continue;
    }
    
    // Find mod's workshop folder in Steam libraries
    let workshopPath = null;
    for (const library of libraries) {
      const testPath = path.join(library, 'steamapps', 'workshop', 'content', '221100', workshopId);
      if (fs.existsSync(testPath)) {
        workshopPath = testPath;
        break;
      }
    }
    
    if (!workshopPath) {
      continue; // Mod not found, skip
    }
    
    // Check if mod has a Keys folder
    const modKeysPath = path.join(workshopPath, 'Keys');
    if (!fs.existsSync(modKeysPath)) {
      continue; // No Keys folder, skip
    }
    
    try {
      // Read all files in mod's Keys folder
      const keyFiles = fs.readdirSync(modKeysPath);
      const bikeyFiles = keyFiles.filter(f => f.toLowerCase().endsWith('.bikey'));
      
      if (bikeyFiles.length === 0) {
        continue; // No bikey files, skip
      }
      
      // Copy each bikey file
      let modBikeysCopied = 0;
      for (const bikeyFile of bikeyFiles) {
        const sourcePath = path.join(modKeysPath, bikeyFile);
        const destPath = path.join(dayzKeysPath, bikeyFile);
        
        try {
          // Only copy if file doesn't exist or is different
          if (!fs.existsSync(destPath) || 
              fs.statSync(sourcePath).size !== fs.statSync(destPath).size) {
            fs.copyFileSync(sourcePath, destPath);
            modBikeysCopied++;
            console.log(`[Bikey] ✓ Copied: ${bikeyFile} from mod ${workshopId}`);
          } else {
            console.log(`[Bikey] ⊙ Skipped (already exists): ${bikeyFile}`);
          }
        } catch (copyError) {
          result.errors.push(`Failed to copy ${bikeyFile} from mod ${workshopId}: ${copyError.message}`);
        }
      }
      
      if (modBikeysCopied > 0) {
        result.copied += modBikeysCopied;
        result.modsWithBikeys++;
      }
      
    } catch (error) {
      result.errors.push(`Failed to process bikeys for mod ${workshopId}: ${error.message}`);
    }
  }
  
  return result;
}

// Prepare mod staging directory with junctions to workshop folders
async function prepareModStaging(steamPath, dayzPath, requiredMods) {
  console.log('[Mod Staging] ========== PREPARING MOD STAGING ==========');
  
  // Create staging directory in DayZ folder
  const stagingRoot = path.join(dayzPath, 'GameHubMods');
  
  if (!fs.existsSync(stagingRoot)) {
    fs.mkdirSync(stagingRoot, { recursive: true });
    console.log(`[Mod Staging] Created staging directory: ${stagingRoot}`);
  }
  
  const stagedMods = [];
  const failures = [];
  
  // Get cached junction mappings
  const junctionCache = store.get('modJunctionCache', {});
  const newCache = {};
  
  // Get all Steam library locations for multi-library support
  const libraries = parseLibraryFolders(steamPath);
  console.log(`[Mod Staging] Checking ${libraries.length} Steam libraries for workshop mods`);
  
  for (const mod of requiredMods) {
    const workshopId = (mod.steamWorkshopId || mod.workshopId || '').toString();
    
    if (!workshopId) {
      console.warn(`[Mod Staging] ⚠ Skipping mod without workshop ID: ${mod.name || 'unknown'}`);
      continue;
    }
    
    // Search for workshop folder in ALL Steam libraries (DZSA Launcher approach)
    let workshopPath = null;
    for (const library of libraries) {
      const testPath = path.join(library, 'steamapps', 'workshop', 'content', '221100', workshopId);
      if (fs.existsSync(testPath)) {
        workshopPath = testPath;
        console.log(`[Mod Staging] Found mod ${workshopId} in library: ${library}`);
        break;
      }
    }
    
    // Check if mod was found in any library
    if (!workshopPath) {
      console.warn(`[Mod Staging] ⚠ Workshop folder not found in ANY library for mod: ${workshopId}`);
      failures.push({ 
        mod: mod.name || workshopId, 
        error: 'Mod not installed in Steam Workshop' 
      });
      continue;
    }
    
    // Create sanitized alias
    const modName = mod.name || `Mod_${workshopId}`;
    const alias = sanitizeModAlias(modName, workshopId);
    const junctionPath = path.join(stagingRoot, alias);
    
    // Check cache to avoid unnecessary junction operations
    const cachedPath = junctionCache[workshopId];
    if (cachedPath === junctionPath && fs.existsSync(junctionPath)) {
      console.log(`[Mod Staging] ✓ Using cached junction: ${alias}`);
      stagedMods.push(alias);
      newCache[workshopId] = junctionPath;
      continue;
    }
    
    // Create junction
    console.log(`[Mod Staging] Creating junction:`);
    console.log(`  Source: ${workshopPath}`);
    console.log(`  Target: ${junctionPath}`);
    
    const result = await createModJunction(workshopPath, junctionPath);
    
    if (result.success) {
      // Verify junction was actually created
      if (fs.existsSync(junctionPath)) {
        stagedMods.push(alias);
        newCache[workshopId] = junctionPath;
        console.log(`[Mod Staging] ✓ Staged: ${alias}`);
      } else {
        failures.push({ 
          mod: modName, 
          error: 'Junction creation reported success but junction does not exist' 
        });
        console.error(`[Mod Staging] ✗ Junction does not exist after creation: ${junctionPath}`);
      }
    } else {
      failures.push({ 
        mod: modName, 
        error: result.error || 'Unknown error' 
      });
      console.error(`[Mod Staging] ✗ Failed to stage: ${alias} - ${result.error}`);
    }
  }
  
  // Update junction cache
  store.set('modJunctionCache', newCache);
  
  console.log(`[Mod Staging] ========== STAGING COMPLETE ==========`);
  console.log(`[Mod Staging] Successfully staged: ${stagedMods.length}/${requiredMods.length} mods`);
  
  if (failures.length > 0) {
    console.warn(`[Mod Staging] Failed to stage ${failures.length} mods:`, failures);
  }
  
  // Copy bikey files for staged mods (mod signature verification)
  if (stagedMods.length > 0) {
    console.log(`[Bikey] ========== COPYING MOD BIKEYS ==========`);
    const bikeyResult = await copyModBikeys(requiredMods, libraries, dayzPath);
    console.log(`[Bikey] Copied ${bikeyResult.copied} bikey files from ${bikeyResult.modsWithBikeys} mods`);
    
    if (bikeyResult.errors.length > 0) {
      console.warn(`[Bikey] ${bikeyResult.errors.length} errors during bikey copy:`, bikeyResult.errors);
    }
  }
  
  // Success if either:
  // 1. We have staged mods (normal case)
  // 2. No mods were required (vanilla server)
  const success = stagedMods.length > 0 || requiredMods.length === 0;
  
  return { 
    success, 
    stagedMods, 
    failures,
    stagingRoot
  };
}

// Launch DayZ with mods - Returns a Promise with timeout protection
async function launchDayZ(serverAddress, requiredMods) {
  return new Promise(async (resolve) => {
    // Add timeout protection - if spawn event never fires within 20 seconds, treat as error
    // Increased from 10s to 20s to support slow HDDs and heavily loaded systems
    const timeoutId = setTimeout(() => {
      console.error('[Launch] ✗ Launch timeout - DayZ_BE.exe spawn event never fired');
      resolve({ 
        success: false, 
        error: 'Launch timeout - DayZ process did not start. Please try launching manually or check DayZ is installed correctly.' 
      });
    }, 20000); // 20 second timeout (doubled from 10s for slow systems)
    
    try {
      const steamPath = store.get('steamPath');
      const dayzPath = store.get('dayzPath');
      
      if (!steamPath) {
        clearTimeout(timeoutId);
        console.error('[Launch] No Steam path configured');
        resolve({ success: false, error: 'Steam path not configured' });
        return;
      }
      
      if (!dayzPath) {
        clearTimeout(timeoutId);
        console.error('[Launch] No DayZ path configured');
        resolve({ success: false, error: 'DayZ path not configured' });
        return;
      }

      // Find DayZ_BE.exe (BattlEye launcher)
      const dayzBEExe = path.join(dayzPath, 'DayZ_BE.exe');
      if (!fs.existsSync(dayzBEExe)) {
        clearTimeout(timeoutId);
        console.error('[Launch] DayZ_BE.exe not found at:', dayzBEExe);
        resolve({ success: false, error: 'DayZ_BE.exe not found. Please verify DayZ is installed.' });
        return;
      }
      
      // Verify DayZ_x64.exe also exists
      const dayzExe = path.join(dayzPath, 'DayZ_x64.exe');
      if (!fs.existsSync(dayzExe)) {
        clearTimeout(timeoutId);
        console.error('[Launch] DayZ_x64.exe not found at:', dayzExe);
        resolve({ success: false, error: 'DayZ_x64.exe not found. Please verify DayZ is installed.' });
        return;
      }

      console.log('[Launch] ========== PREPARING MODS ==========');
      const installedMods = scanInstalledMods(steamPath);
      console.log(`[Launch] Found ${installedMods.length} installed mods`);
      
      // Enrich mod data with workshop IDs from name matching
      const enrichedMods = requiredMods.map(reqMod => {
        const workshopId = (reqMod.steamWorkshopId || reqMod.workshopId || '').toString();
        
        // If already has workshop ID, return as-is
        if (workshopId) {
          return reqMod;
        }
        
        // Try name matching to find workshop ID
        if (reqMod.name) {
          console.log(`[Launch] Mod missing workshop ID, trying name match: "${reqMod.name}"`);
          const matched = matchModByName(reqMod.name, installedMods);
          
          if (matched) {
            console.log(`[Launch] ✓ Matched by name: "${reqMod.name}" → "${matched.name}" (ID: ${matched.workshopId})`);
            return {
              ...reqMod,
              workshopId: matched.workshopId,
              steamWorkshopId: matched.workshopId
            };
          } else {
            console.warn(`[Launch] ✗ Could not match mod: "${reqMod.name}"`);
            return reqMod;
          }
        }
        
        console.warn('[Launch] ✗ Mod has no workshop ID or name:', reqMod);
        return reqMod;
      });
      
      console.log(`[Launch] Enriched mods with workshop IDs`);
      
      // Prepare mod staging (create junctions)
      const stagingResult = await prepareModStaging(steamPath, dayzPath, enrichedMods);
      
      if (!stagingResult.success) {
        clearTimeout(timeoutId);
        console.error('[Launch] ✗ Mod staging failed - no mods could be staged');
        
        // Build detailed error message with specific failures
        const failureDetails = stagingResult.failures
          .map(f => `  • ${f.mod}: ${f.error}`)
          .join('\n');
        
        const errorMessage = stagingResult.failures.length > 0
          ? `Failed to stage ${stagingResult.failures.length} mods:\n${failureDetails}\n\nPlease ensure:\n1. Mods are installed via Steam Workshop\n2. You have write permissions to DayZ directory\n3. Antivirus isn't blocking junction creation`
          : 'Failed to stage mods. No mods could be prepared for launch.';
        
        resolve({ 
          success: false, 
          error: errorMessage,
          failures: stagingResult.failures
        });
        return;
      }
      
      if (stagingResult.failures.length > 0) {
        console.warn(`[Launch] ⚠ ${stagingResult.failures.length} mods failed to stage but continuing with ${stagingResult.stagedMods.length} successful`);
        
        // Log which specific mods failed
        stagingResult.failures.forEach(f => {
          console.warn(`[Launch] ⚠ Failed mod: ${f.mod} - ${f.error}`);
        });
      }
      
      console.log(`[Launch] Successfully staged ${stagingResult.stagedMods.length}/${enrichedMods.length} mods`);
      
      const additionalParams = store.get('additionalParameters', '');
      
      // Build launch arguments for DayZ_BE.exe (DZSA Launcher format)
      // Format: DayZ_BE.exe 0 1 1 -exe DayZ_x64.exe [parameters]
      const args = [
        '0',  // Unknown parameter (DZSA uses this)
        '1',  // Unknown parameter (DZSA uses this)
        '1',  // Unknown parameter (DZSA uses this)
        '-exe',
        'DayZ_x64.exe'
      ];
      
      // Add connect parameter (DayZ uses -connect=ip -port=N, not Source-engine +connect)
      const [connectIp, connectPort] = serverAddress.split(':');
      args.push(`-connect=${connectIp}`);
      if (connectPort) {
        args.push(`-port=${connectPort}`);
      }
      
      // Add mod parameter using ABSOLUTE paths (DZSA format)
      if (stagingResult.stagedMods.length > 0) {
        // Build mod string with ABSOLUTE paths to GameHubMods folder
        // IMPORTANT: Convert backslashes to forward slashes for DayZ/BattlEye
        const modString = stagingResult.stagedMods
          .map(alias => path.join(dayzPath, 'GameHubMods', alias).replace(/\\/g, '/'))
          .join(';');
        
        // Push as single argument without quotes (spawn handles escaping)
        args.push(`-mod=${modString}`);
      }
      
      // Add additional parameters if configured (split into separate arguments)
      if (additionalParams && additionalParams.trim()) {
        // Simple split by spaces, handling quoted strings
        const additionalArgs = additionalParams.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
        args.push(...additionalArgs.map(arg => arg.replace(/^"(.*)"$/, '$1')));
      }
      
      console.log('[Launch] Mod count:', stagingResult.stagedMods.length);
      console.log('[Launch] Staged mods:', stagingResult.stagedMods);
      console.log('[Launch] Server:', serverAddress);
      
      if (stagingResult.stagedMods.length > 0) {
        console.log('[Launch] Full mod paths:');
        stagingResult.stagedMods.forEach(alias => {
          const fullPath = path.join(dayzPath, 'GameHubMods', alias);
          const exists = fs.existsSync(fullPath);
          console.log(`  ${exists ? '✓' : '✗'} ${fullPath}`);
        });
      }
      
      // Launch via Steam to ensure BattlEye + Steam overlay work properly
      const steamExe = path.join(steamPath, 'steam.exe');
      const steamExists = fs.existsSync(steamExe);
      
      let launchExe, launchArgs;
      
      if (steamExists) {
        // Preferred: Launch through Steam (-applaunch ensures proper Steam session)
        launchExe = steamExe;
        launchArgs = ['-applaunch', '221100', ...args.slice(4)]; // Skip DayZ_BE 0 1 1 prefix, keep -exe and everything after
        console.log('[Launch] Launching DayZ via Steam (-applaunch 221100)...');
        console.log('[Launch] Steam exe:', steamExe);
      } else {
        // Fallback: Direct DayZ_BE.exe launch (may have BattlEye/overlay issues)
        launchExe = dayzBEExe;
        launchArgs = args;
        console.log('[Launch] Steam.exe not found, falling back to direct DayZ_BE.exe launch...');
        console.log('[Launch] DayZ BE exe:', dayzBEExe);
      }
      
      console.log('[Launch] Arguments:', launchArgs.join(' '));
      
      const dayzProcess = spawn(launchExe, launchArgs, {
        detached: true,
        stdio: 'ignore',
        cwd: dayzPath
      });
      
      // Unref so parent process can exit independently
      dayzProcess.unref();
      
      // Handle spawn errors
      dayzProcess.on('error', (error) => {
        clearTimeout(timeoutId);
        console.error('[Launch] Failed to spawn DayZ_BE.exe:', error);
        resolve({ 
          success: false, 
          error: `Failed to launch DayZ: ${error.message}` 
        });
      });
      
      // Consider it successful if spawn doesn't immediately error
      dayzProcess.on('spawn', () => {
        clearTimeout(timeoutId);
        console.log('[Launch] ✓ DayZ process spawned successfully');
        console.log('[Launch] ========== GAME SHOULD BE STARTING ==========');
        resolve({ success: true });
      });
      
    } catch (error) {
      clearTimeout(timeoutId);
      console.error('[Launch] Exception:', error);
      resolve({ success: false, error: error.message });
    }
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    },
    icon: path.join(__dirname, 'icon.png'),
    title: 'GameHub Launcher'
  });

  // In development, load from dev server
  if (process.env.NODE_ENV === 'development') {
    mainWindow.loadURL('http://localhost:5000/#/');
    mainWindow.webContents.openDevTools();
  } else {
    // In production, load from built files
    // __dirname resolves correctly both in dev and when packaged
    const indexPath = path.join(__dirname, '..', 'dist', 'index.html');
    
    console.log('[Desktop] Loading from:', indexPath);
    console.log('[Desktop] __dirname:', __dirname);
    console.log('[Desktop] File exists:', fs.existsSync(indexPath));
    
    // Load the file at root route (shows LaunchStatus for desktop)
    mainWindow.loadFile(indexPath).then(() => {
      mainWindow.webContents.executeJavaScript(`window.location.hash = '#/'`);
      console.log('[Desktop] Initialized at root route');
    });
  }

  // Detect paths immediately (these are fast and won't block)
  const steamPath = detectSteamPath();
  const dayzPath = detectDayZPath(steamPath);
  
  // Initialize Steam asynchronously to avoid blocking the main thread
  // This prevents the app from freezing during startup if Steam is slow to respond
  setImmediate(() => {
    console.log('[Steam] Starting asynchronous initialization...');
    
    // Ensure Steamworks SDK is accessible in packaged app
    ensureSteamworksSDK();
    
    initSteam();
    
    // Send updated steam availability after async init
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('steam-initialized', {
        steamAvailable: !!steam
      });
    }
  });

  console.log('[Desktop] Steam path:', steamPath);
  console.log('[Desktop] DayZ path:', dayzPath);

  // Send desktop info to renderer
  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow.webContents.send('desktop-ready', {
      isDesktop: true,
      steamPath,
      dayzPath,
      steamAvailable: !!steam
    });
  });
}

let autoSyncCompleted = false;

async function autoSyncModsToCloud() {
  if (autoSyncCompleted) {
    console.log('[AutoSync] Already synced this session, skipping');
    return;
  }

  try {
    const token = store.get('authToken');
    if (!token) {
      console.log('[AutoSync] Skipping - user not logged in');
      return;
    }

    const steamPath = store.get('steamPath') || detectSteamPath();
    if (!steamPath) {
      console.log('[AutoSync] Skipping - no Steam path detected');
      return;
    }

    autoSyncCompleted = true;

    console.log('[AutoSync] Starting automatic mod sync to cloud...');
    const installedMods = scanInstalledMods(steamPath);

    if (installedMods.length === 0) {
      console.log('[AutoSync] No installed mods found');
      return;
    }

    console.log(`[AutoSync] Found ${installedMods.length} installed mods, syncing to cloud...`);

    const modsPayload = installedMods.map(mod => ({
      workshopId: mod.workshopId,
      title: mod.name || mod.title || `Mod_${mod.workshopId}`,
      fileSize: mod.size || 0,
      lastUpdated: mod.timeUpdated ? new Date(mod.timeUpdated * 1000).toISOString() : undefined,
    }));

    const { net } = require('electron');
    const body = JSON.stringify({ mods: modsPayload });

    const request = net.request({
      method: 'POST',
      url: `${BACKEND_URL}/api/user/mods/sync`,
      session: require('electron').session.defaultSession
    });

    request.setHeader('Authorization', `Bearer ${token}`);
    request.setHeader('Content-Type', 'application/json');

    request.on('response', (response) => {
      let data = '';
      response.on('data', (chunk) => { data += chunk.toString(); });
      response.on('end', () => {
        if (response.statusCode === 200) {
          try {
            const result = JSON.parse(data);
            console.log(`[AutoSync] Successfully synced ${result.count} mods to cloud`);
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('auto-sync-complete', {
                count: result.count,
                success: true
              });
            }
          } catch (e) {
            console.error('[AutoSync] Failed to parse response:', e);
          }
        } else {
          console.error(`[AutoSync] Server returned ${response.statusCode}`);
        }
      });
    });

    request.on('error', (error) => {
      console.error('[AutoSync] Request failed:', error.message);
    });

    request.write(body);
    request.end();
  } catch (error) {
    console.error('[AutoSync] Error:', error.message);
  }
}

/**
 * Orchestration layer for launch preparation
 * Validates paths, checks mods, stages junctions, and optionally launches
 * @param {string} serverAddress - Server IP:port
 * @param {Array} requiredMods - Array of mod objects with name/workshopId
 * @param {boolean} performLaunch - Whether to actually launch the game
 * @returns {Promise<{canLaunch, error?, missingMods?, enrichedMods, stagingResult?, launchResult?}>}
 */
async function prepareLaunch(serverAddress, requiredMods, performLaunch = false) {
  try {
    console.log(`[PrepareLaunch] ${performLaunch ? 'Launch' : 'Verify'} request:`, { 
      serverAddress, 
      modCount: requiredMods?.length || 0 
    });
    
    // Step 1: Validate Steam path
    const steamPath = store.get('steamPath');
    if (!steamPath || !fs.existsSync(steamPath)) {
      return {
        canLaunch: false,
        error: steamPath 
          ? `Steam path not found: ${steamPath}. Please verify Steam is installed.`
          : 'Steam installation not found. Please configure Steam path in settings.',
        enrichedMods: requiredMods || []
      };
    }
    
    // Step 2: Query A2S if no workshop IDs (desktop can bypass Replit UDP restrictions)
    let modsToCheck = requiredMods || [];
    const hasWorkshopIds = modsToCheck.length > 0 && 
      modsToCheck.some(mod => mod.steamWorkshopId || mod.workshopId);
    
    if (!hasWorkshopIds && modsToCheck.length > 0) {
      console.log('[PrepareLaunch] No workshop IDs, querying server via A2S...');
      
      try {
        const a2sResult = await Promise.race([
          queryServerMods(serverAddress),
          new Promise((_, reject) => 
            setTimeout(() => reject(new Error('A2S timeout')), 3000)
          )
        ]);
        
        if (a2sResult.success && a2sResult.mods.length > 0) {
          console.log(`[PrepareLaunch] ✓ A2S query succeeded! Found ${a2sResult.mods.length} mods`);
          modsToCheck = a2sResult.mods;
        }
      } catch (error) {
        console.warn(`[PrepareLaunch] A2S query failed: ${error.message}`);
      }
    }
    
    // Step 3: Scan installed mods
    const installedMods = scanInstalledMods(steamPath);
    console.log(`[PrepareLaunch] Found ${installedMods.length} installed mods`);
    
    // Step 4: Check for missing mods
    const hasWorkshopIdsNow = modsToCheck.length > 0 && 
      modsToCheck.some(mod => mod.steamWorkshopId || mod.workshopId);
    
    if (hasWorkshopIdsNow) {
      const installedIds = installedMods.map(m => String(m.workshopId));
      const missing = modsToCheck.filter(mod => {
        const workshopId = String(mod.steamWorkshopId || mod.workshopId || '');
        return workshopId && !installedIds.includes(workshopId);
      });
      
      if (missing.length > 0) {
        console.log(`[PrepareLaunch] ✗ Missing ${missing.length} mods`);
        return {
          canLaunch: false,
          missingMods: missing,
          enrichedMods: modsToCheck
        };
      }
    } else if (modsToCheck.length > 0) {
      // Fuzzy name matching fallback (similarity-based)
      const SIMILARITY_THRESHOLD = 0.8;
      const calculateSimilarity = (modName, searchTerm) => {
        const normalizedMod = modName.toLowerCase();
        const normalizedSearch = searchTerm.toLowerCase();
        if (normalizedMod === normalizedSearch) return 1.0;
        if (normalizedMod.startsWith(normalizedSearch)) return 0.9;
        const modWords = normalizedMod.split(/[\s\-_]+/);
        if (modWords.some(word => word === normalizedSearch)) return 0.8;
        if (normalizedSearch.length >= 4 && normalizedMod.includes(normalizedSearch)) return 0.7;
        return 0.0;
      };
      
      const unverifiable = modsToCheck.filter(mod => {
        const bestScore = Math.max(...installedMods.map(installed => 
          calculateSimilarity(installed.name, mod.name)
        ), 0);
        return bestScore < SIMILARITY_THRESHOLD;
      });
      
      if (unverifiable.length > 0) {
        const modsList = unverifiable.map(m => `  • ${m.name}`).join('\n');
        return {
          canLaunch: false,
          error: `Cannot verify ${unverifiable.length} mod(s):\n\n${modsList}\n\nPlease install manually from Steam Workshop.`,
          missingMods: [],
          unverifiableMods: unverifiable,
          enrichedMods: modsToCheck
        };
      }
    }
    
    console.log('[PrepareLaunch] ✓ All mods verified');
    
    // Step 5: Enrich mods with workshop IDs via name matching
    const enrichedMods = modsToCheck.map(reqMod => {
      const workshopId = (reqMod.steamWorkshopId || reqMod.workshopId || '').toString();
      if (workshopId) return reqMod;
      
      if (reqMod.name) {
        const matched = matchModByName(reqMod.name, installedMods);
        if (matched) {
          return {
            ...reqMod,
            workshopId: matched.workshopId,
            steamWorkshopId: matched.workshopId
          };
        }
      }
      return reqMod;
    });
    
    // Step 6: Stage mods (create junctions)
    const dayzPath = store.get('dayzPath');
    if (!dayzPath || !fs.existsSync(dayzPath)) {
      return {
        canLaunch: false,
        error: dayzPath
          ? `DayZ path not found: ${dayzPath}. Please verify DayZ is installed.`
          : 'DayZ path not configured. Please configure in settings.',
        enrichedMods
      };
    }
    
    const stagingResult = await prepareModStaging(steamPath, dayzPath, enrichedMods);
    
    if (!stagingResult.success) {
      const failureDetails = stagingResult.failures
        .map(f => `  • ${f.mod}: ${f.error}`)
        .join('\n');
      
      return {
        canLaunch: false,
        error: `Failed to stage ${stagingResult.failures.length} mods:\n${failureDetails}\n\nPlease ensure:\n1. Mods installed via Steam Workshop\n2. Write permissions to DayZ directory\n3. Antivirus not blocking junction creation`,
        enrichedMods,
        stagingResult
      };
    }
    
    console.log(`[PrepareLaunch] ✓ Staged ${stagingResult.stagedMods.length}/${enrichedMods.length} mods`);
    
    // Step 7: If performLaunch is true, actually launch the game
    if (performLaunch) {
      console.log('[PrepareLaunch] Launching game...');
      const launchResult = await launchDayZ(serverAddress, enrichedMods);
      
      if (!launchResult.success) {
        return {
          canLaunch: false,
          error: launchResult.error,
          enrichedMods,
          stagingResult,
          launchResult
        };
      }
      
      return {
        canLaunch: true,
        enrichedMods,
        stagingResult,
        launchResult
      };
    }
    
    // Verification mode - return staging results without launching
    return {
      canLaunch: true,
      enrichedMods,
      stagingResult
    };
    
  } catch (error) {
    console.error('[PrepareLaunch] Unexpected error:', error);
    return {
      canLaunch: false,
      error: error.message || 'Unexpected error during launch preparation',
      enrichedMods: requiredMods || []
    };
  }
}

// IPC Handlers
// CRITICAL: Get or generate sessionId for backend sync
// This ensures desktop and web use the same sessionId
ipcMain.handle('get-session-id', async () => {
  let sessionId = store.get('sessionId');
  if (!sessionId) {
    // Generate new sessionId (same format as web: nanoid)
    const { nanoid } = require('nanoid');
    sessionId = nanoid();
    store.set('sessionId', sessionId);
    console.log('[Desktop] Generated new sessionId:', sessionId);
  } else {
    console.log('[Desktop] Retrieved existing sessionId:', sessionId);
  }
  return sessionId;
});

// Save sessionId to electron-store (called from renderer)
ipcMain.handle('save-session-id', async (event, sessionId) => {
  store.set('sessionId', sessionId);
  console.log('[Desktop] Saved sessionId to electron-store:', sessionId);
  return { success: true };
});

ipcMain.handle('get-installed-mods', async () => {
  const steamPath = store.get('steamPath');
  return scanInstalledMods(steamPath);
});

ipcMain.handle('verify-launch-ready', async (event, { serverAddress, requiredMods }) => {
  console.log('[Verify] Received verification request');
  const result = await prepareLaunch(serverAddress, requiredMods, false);
  console.log('[Verify] Verification result:', { canLaunch: result.canLaunch, hasError: !!result.error });
  return result;
});

ipcMain.handle('launch-server', async (event, { serverAddress, requiredMods }) => {
  console.log('[Launch] Received launch request:', { serverAddress, modCount: requiredMods?.length || 0 });
  
  // Call prepareLaunch with performLaunch=true
  const result = await prepareLaunch(serverAddress, requiredMods, true);
  
  // On successful launch, save to recent servers and record mod usage
  if (result.canLaunch && result.launchResult?.success) {
    console.log('[Launch] Saving to recent servers...');
    const latestJoined = store.get('latestJoined', []);
    const [ip, port] = serverAddress.split(':');
    latestJoined.unshift({
      joined: new Date().toISOString(),
      endpoint: { ip, port: parseInt(port) }
    });
    store.set('latestJoined', latestJoined.slice(0, 50));
    
    // Record mod usage metadata for mods management
    recordModUsageMetadata(serverAddress, result.enrichedMods);
    
    // Sync to browser's recent list (non-blocking, uses session cookie)
    syncRecentServerToBrowser(serverAddress).catch(err => {
      console.warn('[Launch] Failed to sync recent server to browser:', err.message);
    });
    
    console.log('[Launch] ========== LAUNCH SUCCESSFUL ==========');
  } else {
    console.log('[Launch] ✗ Launch failed or blocked:', result.error || 'Missing mods');
  }
  
  // Return prepareLaunch result verbatim for consistent renderer payload
  return result;
});

ipcMain.handle('launch-game', async (event, { serverAddress, requiredMods }) => {
  console.log('[Launch] Received launch-game request:', { serverAddress, modCount: requiredMods?.length || 0 });
  const result = await prepareLaunch(serverAddress, requiredMods, true);
  
  if (result.canLaunch && result.launchResult?.success) {
    console.log('[Launch] launch-game: Saving to recent servers...');
    const latestJoined = store.get('latestJoined', []);
    const [ip, port] = serverAddress.split(':');
    latestJoined.unshift({
      joined: new Date().toISOString(),
      endpoint: { ip, port: parseInt(port) }
    });
    store.set('latestJoined', latestJoined.slice(0, 50));
    
    recordModUsageMetadata(serverAddress, result.enrichedMods);
    
    syncRecentServerToBrowser(serverAddress).catch(err => {
      console.warn('[Launch] Failed to sync recent server to browser:', err.message);
    });
  }
  
  return result;
});

ipcMain.handle('close-app', () => {
  console.log('[App] Close requested via IPC');
  app.quit();
});

ipcMain.handle('subscribe-to-mods', async (event, { modIds }) => {
  try {
    let steamClient = ensureSteamworks();
    
    if (!steamClient) {
      console.log('[Steam] Steamworks not ready, waiting up to 5 seconds for async init...');
      await new Promise(r => setTimeout(r, 3000));
      steamClient = ensureSteamworks();
      if (!steamClient) {
        await new Promise(r => setTimeout(r, 2000));
        steamClient = ensureSteamworks();
      }
    }
    
    if (!steamClient) {
      return { 
        success: false, 
        error: 'Mod downloads require the Steamworks SDK. Please ensure Steam is running and you own DayZ, then restart the launcher.' 
      };
    }
    
    const results = [];
    for (const modId of modIds) {
      try {
        const fileId = BigInt(modId);
        await steam.workshop.subscribeItem(fileId);
        
        // Try to download immediately with high priority
        try {
          steam.workshop.downloadItem(fileId, true);
        } catch (downloadError) {
          console.warn('[Steam] Download trigger failed for mod', modId, ':', downloadError.message);
        }
        
        console.log('[Steam] Subscribed to mod:', modId);
        results.push({ modId, success: true });
      } catch (error) {
        console.error('[Steam] Failed to subscribe to mod', modId, ':', error);
        results.push({ modId, success: false, error: error.message });
      }
    }
    
    return { success: true, results };
  } catch (error) {
    console.error('[Steam] Subscribe error:', error);
    return { success: false, error: error.message };
  }
});

// Get download progress for multiple mods
ipcMain.handle('get-mods-download-progress', async (event, { modIds }) => {
  try {
    const steam = ensureSteamworks();
    
    if (!steam) {
      return { success: false, error: 'Steamworks SDK not available' };
    }
    
    const progress = {};
    
    for (const modId of modIds) {
      try {
        const fileId = BigInt(modId);
        const itemState = steam.workshop.getItemState(fileId);
        
        // Item state flags (bitwise) - imported from steamworks-ffi-node types
        const k_EItemStateNone = 0;
        const k_EItemStateSubscribed = 1;
        const k_EItemStateLegacyItem = 2;
        const k_EItemStateInstalled = 4;
        const k_EItemStateNeedsUpdate = 8;
        const k_EItemStateDownloading = 16;
        const k_EItemStateDownloadPending = 32;
        
        const isSubscribed = (itemState & k_EItemStateSubscribed) !== 0;
        const isInstalled = (itemState & k_EItemStateInstalled) !== 0;
        const isDownloading = (itemState & k_EItemStateDownloading) !== 0;
        const isDownloadPending = (itemState & k_EItemStateDownloadPending) !== 0;
        const needsUpdate = (itemState & k_EItemStateNeedsUpdate) !== 0;
        
        let downloadInfo = null;
        
        // Get download progress if downloading
        if (isDownloading || needsUpdate) {
          try {
            const info = steam.workshop.getItemDownloadInfo(fileId);
            if (info) {
              downloadInfo = {
                bytesDownloaded: Number(info.bytesDownloaded) || 0,
                bytesTotal: Number(info.bytesTotal) || 0,
                progress: info.percentComplete || 0
              };
            }
          } catch (err) {
            console.warn('[Steam] Failed to get download info for mod', modId, ':', err.message);
          }
        }
        
        // Get install info if installed
        let installInfo = null;
        if (isInstalled) {
          try {
            const info = steam.workshop.getItemInstallInfo(fileId);
            if (info) {
              installInfo = {
                sizeOnDisk: Number(info.sizeOnDisk) || 0,
                folder: info.folder || '',
                timestamp: info.timestamp || 0
              };
            }
          } catch (err) {
            console.warn('[Steam] Failed to get install info for mod', modId, ':', err.message);
          }
        }
        
        progress[modId] = {
          modId,
          isSubscribed,
          isInstalled,
          isDownloading,
          isDownloadPending,
          needsUpdate,
          downloadInfo,
          installInfo,
          state: isInstalled ? 'installed' : 
                 isDownloading ? 'downloading' : 
                 isDownloadPending ? 'pending' : 
                 isSubscribed ? 'subscribed' : 'none'
        };
      } catch (error) {
        console.error('[Steam] Failed to get state for mod', modId, ':', error);
        progress[modId] = {
          modId,
          error: error.message,
          state: 'error'
        };
      }
    }
    
    return { success: true, progress };
  } catch (error) {
    console.error('[Steam] Get download progress error:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('get-subscribed-mods', async () => {
  const steamPath = store.get('steamPath');
  return await getSubscribedModsWithDetails(steamPath);
});

ipcMain.handle('refresh-single-mod', async (event, { workshopId }) => {
  const steamPath = store.get('steamPath');
  return await refreshSingleMod(steamPath, workshopId);
});

ipcMain.handle('unsubscribe-from-mod', async (event, { workshopId }) => {
  try {
    const steam = ensureSteamworks();
    
    if (!steam) {
      return { success: false, error: 'Steamworks SDK not available' };
    }
    
    await steam.workshop.unsubscribeItem(BigInt(workshopId));
    console.log('[Steam] Unsubscribed from mod:', workshopId);
    return { success: true };
  } catch (error) {
    console.error('[Steam] Unsubscribe error:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('open-mod-in-workshop', async (event, { workshopId }) => {
  const url = `steam://url/CommunityFilePage/${workshopId}`;
  shell.openExternal(url);
  return { success: true };
});

ipcMain.handle('open-mods-in-steam', async (event, workshopIds) => {
  console.log(`[Steam] Opening ${workshopIds.length} mods in Steam Workshop...`);
  
  // Validate workshop IDs
  if (!workshopIds || workshopIds.length === 0) {
    return { success: false, error: 'No workshop IDs provided' };
  }
  
  // Check if Steam is installed
  const steamPath = store.get('steamPath');
  if (!steamPath || !fs.existsSync(steamPath)) {
    console.error('[Steam] Steam installation not found');
    return { 
      success: false, 
      error: 'Steam not found. Please install Steam or configure the Steam path in settings.',
      opened: 0,
      total: workshopIds.length,
      failed: workshopIds.map(id => ({ workshopId: id, error: 'Steam not installed' }))
    };
  }
  
  // Check if steam.exe exists
  const steamExe = path.join(steamPath, 'steam.exe');
  if (!fs.existsSync(steamExe)) {
    console.error('[Steam] steam.exe not found at:', steamExe);
    return { 
      success: false, 
      error: 'Steam executable not found. Please verify Steam installation.',
      opened: 0,
      total: workshopIds.length,
      failed: workshopIds.map(id => ({ workshopId: id, error: 'steam.exe not found' }))
    };
  }
  
  console.log(`[Steam] Steam installation verified at: ${steamPath}`);
  
  const successfulOpens = [];
  const failedOpens = [];
  
  // Open each mod sequentially with await
  for (let i = 0; i < workshopIds.length; i++) {
    const workshopId = workshopIds[i];
    const url = `steam://url/CommunityFilePage/${workshopId}`;
    
    try {
      await shell.openExternal(url);
      console.log(`[Steam] ✓ Opened mod ${i + 1}/${workshopIds.length}: ${workshopId}`);
      successfulOpens.push(workshopId);
      
      // Add delay between opens to prevent overwhelming Steam
      if (i < workshopIds.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    } catch (error) {
      console.error(`[Steam] ✗ Failed to open mod ${workshopId}:`, error.message);
      failedOpens.push({ workshopId, error: error.message });
    }
  }
  
  return { 
    success: failedOpens.length === 0,
    opened: successfulOpens.length,
    total: workshopIds.length,
    failed: failedOpens
  };
});

ipcMain.handle('delete-mod-files', async (event, { workshopId }) => {
  const steamPath = store.get('steamPath');
  const modPath = path.join(steamPath, 'steamapps', 'workshop', 'content', '221100', workshopId);
  
  try {
    if (fs.existsSync(modPath)) {
      fs.rmSync(modPath, { recursive: true, force: true });
      console.log('[Mods] Deleted mod files:', workshopId);
      return { success: true };
    } else {
      return { success: false, error: 'Mod not found' };
    }
  } catch (error) {
    console.error('[Mods] Delete error:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('get-settings', async () => {
  return store.store;
});

ipcMain.handle('save-settings', async (event, settings) => {
  Object.keys(settings).forEach(key => {
    store.set(key, settings[key]);
  });
  return { success: true };
});

// Favorites & Watchlist IPC handlers
ipcMain.handle('get-favorites', async () => {
  const favorites = store.get('favorites', []);
  const latestJoined = store.get('latestJoined', []);
  const watchlist = store.get('watchlist', []);
  
  // Convert latestJoined objects to strings for frontend compatibility
  // latestJoined format: [{ joined: ISO timestamp, endpoint: { ip, port } }]
  // Frontend expects: ["ip:port", ...]
  const recentStrings = latestJoined.map(entry => {
    if (typeof entry === 'string') return entry; // Already a string
    if (entry.endpoint && entry.endpoint.ip && entry.endpoint.port) {
      return `${entry.endpoint.ip}:${entry.endpoint.port}`;
    }
    return null;
  }).filter(Boolean);
  
  return {
    favorites,
    recent: recentStrings,
    watchlist
  };
});

ipcMain.handle('save-favorites', async (event, data) => {
  if (data.favorites !== undefined) {
    store.set('favorites', data.favorites);
  }
  if (data.recent !== undefined) {
    // Frontend sends strings ["ip:port"], convert to object format for metadata retention
    // Keep the object format: { joined: ISO timestamp, endpoint: { ip, port } }
    const existingRecent = store.get('latestJoined', []);
    const updatedRecent = data.recent.map(serverAddress => {
      // Check if we already have this server with timestamp
      const existing = existingRecent.find(entry => {
        if (typeof entry === 'string') return entry === serverAddress;
        if (entry.endpoint) {
          const entryAddress = `${entry.endpoint.ip}:${entry.endpoint.port}`;
          return entryAddress === serverAddress;
        }
        return false;
      });
      
      if (existing && typeof existing !== 'string') {
        // Preserve existing entry with timestamp
        return existing;
      }
      
      // Create new entry
      const [ip, port] = serverAddress.split(':');
      return {
        joined: new Date().toISOString(),
        endpoint: { ip, port: parseInt(port) || 2302 }
      };
    });
    
    store.set('latestJoined', updatedRecent);
  }
  if (data.watchlist !== undefined) {
    store.set('watchlist', data.watchlist);
  }
  return { success: true };
});

// Auth IPC handlers
ipcMain.handle('get-auth-token', async () => {
  return store.get('authToken');
});

ipcMain.handle('get-auth-user', async () => {
  return store.get('authUser');
});

ipcMain.handle('open-login', async () => {
  try {
    // Start local callback server first
    console.log('[Auth] Starting callback server...');
    const port = await startCallbackServer();
    
    // Open browser with localhost callback URL
    const redirectUri = `http://localhost:${port}/callback`;
    const loginUrl = `${BACKEND_URL}/api/login?redirect_uri=${encodeURIComponent(redirectUri)}`;
    
    console.log('[Auth] Opening browser for login...');
    console.log('[Auth] Redirect URI:', redirectUri);
    
    shell.openExternal(loginUrl);
    
    return { success: true, port };
  } catch (error) {
    console.error('[Auth] Failed to start callback server:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('logout', async () => {
  try {
    const { session, net } = require('electron');
    const cookieUrl = BACKEND_URL.startsWith('https') ? BACKEND_URL : 'http://localhost:5000';
    
    // Call backend logout endpoint to invalidate session
    const request = net.request({
      method: 'GET',
      url: `${BACKEND_URL}/api/logout`,
      session: session.defaultSession
    });
    
    request.on('response', () => {
      // Response handled, we don't need to process it
    });
    
    request.on('error', (error) => {
      console.error('[Auth] Logout error:', error);
    });
    
    request.end();
    
    // Remove cookie from Electron session
    await session.defaultSession.cookies.remove(cookieUrl, 'connect.sid');
    
    // Clear local storage
    store.delete('authToken');
    store.delete('authUser');
    
    return { success: true };
  } catch (error) {
    console.error('[Auth] Logout error:', error);
    return { success: false, error: error.message };
  }
});

// Steam IPC handlers for auto-login
ipcMain.handle('get-steam-id', async () => {
  try {
    const steam = ensureSteamworks();
    
    if (!steam) {
      return { success: false, error: 'Steamworks SDK not available' };
    }
    
    const steamId = steam.localplayer.getSteamId();
    const steamName = steam.localplayer.getName();
    
    console.log('[Steam] Retrieved Steam ID:', steamId.steamId64, 'Name:', steamName);
    
    return {
      success: true,
      steamId: steamId.steamId64,
      steamName: steamName
    };
  } catch (error) {
    console.error('[Steam] Error getting Steam ID:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('validate-session', async () => {
  try {
    const { net } = require('electron');
    
    console.log('[Session] Validating existing session cookie');
    
    return new Promise((resolve) => {
      const request = net.request({
        method: 'GET',
        url: `${BACKEND_URL}/api/auth/validate`,
        session: require('electron').session.defaultSession
      });
      
      request.on('response', (response) => {
        let data = '';
        
        response.on('data', (chunk) => {
          data += chunk.toString();
        });
        
        response.on('end', () => {
          if (response.statusCode === 200) {
            try {
              const result = JSON.parse(data);
              
              if (result.success && result.user) {
                store.set('authUser', result.user);
                console.log('[Session] Valid session! User:', result.user.email);
                setTimeout(() => autoSyncModsToCloud(), 3000);
                resolve({ success: true, user: result.user });
              } else {
                // Clear stale auth data
                store.delete('authToken');
                store.delete('authUser');
                console.log('[Session] Session invalid, cleared auth data');
                resolve({ success: false, error: 'Session invalid' });
              }
            } catch (e) {
              // Clear stale auth data
              store.delete('authToken');
              store.delete('authUser');
              console.log('[Session] Invalid response, cleared auth data');
              resolve({ success: false, error: 'Invalid response' });
            }
          } else {
            // Clear stale auth data on non-200 response
            store.delete('authToken');
            store.delete('authUser');
            console.log('[Session] Session validation failed, cleared auth data. Status:', response.statusCode);
            resolve({ success: false, error: 'Session expired or invalid' });
          }
        });
      });
      
      request.on('error', (error) => {
        console.error('[Session] Validation error:', error);
        resolve({ success: false, error: error.message });
      });
      
      request.end();
    });
  } catch (error) {
    console.error('[Session] Validation error:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('link-steam-account', async () => {
  try {
    const steam = ensureSteamworks();
    
    if (!steam) {
      return { success: false, error: 'Steamworks SDK not available' };
    }
    
    const { net } = require('electron');
    const steamId = steam.localplayer.getSteamId();
    
    console.log('[Steam Link] Linking Steam ID to account:', steamId.steamId64);
    
    return new Promise((resolve) => {
      const request = net.request({
        method: 'POST',
        url: `${BACKEND_URL}/api/auth/link-steam`,
        session: require('electron').session.defaultSession
      });
      
      request.setHeader('Content-Type', 'application/json');
      
      request.on('response', (response) => {
        let data = '';
        
        response.on('data', (chunk) => {
          data += chunk.toString();
        });
        
        response.on('end', () => {
          if (response.statusCode === 200) {
            try {
              const result = JSON.parse(data);
              console.log('[Steam Link] Success!');
              resolve({ success: true, user: result.user });
            } catch (e) {
              resolve({ success: false, error: 'Invalid response' });
            }
          } else {
            resolve({ success: false, error: 'Failed to link Steam account' });
          }
        });
      });
      
      request.on('error', (error) => {
        console.error('[Steam Link] Error:', error);
        resolve({ success: false, error: error.message });
      });
      
      request.write(JSON.stringify({ 
        steamId: steamId.steamId64,
        steamName: steam.localplayer.getName()
      }));
      request.end();
    });
  } catch (error) {
    console.error('[Steam Link] Error:', error);
    return { success: false, error: error.message };
  }
});

// Ping a single server and return latency in milliseconds
ipcMain.handle('ping-server', async (event, { serverAddress }) => {
  try {
    const startTime = Date.now();
    const [ip, port] = serverAddress.split(':');
    
    await queryGameServerInfo(`${ip}:${parseInt(port)}`, 1, 3000);
    
    const ping = Date.now() - startTime;
    console.log(`[Ping] ${serverAddress} → ${ping}ms`);
    
    return { success: true, ping };
  } catch (error) {
    console.warn(`[Ping] Failed to ping ${serverAddress}:`, error.message);
    return { success: false, ping: null, error: error.message };
  }
});

// Batch ping multiple servers with concurrency limit
ipcMain.handle('ping-servers', async (event, { serverAddresses }) => {
  try {
    const results = {};
    const CONCURRENT_PINGS = 5; // Limit concurrent pings to avoid overwhelming network
    
    console.log(`[Ping] Pinging ${serverAddresses.length} servers (max ${CONCURRENT_PINGS} concurrent)...`);
    
    // Process servers in batches
    for (let i = 0; i < serverAddresses.length; i += CONCURRENT_PINGS) {
      const batch = serverAddresses.slice(i, i + CONCURRENT_PINGS);
      
      const batchPromises = batch.map(async (address) => {
        try {
          const startTime = Date.now();
          const [ip, port] = address.split(':');
          
          await queryGameServerInfo(`${ip}:${parseInt(port)}`, 1, 3000);
          
          const ping = Date.now() - startTime;
          results[address] = { success: true, ping };
        } catch (error) {
          results[address] = { success: false, ping: null, error: error.message };
        }
      });
      
      await Promise.all(batchPromises);
    }
    
    const successful = Object.values(results).filter(r => r.success).length;
    console.log(`[Ping] Batch complete: ${successful}/${serverAddresses.length} successful`);
    
    return { success: true, results };
  } catch (error) {
    console.error('[Ping] Batch ping error:', error);
    return { success: false, error: error.message };
  }
});

// MODS MANAGEMENT HELPER FUNCTIONS
// Record mod usage metadata when joining a server
function recordModUsageMetadata(serverAddress, mods) {
  try {
    const modUsage = store.get('modUsage', {});
    const timestamp = new Date().toISOString();
    
    for (const mod of mods) {
      const workshopId = (mod.steamWorkshopId || mod.workshopId)?.toString();
      if (workshopId) {
        if (!modUsage[workshopId]) {
          modUsage[workshopId] = {
            lastUsed: timestamp,
            usageSources: [serverAddress]
          };
        } else {
          modUsage[workshopId].lastUsed = timestamp;
          if (!modUsage[workshopId].usageSources.includes(serverAddress)) {
            modUsage[workshopId].usageSources.push(serverAddress);
          }
        }
      }
    }
    store.set('modUsage', modUsage);
    console.log(`[ModUsage] Recorded usage for ${mods.length} mods on server ${serverAddress}`);
  } catch (error) {
    console.error('[ModUsage] Failed to record mod usage:', error);
  }
}

async function syncRecentServerToBrowser(serverAddress) {
  return new Promise(async (resolve, reject) => {
    try {
      const { net, session } = require('electron');
      
      // Verify session cookie exists before attempting sync
      const cookieUrl = BACKEND_URL.startsWith('https') ? BACKEND_URL : 'http://localhost:5000';
      
      // Check for both cookie names (connect.sid for dev, __Host-connect.sid for production)
      let cookies = await session.defaultSession.cookies.get({ url: cookieUrl, name: 'connect.sid' });
      if (cookies.length === 0) {
        cookies = await session.defaultSession.cookies.get({ url: cookieUrl, name: '__Host-connect.sid' });
      }
      
      if (cookies.length === 0) {
        console.log('[BrowserSync] Skipping sync - user not authenticated (no session cookie found)');
        return resolve(); // Skip silently if not authenticated
      }
      
      console.log('[BrowserSync] Found session cookie, proceeding with sync');
      
      console.log(`[BrowserSync] Syncing recent server to browser: ${serverAddress}`);
      
      const postData = JSON.stringify({ serverAddress });
      const request = net.request({
        method: 'POST',
        url: `${BACKEND_URL}/api/preferences/add-recent`,
        useSessionCookies: true
      });
      
      request.setHeader('Content-Type', 'application/json');
      
      request.on('response', (response) => {
        let data = '';
        response.on('data', (chunk) => {
          data += chunk.toString();
        });
        
        response.on('end', () => {
          if (response.statusCode === 200) {
            console.log('[BrowserSync] ✓ Recent server synced to browser');
            resolve();
          } else if (response.statusCode === 401) {
            console.log('[BrowserSync] Authentication expired, skipping sync');
            resolve(); // Don't fail the launch if auth expired
          } else {
            console.warn(`[BrowserSync] ✗ Failed with status ${response.statusCode}: ${data}`);
            reject(new Error(`HTTP ${response.statusCode}`));
          }
        });
      });
      
      request.on('error', (err) => {
        console.error('[BrowserSync] Request error:', err);
        reject(err);
      });
      
      request.write(postData);
      request.end();
    } catch (error) {
      console.error('[BrowserSync] Setup error:', error);
      reject(error);
    }
  });
}

// MODS MANAGEMENT IPC HANDLERS
// Get installed mods with enriched metadata (size, last used, usage stats)
ipcMain.handle('get-mods-with-metadata', async () => {
  try {
    const steamPath = store.get('steamPath');
    const installedMods = scanInstalledMods(steamPath);
    const modUsage = store.get('modUsage', {});
    
    // Enrich installed mods with usage metadata
    const enrichedMods = installedMods.map(mod => {
      const usage = modUsage[mod.workshopId] || {};
      return {
        ...mod,
        lastUsed: usage.lastUsed || null,
        usageSources: usage.usageSources || [],
        usedByServers: (usage.usageSources || []).length
      };
    });
    
    // Calculate total disk usage
    const totalSize = enrichedMods.reduce((sum, mod) => sum + (mod.size || 0), 0);
    const totalMods = enrichedMods.length;
    
    return {
      success: true,
      mods: enrichedMods,
      totalSize,
      totalMods
    };
  } catch (error) {
    console.error('[Mods] Get mods with metadata error:', error);
    return { success: false, error: error.message };
  }
});

// Get unused mods (not required by any favorited or recent servers)
ipcMain.handle('get-unused-mods', async () => {
  try {
    const steamPath = store.get('steamPath');
    const installedMods = scanInstalledMods(steamPath);
    const modUsage = store.get('modUsage', {});
    const favorites = store.get('favorites', []);
    const latestJoined = store.get('latestJoined', []);
    
    // Helper to normalize server address from various formats
    const normalizeServerAddress = (entry) => {
      // Plain string: "ip:port"
      if (typeof entry === 'string') {
        return entry;
      }
      // Object with serverAddress field (legacy)
      if (entry.serverAddress) {
        return entry.serverAddress;
      }
      // Object with endpoint: {ip, port}
      if (entry.endpoint && entry.endpoint.ip && entry.endpoint.port) {
        return `${entry.endpoint.ip}:${entry.endpoint.port}`;
      }
      return null;
    };
    
    // Build set of active server addresses (favorites + recent)
    const activeServers = new Set();
    
    // Add favorites (normalize from various formats)
    favorites.forEach(server => {
      const address = normalizeServerAddress(server);
      if (address) activeServers.add(address);
    });
    
    // Add recent servers (normalize format)
    latestJoined.forEach(entry => {
      const address = normalizeServerAddress(entry);
      if (address) activeServers.add(address);
    });
    
    console.log(`[Mods] Checking against ${activeServers.size} active servers (${favorites.length} favorites + ${latestJoined.length} recent)`);
    
    // Filter mods not used by any active server
    const unusedMods = installedMods.filter(mod => {
      const usage = modUsage[mod.workshopId];
      
      // No usage data = unused
      if (!usage || !usage.usageSources || usage.usageSources.length === 0) {
        return true;
      }
      
      // Check if any usage source matches an active server
      const usedByActiveServer = usage.usageSources.some(server => activeServers.has(server));
      return !usedByActiveServer;
    });
    
    // Calculate potential disk space savings
    const reclaimableSpace = unusedMods.reduce((sum, mod) => sum + (mod.size || 0), 0);
    
    console.log(`[Mods] Found ${unusedMods.length} unused mods (${reclaimableSpace} bytes reclaimable)`);
    
    return {
      success: true,
      unusedMods: unusedMods.map(mod => ({
        ...mod,
        lastUsed: modUsage[mod.workshopId]?.lastUsed || null,
        usageSources: modUsage[mod.workshopId]?.usageSources || []
      })),
      reclaimableSpace,
      unusedCount: unusedMods.length,
      activeServerCount: activeServers.size
    };
  } catch (error) {
    console.error('[Mods] Get unused mods error:', error);
    return { success: false, error: error.message };
  }
});

// Bulk unsubscribe from multiple mods
ipcMain.handle('unsubscribe-from-mods-bulk', async (event, { workshopIds, deleteFiles = false }) => {
  try {
    const steam = ensureSteamworks();
    
    if (!steam) {
      return { success: false, error: 'Steamworks SDK not available', results: [] };
    }
    
    console.log(`[Mods] Bulk unsubscribing from ${workshopIds.length} mods...`);
    const results = [];
    const steamPath = store.get('steamPath');
    
    for (const workshopId of workshopIds) {
      try {
        // Unsubscribe via Steamworks
        await steam.workshop.unsubscribeItem(BigInt(workshopId));
        console.log(`[Mods] ✓ Unsubscribed: ${workshopId}`);
        
        // Optionally delete local files
        if (deleteFiles && steamPath) {
          const libraries = parseLibraryFolders(steamPath);
          for (const library of libraries) {
            const modPath = path.join(library, 'steamapps', 'workshop', 'content', '221100', workshopId);
            if (fs.existsSync(modPath)) {
              fs.rmSync(modPath, { recursive: true, force: true });
              console.log(`[Mods] ✓ Deleted files: ${workshopId}`);
              break;
            }
          }
        }
        
        // Remove from modUsage tracking
        const modUsage = store.get('modUsage', {});
        delete modUsage[workshopId];
        store.set('modUsage', modUsage);
        
        results.push({ workshopId, success: true });
      } catch (error) {
        console.error(`[Mods] ✗ Failed to unsubscribe ${workshopId}:`, error);
        results.push({ workshopId, success: false, error: error.message });
      }
    }
    
    const successful = results.filter(r => r.success).length;
    console.log(`[Mods] Bulk unsubscribe complete: ${successful}/${workshopIds.length} successful`);
    
    return { success: true, results, successful, total: workshopIds.length };
  } catch (error) {
    console.error('[Mods] Bulk unsubscribe error:', error);
    return { success: false, error: error.message, results: [] };
  }
});

// Handle join server request with A2S query and mod comparison
async function handleJoinServerRequest(url) {
  console.log('[Join Request] ========== STARTING JOIN SERVER ==========');
  
  try {
    // Parse URL params
    const urlObj = new URL(url);
    const serverAddress = urlObj.searchParams.get('server');
    const modsParam = urlObj.searchParams.get('mods');
    const serverName = urlObj.searchParams.get('name') || serverAddress;
    
    if (!serverAddress) {
      console.error('[Join Request] No server address provided in URL');
      mainWindow.webContents.send('deep-link-join-error', {
        error: 'No server address provided'
      });
      return;
    }
    
    console.log('[Join Request] Server:', serverAddress);
    console.log('[Join Request] Name:', serverName);
    console.log('[Join Request] Mods param from URL:', modsParam);
    
    // Bring window to front
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    
    // STEP 1a: Query A2S for server info (players, map, version, etc.)
    console.log('[Join Request] Querying server via A2S for server info...');
    const infoResult = await queryServerInfo(serverAddress);
    
    // Always use infoResult.info (contains structured data with nulls on failure)
    const serverInfo = infoResult.info;
    
    if (infoResult.success) {
      console.log(`[Join Request] ✓ A2S server info query successful`);
    } else {
      console.warn('[Join Request] A2S server info query failed:', infoResult.error);
      console.warn('[Join Request] Using empty server info structure with null fields');
    }
    
    // STEP 1b: Query A2S for fresh mod list (authoritative source)
    console.log('[Join Request] Querying server via A2S for mod list...');
    const a2sResult = await queryServerMods(serverAddress);
    
    let requiredMods = [];
    let a2sSuccess = false;
    let fallbackUsed = false;
    
    if (a2sResult.success && a2sResult.mods.length > 0) {
      console.log(`[Join Request] ✓ A2S query successful: ${a2sResult.mods.length} mods`);
      requiredMods = a2sResult.mods;
      a2sSuccess = true;
    } else {
      console.warn('[Join Request] A2S query failed or returned no mods, falling back to URL params');
      console.warn('[Join Request] modsParam value:', modsParam);
      
      // Fallback to URL mods if A2S fails
      const modIds = modsParam ? modsParam.split(',').filter(id => id.trim() && !isNaN(parseInt(id))) : [];
      console.log('[Join Request] Parsed mod IDs from URL:', modIds);
      
      requiredMods = modIds.map(id => ({
        name: `Workshop Item ${id}`,
        steamWorkshopId: parseInt(id)
      }));
      
      fallbackUsed = true;
      console.log(`[Join Request] Using ${requiredMods.length} mods from URL params`);

      if (requiredMods.length > 0) {
        console.log('[Join Request] Resolving mod names from Steam Workshop API...');
        try {
          const workshopDetails = await fetchWorkshopModDetails(modIds);
          console.log(`[Join Request] Resolved ${workshopDetails.length} mod names from Steam API`);
          for (const mod of requiredMods) {
            const detail = workshopDetails.find(d => d.publishedfileid === mod.steamWorkshopId.toString());
            if (detail && detail.title) {
              mod.name = detail.title;
            }
          }
        } catch (err) {
          console.warn('[Join Request] Failed to resolve mod names from Steam API:', err.message);
        }
      }
    }
    
    // STEP 2: Scan installed mods (with caching)
    console.log('[Join Request] Scanning installed mods...');
    const steamPath = store.get('steamPath') || detectSteamPath();
    
    if (!steamPath) {
      console.error('[Join Request] Steam path not configured');
      mainWindow.webContents.send('deep-link-join-error', {
        error: 'Steam path not configured. Please configure Steam in settings.'
      });
      return;
    }
    
    // Check cache first (5 minute TTL)
    const now = Date.now();
    let installedMods = [];
    
    if (installedModsCache.mods && installedModsCache.timestamp && 
        (now - installedModsCache.timestamp) < installedModsCache.CACHE_TTL_MS) {
      console.log('[Join Request] Using cached mod scan');
      installedMods = installedModsCache.mods;
    } else {
      console.log('[Join Request] Running fresh mod scan (cache expired or empty)');
      installedMods = scanInstalledMods(steamPath);
      
      // Update cache
      installedModsCache.mods = installedMods;
      installedModsCache.timestamp = now;
    }
    
    console.log(`[Join Request] Found ${installedMods.length} installed mods`);
    
    // STEP 3: Compare and find missing mods (simple ID-based set difference)
    const installedIdSet = new Set(installedMods.map(m => m.workshopId));
    const missingMods = requiredMods.filter(mod => {
      const id = mod.steamWorkshopId?.toString();
      return id && !installedIdSet.has(id);
    });
    
    console.log(`[Join Request] Missing ${missingMods.length} mods`);
    if (missingMods.length > 0) {
      console.log('[Join Request] Missing mods:', missingMods.map(m => `${m.name} (${m.steamWorkshopId})`));
      
      // Fetch file sizes for missing mods from backend API
      console.log('[Join Request] Fetching file sizes for missing mods from backend...');
      console.log('[Join Request] Workshop IDs to fetch:', missingMods.map(m => m.steamWorkshopId));
      console.log('[Join Request] Backend URL:', BACKEND_URL);
      
      try {
        const workshopIds = missingMods.map(m => m.steamWorkshopId.toString());
        
        // Use backend API endpoint instead of direct Steam API call
        const { net } = require('electron');
        const request = net.request({
          method: 'POST',
          url: `${BACKEND_URL}/api/workshop/mods`
        });
        
        request.setHeader('Content-Type', 'application/json');
        
        const response = await new Promise((resolve, reject) => {
          let data = '';
          
          request.on('response', (res) => {
            console.log('[Join Request] Backend response status:', res.statusCode);
            
            res.on('data', (chunk) => {
              data += chunk.toString();
            });
            
            res.on('end', () => {
              console.log('[Join Request] Backend response data:', data);
              try {
                const parsed = JSON.parse(data);
                resolve(parsed);
              } catch (error) {
                console.error('[Join Request] Failed to parse JSON:', error);
                console.error('[Join Request] Raw data:', data);
                reject(error);
              }
            });
          });
          
          request.on('error', (error) => {
            console.error('[Join Request] HTTP request error:', error);
            reject(error);
          });
          
          const payload = JSON.stringify({ workshopIds });
          console.log('[Join Request] Sending payload:', payload);
          request.write(payload);
          request.end();
        });
        
        console.log('[Join Request] Received mod details from backend:', response.length || 0, 'mods');
        console.log('[Join Request] Response data:', JSON.stringify(response, null, 2));
        
        for (let i = 0; i < missingMods.length; i++) {
          const detail = response.find(d => d.workshopId === missingMods[i].steamWorkshopId.toString());
          
          if (detail) {
            if (detail.fileSize) {
              missingMods[i].sizeBytes = detail.fileSize;
            }
            if (detail.title && missingMods[i].name.startsWith('Workshop Item ')) {
              missingMods[i].name = detail.title;
            }
            console.log(`[Join Request] ✓ ${missingMods[i].name}: ${((missingMods[i].sizeBytes || 0) / 1024 / 1024 / 1024).toFixed(2)} GB`);
          } else {
            missingMods[i].sizeBytes = 0;
            console.warn(`[Join Request] ✗ No details for ${missingMods[i].name}`);
          }
        }
      } catch (error) {
        console.error('[Join Request] Failed to fetch mod file sizes from backend:', error);
        console.error('[Join Request] Error stack:', error.stack);
        // Set all to 0 if fetch fails
        missingMods.forEach(mod => mod.sizeBytes = 0);
      }
    }
    
    // STEP 4: Send enriched payload to renderer
    const payload = {
      serverAddress,
      serverName: decodeURIComponent(serverName),
      a2sSuccess,
      fallbackUsed,
      requiredMods,
      installedMods: installedMods.map(m => ({
        workshopId: m.workshopId,
        name: m.name,
        path: m.path,
        size: m.size
      })),
      missingMods,
      serverInfo
    };
    
    console.log('[Join Request] Sending payload to renderer:', {
      serverAddress: payload.serverAddress,
      serverName: payload.serverName,
      a2sSuccess: payload.a2sSuccess,
      fallbackUsed: payload.fallbackUsed,
      requiredModsCount: payload.requiredMods.length,
      installedModsCount: payload.installedMods.length,
      missingModsCount: payload.missingMods.length,
      hasServerInfo: !!serverInfo
    });
    
    mainWindow.webContents.send('deep-link-join', payload);
    console.log('[Join Request] ========== JOIN SERVER COMPLETE ==========');
    
  } catch (error) {
    console.error('[Join Request] ✗ Error:', error);
    console.error('[Join Request] Stack:', error.stack);
    
    mainWindow.webContents.send('deep-link-join-error', {
      error: error.message
    });
  }
}

// Handle protocol deep links (auth and join)
async function handleProtocolUrl(url) {
  // If main window isn't ready yet, buffer the URL and process it later
  if (!mainWindow) {
    console.log('[Protocol] Window not ready, buffering URL:', url);
    pendingProtocolUrl = url;
    return;
  }

  if (url.startsWith('gamehub://auth-callback')) {
    const urlObj = new URL(url);
    const token = urlObj.searchParams.get('token');
    
    if (token) {
      console.log('[Auth Callback] Received token from OAuth');
      
      // NOTE: URL parser already decoded the token, don't decode again!
      // Store token (already decoded by URL parser)
      store.set('authToken', token);
      
      // Set cookie in Electron session for authenticated requests
      const { session } = require('electron');
      const cookieUrl = BACKEND_URL.startsWith('https') ? BACKEND_URL : 'http://localhost:5000';
      
      await session.defaultSession.cookies.set({
        url: cookieUrl,
        name: 'connect.sid',
        value: token, // Already decoded by URL parser
        httpOnly: true,
        secure: BACKEND_URL.startsWith('https'),
      });
      
      // Fetch user profile (now cookie is set)
      fetchUserProfile().then(user => {
        if (user) {
          store.set('authUser', user);
          mainWindow.webContents.send('auth-success', { user, token });
          setTimeout(() => autoSyncModsToCloud(), 3000);
        } else {
          console.error('[Auth Callback] Failed to fetch user profile');
        }
      });
    }
  } else if (url.startsWith('gamehub://launch')) {
    // Handle launch from web browser with auto-login
    const urlObj = new URL(url);
    const token = urlObj.searchParams.get('token');
    
    if (token) {
      console.log('[Launch] ========== AUTO-LOGIN STARTING ==========');
      console.log('[Launch] Received session token from web');
      console.log('[Launch] Token (first 20 chars):', token.substring(0, 20) + '...');
      console.log('[Launch] Backend URL:', BACKEND_URL);
      
      // NOTE: URL parser already decoded the token, don't decode again!
      // Store token (already decoded by URL parser)
      store.set('authToken', token);
      
      // Set cookie in Electron session for authenticated requests
      const { session } = require('electron');
      const cookieUrl = BACKEND_URL.startsWith('https') ? BACKEND_URL : 'http://localhost:5000';
      
      console.log('[Launch] Setting cookie for URL:', cookieUrl);
      
      try {
        await session.defaultSession.cookies.set({
          url: cookieUrl,
          name: 'connect.sid',
          value: token, // Already decoded by URL parser
          httpOnly: true,
          secure: BACKEND_URL.startsWith('https'),
          sameSite: 'lax'
        });
        
        console.log('[Launch] ✓ Cookie set successfully');
        
        // Verify cookie was set
        const cookies = await session.defaultSession.cookies.get({ url: cookieUrl, name: 'connect.sid' });
        if (cookies.length > 0) {
          console.log('[Launch] ✓ Cookie verified in session store');
          console.log('[Launch] Cookie value (first 20 chars):', cookies[0].value.substring(0, 20) + '...');
        } else {
          console.error('[Launch] ✗ Cookie NOT found in session store after setting!');
        }
      } catch (error) {
        console.error('[Launch] ✗ Error setting cookie:', error);
      }
      
      console.log('[Launch] Fetching user profile...');
      
      // Fetch user profile to auto-login
      fetchUserProfile().then(user => {
        if (user) {
          store.set('authUser', user);
          console.log('[Launch] ✓ Auto-login successful:', user.email);
          console.log('[Launch] ========== AUTO-LOGIN COMPLETE ==========');
          
          // Notify frontend about successful login
          mainWindow.webContents.send('auth-success', { user, token });
          setTimeout(() => autoSyncModsToCloud(), 3000);
          
          // Open browser to set desktop detection flag
          shell.openExternal(`${BACKEND_URL}/#/desktop-detected`);
        } else {
          console.error('[Launch] ✗ Failed to fetch user profile - session may be invalid');
          console.error('[Launch] ========== AUTO-LOGIN FAILED ==========');
        }
      }).catch(err => {
        console.error('[Launch] ✗ Error during auto-login:', err);
        console.error('[Launch] ========== AUTO-LOGIN FAILED ==========');
      });
      
      // Bring window to front
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    } else {
      console.error('[Launch] No token provided in deep link');
    }
  } else if (url.startsWith('gamehub://join')) {
    // Handle join server request from web browser with A2S query and mod comparison
    handleJoinServerRequest(url);
  }
}

// Handle protocol deep links - macOS
app.on('open-url', (event, url) => {
  event.preventDefault();
  handleProtocolUrl(url);
});

// Handle protocol deep links - Windows/Linux
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', (event, commandLine, workingDirectory) => {
    // Someone tried to run a second instance, focus our window and handle the protocol
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      
      // Check for protocol URL in command line args
      const url = commandLine.find(arg => arg.startsWith('gamehub://'));
      if (url) {
        handleProtocolUrl(url);
      }
    }
  });
}

// Check for protocol URL on first launch (Windows/Linux)
if (process.platform === 'win32' || process.platform === 'linux') {
  const url = process.argv.find(arg => arg.startsWith('gamehub://'));
  if (url) {
    app.whenReady().then(() => {
      setTimeout(() => handleProtocolUrl(url), 1000); // Wait for window to be ready
    });
  }
}

// Start local HTTP server to receive OAuth callback
// Returns promise that resolves when server is ready or rejects if port unavailable
function startCallbackServer() {
  return new Promise((resolve, reject) => {
    // Try ports 3000-3005 in case 3000 is busy
    let port = 3000;
    const maxPort = 3005;
    
    function tryPort(portNum) {
      console.log(`[Callback Server] Attempting to start on port ${portNum}...`);
      
      const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, `http://localhost:${portNum}`);
        
        console.log(`[Callback Server] Received request: ${url.pathname}`);
        
        if (url.pathname === '/callback') {
          const token = url.searchParams.get('token');
          
          if (!token) {
            console.error('[Callback Server] No token in callback URL');
            res.writeHead(400, { 'Content-Type': 'text/html' });
            res.end('<html><body><h1>Error: No token received</h1><p>Please close this window and try again.</p></body></html>');
            return;
          }
          
          console.log('[Callback Server] ========== OAUTH CALLBACK RECEIVED ==========');
          console.log('[Callback Server] Token received (first 20 chars):', token.substring(0, 20) + '...');
          
          try {
            // Store token
            store.set('authToken', token);
            
            // Set cookie in Electron session
            const { session } = require('electron');
            const cookieUrl = BACKEND_URL.startsWith('https') ? BACKEND_URL : 'http://localhost:5000';
            
            await session.defaultSession.cookies.set({
              url: cookieUrl,
              name: 'connect.sid',
              value: token,
              httpOnly: true,
              secure: BACKEND_URL.startsWith('https'),
              sameSite: 'lax'
            });
            
            console.log('[Callback Server] ✓ Cookie set successfully');
            
            // Fetch user profile
            const user = await fetchUserProfile();
            
            if (user) {
              store.set('authUser', user);
              console.log('[Callback Server] ✓ Authentication successful:', user.email);
              
              // Notify frontend
              if (mainWindow) {
                mainWindow.webContents.send('auth-success', { user, token });
                setTimeout(() => autoSyncModsToCloud(), 3000);
              }
              
              // Send success page to browser
              res.writeHead(200, { 'Content-Type': 'text/html' });
              res.end(`
                <html>
                <head>
                  <style>
                    body { font-family: system-ui; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); }
                    .container { background: white; padding: 40px; border-radius: 12px; text-align: center; box-shadow: 0 10px 40px rgba(0,0,0,0.2); }
                    h1 { color: #667eea; margin: 0 0 10px 0; }
                    p { color: #666; margin: 10px 0; }
                    .checkmark { color: #10b981; font-size: 48px; margin-bottom: 10px; }
                  </style>
                </head>
                <body>
                  <div class="container">
                    <div class="checkmark">✓</div>
                    <h1>Authentication Successful!</h1>
                    <p>Logged in as <strong>${user.email}</strong></p>
                    <p>You can close this window and return to GameHub Launcher.</p>
                  </div>
                  <script>setTimeout(() => window.close(), 3000);</script>
                </body>
                </html>
              `);
              
              console.log('[Callback Server] ========== AUTHENTICATION COMPLETE ==========');
            } else {
              console.error('[Callback Server] ✗ Failed to fetch user profile');
              res.writeHead(500, { 'Content-Type': 'text/html' });
              res.end('<html><body><h1>Error: Authentication failed</h1><p>Could not fetch user profile. Please try again.</p></body></html>');
            }
            
          } catch (error) {
            console.error('[Callback Server] ✗ Error during authentication:', error);
            res.writeHead(500, { 'Content-Type': 'text/html' });
            res.end(`<html><body><h1>Error: ${error.message}</h1><p>Please close this window and try again.</p></body></html>`);
          }
          
          // Shutdown server after handling callback
          if (callbackServerTimeout) {
            clearTimeout(callbackServerTimeout);
          }
          
          setTimeout(() => {
            stopCallbackServer();
          }, 2000); // Give time for response to be sent
          
        } else {
          // Unknown path
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not Found');
        }
      });
      
      server.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          console.log(`[Callback Server] Port ${portNum} is in use, trying next port...`);
          if (portNum < maxPort) {
            tryPort(portNum + 1);
          } else {
            console.error('[Callback Server] ✗ All ports (3000-3005) are in use');
            reject(new Error('All callback server ports are in use'));
          }
        } else {
          console.error('[Callback Server] ✗ Server error:', err);
          reject(err);
        }
      });
      
      server.listen(portNum, 'localhost', () => {
        console.log(`[Callback Server] ✓ Server started on http://localhost:${portNum}/callback`);
        callbackServer = { server, port: portNum };
        
        // Set timeout to auto-close server if no callback received within 5 minutes
        callbackServerTimeout = setTimeout(() => {
          console.log('[Callback Server] Timeout - no callback received in 5 minutes, shutting down');
          stopCallbackServer();
          if (mainWindow) {
            mainWindow.webContents.send('auth-timeout', { message: 'Login timeout - please try again' });
          }
        }, 5 * 60 * 1000);
        
        resolve(portNum);
      });
    }
    
    tryPort(port);
  });
}

// Stop the callback server
function stopCallbackServer() {
  if (callbackServer) {
    console.log('[Callback Server] Shutting down server...');
    callbackServer.server.close(() => {
      console.log('[Callback Server] ✓ Server stopped');
    });
    callbackServer = null;
  }
  
  if (callbackServerTimeout) {
    clearTimeout(callbackServerTimeout);
    callbackServerTimeout = null;
  }
}

// Fetch user profile from backend using Bearer token
async function fetchUserProfile() {
  try {
    const { net } = require('electron');
    const token = store.get('authToken');
    
    if (!token) {
      console.error('[fetchUserProfile] ✗ No auth token available');
      return null;
    }
    
    console.log('[fetchUserProfile] Making request to:', `${BACKEND_URL}/api/auth/user`);
    console.log('[fetchUserProfile] Using Bearer token authentication');
    
    return new Promise((resolve) => {
      const request = net.request({
        method: 'GET',
        url: `${BACKEND_URL}/api/auth/user`,
        session: require('electron').session.defaultSession
      });
      
      // Add Bearer token to Authorization header
      request.setHeader('Authorization', `Bearer ${token}`);
      
      request.on('response', (response) => {
        console.log('[fetchUserProfile] Response status:', response.statusCode);
        console.log('[fetchUserProfile] Response headers:', JSON.stringify(response.headers, null, 2));
        
        let data = '';
        
        response.on('data', (chunk) => {
          data += chunk.toString();
        });
        
        response.on('end', () => {
          console.log('[fetchUserProfile] Response body:', data);
          
          if (response.statusCode === 200) {
            try {
              const user = JSON.parse(data);
              console.log('[fetchUserProfile] ✓ Successfully parsed user data:', user.email);
              resolve(user);
            } catch (e) {
              console.error('[fetchUserProfile] ✗ Error parsing response:', e);
              resolve(null);
            }
          } else {
            console.error('[fetchUserProfile] ✗ Non-200 status code:', response.statusCode);
            resolve(null);
          }
        });
      });
      
      request.on('error', (error) => {
        console.error('[fetchUserProfile] ✗ Request error:', error);
        resolve(null);
      });
      
      request.end();
    });
  } catch (error) {
    console.error('[Auth] Error fetching user:', error);
    return null;
  }
}

// Auto-updater event handlers
autoUpdater.on('checking-for-update', () => {
  log.info('[Auto-Update] Checking for updates...');
});

autoUpdater.on('update-available', (info) => {
  log.info('[Auto-Update] Update available:', info.version);
  if (mainWindow) {
    dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'Update Available',
      message: `Version ${info.version} is available!`,
      detail: 'The update will download in the background. You will be notified when it is ready to install.',
      buttons: ['OK']
    });
  }
});

autoUpdater.on('update-not-available', (info) => {
  log.info('[Auto-Update] Update not available. Current version:', info.version);
});

autoUpdater.on('error', (err) => {
  log.error('[Auto-Update] Error:', err);
  // Don't show error dialogs to avoid annoying users
  // Errors are logged for debugging
});

autoUpdater.on('download-progress', (progressObj) => {
  const logMessage = `Download speed: ${progressObj.bytesPerSecond} - Downloaded ${progressObj.percent}% (${progressObj.transferred}/${progressObj.total})`;
  log.info('[Auto-Update]', logMessage);
});

autoUpdater.on('update-downloaded', (info) => {
  log.info('[Auto-Update] Update downloaded:', info.version);
  if (mainWindow) {
    dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'Update Ready',
      message: `Version ${info.version} has been downloaded and is ready to install.`,
      detail: 'The application will restart to install the update.',
      buttons: ['Restart Now', 'Later']
    }).then((result) => {
      if (result.response === 0) {
        // User clicked "Restart Now"
        autoUpdater.quitAndInstall(false, true);
      }
    });
  }
});

app.whenReady().then(() => {
  // Register custom protocol handler for auth callback
  // MUST be done after app is ready for Windows to properly register
  let protocolRegistered = false;
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      protocolRegistered = app.setAsDefaultProtocolClient('gamehub', process.execPath, [path.resolve(process.argv[1])]);
    }
  } else {
    protocolRegistered = app.setAsDefaultProtocolClient('gamehub');
  }
  
  if (protocolRegistered) {
    console.log('[Protocol] ✓ Successfully registered gamehub:// protocol handler');
  } else {
    console.error('[Protocol] ✗ Failed to register gamehub:// protocol handler');
    console.error('[Protocol] This will prevent Launch Desktop from working!');
  }
  
  // Verify registration
  if (app.isDefaultProtocolClient('gamehub')) {
    console.log('[Protocol] ✓ Verified: gamehub:// protocol is registered');
  } else {
    console.error('[Protocol] ✗ Verification failed: gamehub:// protocol is NOT registered');
  }
  
  createWindow();
  
  // Check for updates only in packaged/production app
  if (app.isPackaged) {
    log.info('[Auto-Update] Checking for updates on startup...');
    
    // Check for updates on startup (after 3 seconds to let app settle)
    setTimeout(() => {
      autoUpdater.checkForUpdatesAndNotify();
    }, 3000);
    
    // Check for updates every hour
    setInterval(() => {
      log.info('[Auto-Update] Periodic update check...');
      autoUpdater.checkForUpdatesAndNotify();
    }, 60 * 60 * 1000); // Every 60 minutes
  } else {
    log.info('[Auto-Update] Skipping update check (development mode)');
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Cleanup on quit
app.on('before-quit', () => {
  // Stop Steam callback polling
  if (steamCallbackInterval) {
    clearInterval(steamCallbackInterval);
    steamCallbackInterval = null;
  }
  
  // Shutdown Steam SDK
  if (steam) {
    try {
      steam.shutdown();
    } catch (error) {
      console.error('[Steam] Shutdown error:', error);
    }
  }
});
