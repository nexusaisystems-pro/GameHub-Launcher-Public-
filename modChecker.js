const path = require('path');
const fs = require('fs');
const log = require('electron-log');
const { getSteamLibraries } = require('./steamLauncher');
const { readVdf } = require('./vdfParser');

const UPDATE_CACHE = new Map(); // modId → { checkedAt: number, needsUpdate: boolean, timeUpdated: number|null }
const UPDATE_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

// Cache for scanInstalledMods — rebuilding it requires realpathSync × N junctions (expensive).
// Keyed by steamPath so a Settings change invalidates automatically.
// TTL: 2 minutes. Also invalidated by markModsAsUpdated() after a successful install.
let _scanCache = null;
let _scanCacheTime = 0;
let _scanCacheSteamPath = null;
const SCAN_CACHE_TTL = 2 * 60 * 1000;

function getCachedScanResult(steamPath) {
  const now = Date.now();
  if (_scanCache && _scanCacheSteamPath === steamPath && (now - _scanCacheTime) < SCAN_CACHE_TTL) {
    log.info('[ModCheck] scanInstalledMods cache HIT — skipping realpathSync loop');
    return _scanCache;
  }
  log.info('[ModCheck] scanInstalledMods cache MISS — running full scan');
  _scanCache = scanInstalledMods(steamPath);
  _scanCacheTime = now;
  _scanCacheSteamPath = steamPath;
  return _scanCache;
}

function invalidateScanCache() {
  _scanCache = null;
}

const RECENT_WINDOW_S = 72 * 60 * 60; // mods updated within this window may not be on servers yet

// Grace stamps: written after a successful GameHub-managed update.
// Persist across restarts so we don't flag a freshly-updated mod as outdated
// when Steam hasn't yet committed the new timeupdated to the ACF.
let GRACE_STAMPS = {}; // modId → unix timestamp (the Workshop time_updated we saw at update time)
let GRACE_STAMPS_PATH = null;

function setStampsPath(filePath) {
  GRACE_STAMPS_PATH = filePath;
  try {
    if (fs.existsSync(filePath)) {
      GRACE_STAMPS = JSON.parse(fs.readFileSync(filePath, 'utf8')) || {};
      log.info(`[ModUpdate] Loaded ${Object.keys(GRACE_STAMPS).length} grace stamp(s) from`, filePath);
    }
  } catch (_) {
    GRACE_STAMPS = {};
  }
}

function markModsAsUpdated(modIds) {
  const nowUnix = Math.floor(Date.now() / 1000);
  for (const id of modIds) {
    const cached = UPDATE_CACHE.get(id);
    const stamp = cached?.timeUpdated ?? nowUnix;
    GRACE_STAMPS[id] = stamp;
    UPDATE_CACHE.set(id, { checkedAt: Date.now(), needsUpdate: false, timeUpdated: stamp });
  }
  if (GRACE_STAMPS_PATH) {
    try {
      fs.writeFileSync(GRACE_STAMPS_PATH, JSON.stringify(GRACE_STAMPS));
    } catch (e) {
      log.warn('[ModUpdate] Failed to write grace stamps:', e.message);
    }
  }
  log.info(`[ModUpdate] Marked ${modIds.length} mod(s) as updated via grace stamps`);
  invalidateScanCache();
}

/**
 * Read appworkshop_221100.acf from a single Steam library path.
 * Returns a Map of workshopId → { size, timeupdated, timetouched }.
 * Skips entries with size === 0 (download incomplete / Steam pre-write).
 * timetouched lives in WorkshopItemDetails, not WorkshopItemsInstalled — cross-ref required.
 */
function readWorkshopAcf(libraryPath) {
  const acfPath = path.join(libraryPath, 'steamapps', 'workshop', 'appworkshop_221100.acf');
  const parsed = readVdf(acfPath);
  if (!parsed) return new Map();

  const appWorkshop = parsed?.AppWorkshop ?? {};
  const installed   = appWorkshop?.WorkshopItemsInstalled ?? {};
  const details     = appWorkshop?.WorkshopItemDetails ?? {};

  const result = new Map();
  for (const [id, data] of Object.entries(installed)) {
    const size = parseInt(data?.size ?? '0', 10);
    if (size === 0) continue; // skip incomplete downloads
    result.set(id, {
      size,
      timeupdated: parseInt(data?.timeupdated ?? '0', 10),
      timetouched: parseInt(details[id]?.timetouched ?? '0', 10),
    });
  }
  return result;
}

