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

function scanInstalledMods(steamPath) {
  if (!steamPath) return { installedIds: [], nameMap: {} };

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

  log.info(`[ModCheck] Found ${installedIds.length} installed DayZ mods`);
  return { installedIds, nameMap };
}

function checkMods(requiredIds, steamPath) {
  const { installedIds: allInstalled, nameMap } = scanInstalledMods(steamPath);
  const installed = new Set(allInstalled);

  // Normalise: lowercase, strip @/whitespace/_/-, then strip trailing version suffix.
  // Underscores are already removed by the first replace, so no _? prefix needed on the version regex.
  // Trailing-only match prevents false stripping mid-string (e.g. "AK74v2Enhanced" stays intact).
  const normalise = str => str
    .toLowerCase()
    .replace(/[@\s_\-]/g, '')
    .replace(/v\d+[\d.]*$/i, '');

  // Reverse lookup: normalised mod name → numeric folder ID
  const nameToId = {};
  for (const [folderId, name] of Object.entries(nameMap)) {
    nameToId[normalise(name)] = folderId;
  }

  const installedIds = [];
  const missingIds = [];

  for (const id of requiredIds) {
    const workshopId = String(id);
    if (installed.has(workshopId)) {
      // Direct numeric ID match
      installedIds.push(workshopId);
    } else {
      // Fallback: match by normalised mod name from meta.cpp
      // Handles API returning names instead of IDs when A2S fails
      const matchedId = nameToId[normalise(workshopId)];
      if (matchedId) {
        log.info(`[ModCheck] Matched '${workshopId}' by name → folder ${matchedId}`);
        installedIds.push(workshopId);
      } else {
        missingIds.push(workshopId);
      }
    }
  }

  log.info(`[ModCheck] Required: ${requiredIds.length}, Installed: ${installedIds.length}, Missing: ${missingIds.length}`);
  // nameMap returned for potential future callers — excluded from IPC response in main.js
  return { installedIds, missingIds, nameMap };
}

module.exports = {
  scanInstalledMods,
  checkMods,
};
