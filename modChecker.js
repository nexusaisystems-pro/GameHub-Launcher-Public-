const path = require('path');
const fs = require('fs');
const log = require('electron-log');
const { getSteamLibraries } = require('./steamLauncher');

function scanInstalledMods(steamPath) {
  if (!steamPath) return [];

  const libraries = getSteamLibraries(steamPath);
  const installedIds = new Set();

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
            installedIds.add(entry.name);
          }
        }
      }
    } catch (err) {
      log.warn('[ModCheck] Error scanning', workshopDir, err.message);
    }
  }

  log.info(`[ModCheck] Found ${installedIds.size} installed DayZ mods`);
  return Array.from(installedIds);
}

function checkMods(requiredIds, steamPath) {
  const installed = new Set(scanInstalledMods(steamPath));

  const installedIds = [];
  const missingIds = [];

  for (const id of requiredIds) {
    const workshopId = String(id);
    if (installed.has(workshopId)) {
      installedIds.push(workshopId);
    } else {
      missingIds.push(workshopId);
    }
  }

  log.info(`[ModCheck] Required: ${requiredIds.length}, Installed: ${installedIds.length}, Missing: ${missingIds.length}`);
  return { installedIds, missingIds };
}

module.exports = {
  scanInstalledMods,
  checkMods,
};