/**
 * Build a combined ACF map across all Steam libraries.
 * Returns Map<workshopId, { size, timeupdated, timetouched }>.
 */
function buildAcfMap(steamPath) {
  const libraries = getSteamLibraries(steamPath);
  const combined = new Map();
  for (const lib of libraries) {
    const libMap = readWorkshopAcf(lib);
    for (const [id, data] of libMap) {
      if (!combined.has(id)) combined.set(id, data);
    }
  }
  return combined;
}

/**
 * Get local mod timestamps for update checking.
 * Prefers ACF timeupdated (accurate) over filesystem mtime (weak proxy).
 * Falls back to filesystem mtime if a mod ID isn't in the ACF.
 */
function getModLocalTimestamps(modIds, steamPath) {
  const timestamps = {};
  const acfMap = buildAcfMap(steamPath);

  for (const id of modIds) {
    const acfEntry = acfMap.get(id);
    if (acfEntry && acfEntry.timeupdated > 0) {
      timestamps[id] = acfEntry.timeupdated;
      continue;
    }
    // Fallback: filesystem mtime
    const libraries = getSteamLibraries(steamPath);
    for (const lib of libraries) {
      const modDir = path.join(lib, 'steamapps', 'workshop', 'content', '221100', id);
      try {
        if (fs.existsSync(modDir)) {
          timestamps[id] = fs.statSync(modDir).mtimeMs / 1000;
          break;
        }
      } catch (_) {}
    }
  }

  // Override with grace stamps when they are >= the ACF value.
  // This covers the case where Steam didn't write the new timeupdated to the ACF
  // after a GameHub-managed re-subscription, preventing false "outdated" reports
  // on subsequent restarts.
  for (const id of modIds) {
    const stamp = GRACE_STAMPS[id];
    if (stamp && stamp >= (timestamps[id] ?? 0)) {
      timestamps[id] = stamp;
    }
  }

  return timestamps;
}

async function fetchWorkshopTimeUpdated(modIds) {
  if (modIds.length === 0) return {};
  const params = new URLSearchParams({ itemcount: String(modIds.length) });
  modIds.forEach((id, i) => params.append(`publishedfileids[${i}]`, id));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(
      'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/',
      {
        method: 'POST',
        body: params,
        signal: controller.signal,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }
    );
    clearTimeout(timer);
    const json = await res.json();
    const details = json?.response?.publishedfiledetails;
    if (!Array.isArray(details)) return {};
    const result = {};
    for (const d of details) {
      if (d.publishedfileid && d.time_updated != null) {
        result[String(d.publishedfileid)] = Number(d.time_updated);
      }
    }
    return result;
  } catch (err) {
    clearTimeout(timer);
    log.warn('[ModUpdate] fetchWorkshopTimeUpdated failed:', err.message);
    return {};
  }
}

function chunkArray(arr, size) {
  return Array.from({ length: Math.ceil(arr.length / size) }, (_, i) =>
    arr.slice(i * size, i * size + size)
  );
}

