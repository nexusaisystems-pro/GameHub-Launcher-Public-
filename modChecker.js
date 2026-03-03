const path = require('path');
const fs = require('fs');
const log = require('electron-log');
const { getSteamLibraries } = require('./steamLauncher');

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

  for (const lib of libraries) {
    const dayzDir = path.join(lib, 'steamapps', 'common', 'DayZ');
    const junctionsDir = path.join(dayzDir, '!Workshop');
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
      if (found > 0) log.info(`[ModCheck] !Workshop junctions: ${found} name→ID mappings from ${junctionsDir}`);
    } catch (err) {
      log.warn('[ModCheck] Error scanning !Workshop:', err.message);
    }
  }

  return junctionMap;
}

function scanInstalledMods(steamPath) {
  if (!steamPath) return { installedIds: [], nameMap: {}, junctionMap: {} };

  const libraries = getSteamLibraries(steamPath);
  const installedIds = [];
  const nameMap = {};

  for (const lib of libraries) {
    const workshopDir = path.join(lib, 'steamapps', 'workshop', 'content', '221100');
    if (!fs.existsSync(workshopDir)) continue;

    try {
      const entries = fs.readdirSync(workshopDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && /^\d+$/.test(entry.name)) {
          const modDir = path.join(workshopDir, entry.name);
          const files = fs.readdirSync(modDir);
          if (files.length > 0) {
            installedIds.push(entry.name);
            const name = readModName(modDir);
            if (name) nameMap[entry.name] = name;
          }
        }
      }
    } catch (err) {
      log.warn('[ModCheck] Error scanning', workshopDir, err.message);
    }
  }

  const junctionMap = buildJunctionNameMap(steamPath);

  log.info(`[ModCheck] Found ${installedIds.length} installed DayZ mods`);
  return { installedIds, nameMap, junctionMap };
}

function checkMods(requiredIds, steamPath) {
  const { installedIds: allInstalled, nameMap, junctionMap } = scanInstalledMods(steamPath);
  const installed = new Set(allInstalled);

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

module.exports = {
  buildJunctionNameMap,
  scanInstalledMods,
  checkMods,
};