async function checkModUpdates(modIds, steamPath) {
  const numeric = modIds.map(String).filter(id => /^\d+$/.test(id));
  if (numeric.length === 0) return { outdated: [], upToDate: [], recentlyUpdated: [], apiError: false };

  const now = Date.now();
  const cacheHits = [];
  const uncached = [];

  for (const id of numeric) {
    const entry = UPDATE_CACHE.get(id);
    if (entry && now - entry.checkedAt < UPDATE_CACHE_TTL_MS) {
      cacheHits.push({ id, needsUpdate: entry.needsUpdate, timeUpdated: entry.timeUpdated ?? null });
    } else {
      uncached.push(id);
    }
  }

  let apiError = false;

  if (uncached.length > 0) {
    const chunks = chunkArray(uncached, 100);
    // Use ACF timeupdated for local timestamps (accurate) — falls back to filesystem mtime
    const [localTimestamps, chunkResults] = await Promise.all([
      Promise.resolve(getModLocalTimestamps(uncached, steamPath)),
      Promise.all(chunks.map(fetchWorkshopTimeUpdated)),
    ]);

    const apiResults = Object.assign({}, ...chunkResults);
    const anyChunkSucceeded = chunkResults.some(r => Object.keys(r).length > 0);
    apiError = !anyChunkSucceeded;

    for (const id of uncached) {
      if (localTimestamps[id] === undefined) {
        continue;
      }
      // Partial API failure: mods from failed chunks are treated as up-to-date (needsUpdate = false).
      // apiError only signals total failure to the UI — never block the user on a partial failure.
      // Explicit Number() coercion: fetchWorkshopTimeUpdated already converts, but this guards
      // against any future change to that function returning a string or undefined.
      const timeUpdated = apiResults[id] !== undefined ? Number(apiResults[id]) : null;
      const needsUpdate = timeUpdated !== null && timeUpdated > localTimestamps[id] + 60;
      UPDATE_CACHE.set(id, { checkedAt: now, needsUpdate, timeUpdated });
      cacheHits.push({ id, needsUpdate, timeUpdated });
    }
  }

  const nowSeconds = Date.now() / 1000;
  const outdated = [];
  const upToDate = [];
  const recentlyUpdated = [];
  for (const { id, needsUpdate, timeUpdated } of cacheHits) {
    if (needsUpdate) {
      outdated.push(id);
    } else {
      upToDate.push(id);
      // Flag mods updated within the last 72 h even when the local copy is current —
      // the server may not have applied the update yet, which can cause join failures.
      if (timeUpdated !== null && (nowSeconds - timeUpdated) < RECENT_WINDOW_S) {
        recentlyUpdated.push(id);
      }
    }
  }

  log.info(`[ModUpdate] ${numeric.length} checked — ${outdated.length} outdated, ${recentlyUpdated.length} recently updated, ${upToDate.length} up-to-date, apiError=${apiError}`);
  return { outdated, upToDate, recentlyUpdated, apiError };
}

function readModName(modDir) {
  const metaPath = path.join(modDir, 'meta.cpp');
  if (!fs.existsSync(metaPath)) return null;
  try {
    const content = fs.readFileSync(metaPath, 'utf8');
    const match = content.match(/name\s*=\s*"([^"]+)"/);
    return match ? match[1].trim() : null;
  } catch (_) {
    return null;
  }
}

// Scan DayZ's !Workshop junction directory to build @FolderName → workshopId map.
// The official DayZ Launcher creates NTFS junctions: DayZ\!Workshop\@ModName → workshop\content\221100\{id}
// This gives us the name→ID mapping that matches A2S server rule values exactly.
function buildJunctionNameMap(steamPath) {
  const junctionMap = {}; // normalised @name → workshopId
  const libraries = getSteamLibraries(steamPath);
  const JUNCTION_DIRS = ['!Workshop', '!dzsal'];

  for (const lib of libraries) {
    const dayzDir = path.join(lib, 'steamapps', 'common', 'DayZ');

    for (const junctionFolder of JUNCTION_DIRS) {
      const junctionsDir = path.join(dayzDir, junctionFolder);
      if (!fs.existsSync(junctionsDir)) continue;

      try {
        const entries = fs.readdirSync(junctionsDir, { withFileTypes: true });
        let found = 0;
        for (const entry of entries) {
          const junctionPath = path.join(junctionsDir, entry.name);
          let id = null;

          // Method 1: realpathSync follows NTFS junctions → last segment is workshop ID
          try {
            const realPath = fs.realpathSync(junctionPath);
            const candidate = path.basename(realPath);
            if (/^\d{7,12}$/.test(candidate)) id = candidate;
          } catch (_) {}

          // Method 2: readlinkSync (works on some Node/Windows combos for junctions)
          if (!id) {
            try {
              const target = fs.readlinkSync(junctionPath);
              const candidate = path.basename(target);
              if (/^\d{7,12}$/.test(candidate)) id = candidate;
            } catch (_) {}
          }

          if (!id) continue;

          // Store both "@FC_Fish_Equip" and "FC_Fish_Equip" forms, normalised
          const raw = entry.name.replace(/^@/, '');
          junctionMap[entry.name.toLowerCase()] = id;
          junctionMap[('@' + raw).toLowerCase()] = id;
          junctionMap[raw.toLowerCase()] = id;
          found++;
        }
        if (found > 0) log.info(`[ModCheck] ${junctionFolder} junctions: ${found} name→ID mappings from ${junctionsDir}`);
      } catch (err) {
        log.warn(`[ModCheck] Error scanning ${junctionFolder}:`, err.message);
      }
    }
  }

  return junctionMap;
}

function scanInstalledMods(steamPath) {
  if (!steamPath) return { installedIds: [], nameMap: {}, junctionMap: {} };

  const libraries = getSteamLibraries(steamPath);

  // Primary: read appworkshop_221100.acf for enriched data (size, timeupdated, timetouched)
  // This is faster than directory enumeration and gives accurate timestamps.
  const acfMap = new Map();
  for (const lib of libraries) {
    const libMap = readWorkshopAcf(lib);
    for (const [id, data] of libMap) {
      if (!acfMap.has(id)) acfMap.set(id, data);
    }
  }

  const installedIds = [];
  const nameMap = {};

  if (acfMap.size > 0) {
    // ACF path: use mod IDs from ACF, resolve names from meta.cpp
    log.info(`[ModCheck] Using ACF data — ${acfMap.size} mods found in appworkshop_221100.acf`);
    for (const [id, acfData] of acfMap) {
      installedIds.push({ workshopId: id, ...acfData });
      // Read meta.cpp name from disk for junction map
      for (const lib of libraries) {
        const modDir = path.join(lib, 'steamapps', 'workshop', 'content', '221100', id);
        try {
          if (fs.existsSync(modDir)) {
            const name = readModName(modDir);
            if (name) nameMap[id] = name;
            break;
          }
        } catch (_) {}
      }
    }
  } else {
    // Fallback: filesystem directory enumeration (handles partial installs / missing ACF)
    log.info('[ModCheck] ACF not available — falling back to directory scan');
    for (const lib of libraries) {
      const workshopDir = path.join(lib, 'steamapps', 'workshop', 'content', '221100');
      if (!fs.existsSync(workshopDir)) continue;
      try {
        const entries = fs.readdirSync(workshopDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && /^\d+$/.test(entry.name)) {
            const modDir = path.join(workshopDir, entry.name);
            try {
              const files = fs.readdirSync(modDir);
              if (files.length > 0) {
                const alreadyFound = installedIds.some(m => (m.workshopId ?? m) === entry.name);
                if (!alreadyFound) {
                  installedIds.push({ workshopId: entry.name, size: 0, timeupdated: 0, timetouched: 0 });
                  const name = readModName(modDir);
                  if (name) nameMap[entry.name] = name;
                }
              }
            } catch (_) {}
          }
        }
      } catch (err) {
        log.warn('[ModCheck] Error scanning', workshopDir, err.message);
      }
    }
  }

  const junctionMap = buildJunctionNameMap(steamPath);

  log.info(`[ModCheck] Found ${installedIds.length} installed DayZ mods`);
  return { installedIds, nameMap, junctionMap };
}

function checkMods(requiredIds, steamPath) {
  const { installedIds: allInstalled, nameMap, junctionMap } = getCachedScanResult(steamPath);
  // installedIds is now Array<{ workshopId, size, timeupdated, timetouched }> — extract IDs for set lookup
  const installed = new Set(allInstalled.map(m => m.workshopId ?? m));

  // Normalise: lowercase, strip @/whitespace/_/-, then strip trailing version suffix.
  // Underscores are already removed by the first replace, so no _? prefix needed on the version regex.
  // Trailing-only match prevents false stripping mid-string (e.g. "AK74v2Enhanced" stays intact).
  const normalise = str => str
    .toLowerCase()
    .replace(/[@\s_\-]/g, '')
    .replace(/v\d+[\d.]*$/i, '');

  // Reverse lookup 1: normalised meta.cpp name → numeric folder ID
  const nameToId = {};
  for (const [folderId, name] of Object.entries(nameMap)) {
    nameToId[normalise(name)] = folderId;
  }

  // Reverse lookup 2: normalised !Workshop junction @FolderName → numeric folder ID
  // junctionMap already keyed by lower-case variants; also build normalised version for fuzzy match
  const junctionNormToId = {};
  for (const [jKey, jId] of Object.entries(junctionMap)) {
    junctionNormToId[normalise(jKey)] = jId;
  }

  const installedIds = [];
  const missingIds = [];

  for (const id of requiredIds) {
    const workshopId = String(id);

    if (installed.has(workshopId)) {
      // 1. Direct numeric ID match
      installedIds.push(workshopId);
    } else {
      const normId = normalise(workshopId);

      // 2. Normalised meta.cpp name match (handles API returning names when A2S fails)
      const metaMatch = nameToId[normId];
      if (metaMatch && installed.has(metaMatch)) {
        log.info(`[ModCheck] Matched '${workshopId}' by meta.cpp name → folder ${metaMatch}`);
        installedIds.push(workshopId);
        continue;
      }

      // 3. !Workshop junction @FolderName match — exact lower-case
      const junctionExact = junctionMap[workshopId.toLowerCase()] || junctionMap[('@' + workshopId).toLowerCase()];
      if (junctionExact && installed.has(junctionExact)) {
        log.info(`[ModCheck] Matched '${workshopId}' via !Workshop junction → folder ${junctionExact}`);
        installedIds.push(workshopId);
        continue;
      }

      // 4. !Workshop junction normalised fuzzy match (strips @, spaces, _ , version suffix)
      const junctionFuzzy = junctionNormToId[normId];
      if (junctionFuzzy && installed.has(junctionFuzzy)) {
        log.info(`[ModCheck] Matched '${workshopId}' via !Workshop junction (fuzzy) → folder ${junctionFuzzy}`);
        installedIds.push(workshopId);
        continue;
      }

      missingIds.push(workshopId);
    }
  }

  log.info(`[ModCheck] Required: ${requiredIds.length}, Installed: ${installedIds.length}, Missing: ${missingIds.length}`);
  if (missingIds.length > 0) {
    log.warn(`[ModCheck] Missing mod IDs: ${missingIds.join(', ')}`);
  }
  // nameMap returned for potential future callers — excluded from IPC response in main.js
  return { installedIds, missingIds, nameMap };
}

async function checkWorkshopAvailability(modIds) {
  const numeric = modIds.map(String).filter(id => /^\d+$/.test(id));
  if (numeric.length === 0) return {};
  const chunks = chunkArray(numeric, 100);
  const results = {};
  for (const chunk of chunks) {
    const params = new URLSearchParams({ itemcount: String(chunk.length) });
    chunk.forEach((id, i) => params.append(`publishedfileids[${i}]`, id));
    try {
      const res = await fetch(
        'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/',
        {
          method: 'POST',
          body: params,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          signal: AbortSignal.timeout(10000),
        }
      );
      const json = await res.json();
      for (const d of json?.response?.publishedfiledetails ?? []) {
        const id = String(d.publishedfileid);
        // visibility === 0 means public; undefined/missing treated as unavailable (malformed/deleted record)
        const available = d.result === 1 && !d.banned && d.visibility === 0;
        results[id] = {
          available,
          result: d.result ?? 0,
          banned: !!d.banned,
          title: d.title || null,
        };
      }
    } catch (err) {
      log.warn('[Workshop] Availability chunk failed:', err.message);
    }
  }
  return results;
}

// ─── Filesystem-based progress fallback ──────────────────────────────────────
// Used when Steamworks workshop.state() is frozen (runCallbacks unavailable).
// Reads Steam's own staging (downloads) and content directories directly.
// Returns { state, progress, bytesDownloaded, bytesTotal } or null if no info.

function getModProgressFromFilesystem(modId, steamLibraries) {
  const id = String(modId);

  // 1. Check content dir — mod is fully installed
  for (const lib of steamLibraries) {
    const contentDir = path.join(lib, 'steamapps', 'workshop', 'content', '221100', id);
    try {
      if (fs.existsSync(contentDir)) {
        const entries = fs.readdirSync(contentDir);
        if (entries.length > 0) {
          return { state: 'installed', progress: 100, bytesDownloaded: 0, bytesTotal: 0 };
        }
      }
    } catch (_) {}
  }

  // 2. Check downloads (staging) dir — mod is actively being staged by Steam.
  //    We do NOT call getFolderSize here. Recursively scanning a 10 GB staging
  //    directory (thousands of temp files) blocks the Electron main thread for
  //    seconds. With 16+ large mods completing simultaneously, that was fatal.
  //    A top-level readdirSync (O(1) regardless of nested file count) is enough
  //    to confirm activity. Byte-accurate progress comes from Steamworks dlInfo.
  for (const lib of steamLibraries) {
    const dlDir = path.join(lib, 'steamapps', 'workshop', 'downloads', '221100', id);
    try {
      if (fs.existsSync(dlDir)) {
        let hasContent = false;
        try {
          hasContent = fs.readdirSync(dlDir).length > 0;
        } catch {
          hasContent = true; // permission error on a non-empty dir → assume content
        }
        if (hasContent) {
          return { state: 'downloading', progress: 5, bytesDownloaded: 0, bytesTotal: 0 };
        }
      }
    } catch (_) {}
  }

  return null;
}

module.exports = {
  buildJunctionNameMap,
  scanInstalledMods,
  checkMods,
  checkModUpdates,
  checkWorkshopAvailability,
  getModProgressFromFilesystem,
  markModsAsUpdated,
  setStampsPath,
  invalidateScanCache,
};
