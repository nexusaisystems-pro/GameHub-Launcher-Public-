const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const log = require('electron-log');
const { readVdf } = require('./vdfParser');

const DEFAULT_STEAM_PATHS = [
  'C:\\Program Files (x86)\\Steam\\steam.exe',
  'C:\\Program Files\\Steam\\steam.exe',
  'D:\\Steam\\steam.exe',
  'E:\\Steam\\steam.exe',
];

// Mods that must load before everything else to prevent CF_Log / script-compile crashes.
// Order within this list matters — CF itself must precede its dependents.
const MOD_LOAD_PRIORITY = [
  '1559212036', // Community Framework (CF) — always first
  '2545327648', // Dabs Framework — always second
  '2116157322', // DayZ Expansion Licensed / CF Cloud
  '2291785437', // DayZ Expansion Core
  '2572331007', // DayZ Expansion Bundle (if used instead of individual modules)
  '2291785308', // DayZ Expansion Animations
  '2793893086', // DayZ Expansion Animations (alternate ID)
  '1564026768', // Community Online Tools (COT) — old ID
  '1646187754', // Community Online Tools (COT) — new ID
  '3171576913', // MuchFramework (before MuchStuffPack)
];

function applyModLoadOrder(modIds) {
  const normalised = modIds.map(id => String(id).trim()).filter(Boolean);
  const priority   = MOD_LOAD_PRIORITY.filter(id => normalised.includes(id));
  const rest       = normalised.filter(id => !MOD_LOAD_PRIORITY.includes(id));
  return [...priority, ...rest];
}

function findSteamPath() {
  for (const p of DEFAULT_STEAM_PATHS) {
    if (fs.existsSync(p)) {
      log.info('[Steam] Found Steam at:', p);
      return path.dirname(p);
    }
  }
  return null;
}

function findDayZPath(steamPath) {
  if (!steamPath) return null;

  const libraryFoldersFile = path.join(steamPath, 'steamapps', 'libraryfolders.vdf');
  const libraries = [steamPath];

  if (fs.existsSync(libraryFoldersFile)) {
    try {
      const content = fs.readFileSync(libraryFoldersFile, 'utf8');
      const pathMatches = content.match(/"path"\s+"([^"]+)"/g);
      if (pathMatches) {
        for (const match of pathMatches) {
          const libPath = match.match(/"path"\s+"([^"]+)"/)[1].replace(/\\\\/g, '\\');
          if (!libraries.includes(libPath)) {
            libraries.push(libPath);
          }
        }
      }
    } catch (err) {
      log.warn('[Steam] Could not parse libraryfolders.vdf:', err.message);
    }
  }

  for (const lib of libraries) {
    const dayzPath = path.join(lib, 'steamapps', 'common', 'DayZ');
    if (fs.existsSync(dayzPath)) {
      log.info('[Steam] Found DayZ at:', dayzPath);
      return dayzPath;
    }
  }

  return null;
}

function getSteamLibraries(steamPath) {
  if (!steamPath) return [];

  const libraries = [steamPath];
  const libraryFoldersFile = path.join(steamPath, 'steamapps', 'libraryfolders.vdf');

  if (fs.existsSync(libraryFoldersFile)) {
    try {
      const content = fs.readFileSync(libraryFoldersFile, 'utf8');
      const pathMatches = content.match(/"path"\s+"([^"]+)"/g);
      if (pathMatches) {
        for (const match of pathMatches) {
          const libPath = match.match(/"path"\s+"([^"]+)"/)[1].replace(/\\\\/g, '\\');
          if (!libraries.includes(libPath)) {
            libraries.push(libPath);
          }
        }
      }
    } catch (err) {
      log.warn('[Steam] Could not parse libraryfolders.vdf:', err.message);
    }
  }

  return libraries;
}

function launchDayZWithMods(settings, ip, port, mods) {
  return new Promise((resolve) => {
    const steamPath = settings.steamPath;

    if (!steamPath) {
      resolve({ success: false, error: 'Steam path not set. Please configure it in Settings.' });
      return;
    }

    // Resolve DayZ installation directory
    let dayzDir = settings.dayzPath || null;
    if (!dayzDir || !fs.existsSync(dayzDir)) {
      dayzDir = findDayZPath(steamPath);
    }
    if (!dayzDir) {
      resolve({ success: false, error: 'DayZ installation not found. Please set the DayZ path in Settings.' });
      return;
    }

    // Prefer DayZ_BE.exe (BattleEye) — all public servers require it.
    // Launching DayZ_BE.exe directly (with Steam already running) is the
    // standard approach used by DZSA and other community launchers. It
    // guarantees mod args are passed straight to the game instead of being
    // intercepted or dropped by the Steam -applaunch mechanism.
    const dayzBE  = path.join(dayzDir, 'DayZ_BE.exe');
    const dayzExe = path.join(dayzDir, 'DayZ.exe');
    const launchExe = fs.existsSync(dayzBE) ? dayzBE : dayzExe;

    if (!fs.existsSync(launchExe)) {
      resolve({ success: false, error: `DayZ executable not found in: ${dayzDir}` });
      return;
    }

    // Build mod paths from all Steam libraries
    const modPaths = [];
    let orderedMods = [];
    const libraries = getSteamLibraries(steamPath);
    if (mods && mods.length > 0) {
      const rawIds     = mods.map(id => String(id).trim()).filter(Boolean);
      orderedMods = applyModLoadOrder(rawIds);
      const priorityMoved = MOD_LOAD_PRIORITY.filter(id => orderedMods.includes(id));

      log.info(`[Launch] Mod IDs from server (${rawIds.length}): ${rawIds.join(', ')}`);
      if (priorityMoved.length > 0) {
        log.info(`[Launch] Priority mods detected and moved to front: ${priorityMoved.join(', ')}`);
        log.info(`[Launch] Final order (first 10): ${orderedMods.slice(0, 10).join(', ')}`);
      } else {
        log.warn(`[Launch] No priority mods found in server list — CF/Expansion IDs may be missing from server report`);
      }

      // Frameworks that are passive, safe to inject, and commonly omitted from server
      // mod lists even though installed mods require them. Iterating [Dabs, CF] with
      // unshift means Dabs lands at 0 first, then CF pushes it to 1 → CF, Dabs, rest.
      //
      // CF is always safe — every server expects it.
      // Dabs is an Expansion dependency only — injecting it on non-Expansion servers
      // can cause the server to reject the connecting client.
      const EXPANSION_MOD_IDS = new Set([
        '2116157322', // DayZ Expansion Licensed
        '2291785437', // DayZ Expansion Core
        '2572331007', // DayZ Expansion Bundle
        '2291785308', // DayZ Expansion Animations
        '2793893086', // DayZ Expansion Animations alt
        '2576460232', // DayZ Expansion Core alt
        '2792984177', // DayZ Expansion Navigation
        '2792984722', // DayZ Expansion Book
      ]);
      const IMPLICIT_FRAMEWORKS = [
        {
          id: '2545327648', name: 'Dabs Framework', alwaysInject: false,
          condition: (mods) => mods.some(id => EXPANSION_MOD_IDS.has(id)),
        },
        { id: '1559212036', name: 'CF', alwaysInject: true },
      ];
      for (const fw of IMPLICIT_FRAMEWORKS) {
        if (orderedMods.includes(fw.id)) continue;
        if (!fw.alwaysInject && fw.condition && !fw.condition(orderedMods)) {
          log.info(`[Launch] Skipping ${fw.name} injection — no dependent mods on this server`);
          continue;
        }
        for (const lib of libraries) {
          const candidate = path.join(lib, 'steamapps', 'workshop', 'content', '221100', fw.id);
          if (fs.existsSync(candidate)) {
            orderedMods.unshift(fw.id);
            log.warn(`[Launch] ${fw.name} (${fw.id}) not in server mod list but installed locally — injecting at position 0`);
            break;
          }
        }
      }

      for (const modId of orderedMods) {
        let found = false;
        for (const lib of libraries) {
          const modDir = path.join(lib, 'steamapps', 'workshop', 'content', '221100', String(modId));
          if (fs.existsSync(modDir)) {
            modPaths.push(modDir);
            found = true;
            break;
          }
        }
        if (!found) {
          log.warn(`[Launch] Mod ${modId} not found in any Steam library, skipping`);
        }
      }
    }

    // Build game arguments (matching community launcher conventions)
    const gameArgs = [
      `-connect=${ip}`,
    ];
    if (port) {
      gameArgs.push(`-port=${port}`);
    }
    if (modPaths.length > 0) {
      gameArgs.push(`-mod=${modPaths.join(';')}`);
    }
    // Standard flags used by all community DayZ launchers:
    // -nosplash   — skips Bohemia Interactive splash screen
    // -nolauncher — tells DayZ not to re-invoke the Steam launcher
    // Note: -world=empty was removed — it skips the menu world load but conflicts with
    // servers that specify their own world, causing connection rejections.
    // Users who want it can add it via the Additional Parameters field in Settings.
    gameArgs.push('-nosplash', '-nolauncher');

    const additionalParams = settings.additionalParameters || '';
    if (additionalParams.trim()) {
      const extra = additionalParams.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
      gameArgs.push(...extra.map(arg => arg.replace(/^"(.*)"$/, '$1')));
    }

    log.info('[Launch] Executable:', launchExe);
    log.info('[Launch] Steam libraries checked:', libraries);
    log.info('[Launch] Mods resolved:', modPaths.length, 'of', mods ? mods.length : 0, 'requested');
    if (mods && mods.length > 0 && modPaths.length < mods.length) {
      const unresolved = mods.filter(id => !modPaths.some(p => p.endsWith(String(id))));
      log.warn('[Launch] Unresolved mod IDs (not found on disk):', unresolved);
    }
    if (mods && mods.length > 0 && modPaths.length === 0) {
      log.error('[Launch] BLOCKED: mods were requested but none resolved to valid paths on disk.');
      log.error('[Launch] Requested mod IDs:', mods);
      return resolve({
        success: false,
        error: `None of the ${mods.length} required mod${mods.length !== 1 ? 's' : ''} could be found on disk.\n` +
               `Checked ${libraries.length} Steam librar${libraries.length === 1 ? 'y' : 'ies'}:\n` +
               libraries.join('\n') + '\n\n' +
               `Verify your Steam path is correct in Settings.`,
      });
    }
    log.info('[Launch] Arguments:', gameArgs.join(' '));

    try {
      const proc = spawn(launchExe, gameArgs, {
        detached: true,
        stdio: 'ignore',
        cwd: dayzDir, // Run from the DayZ directory so relative paths resolve correctly
      });

      proc.unref();

      proc.on('error', (err) => {
        log.error('[Launch] Spawn error:', err.message);
        resolve({ success: false, error: `Failed to launch: ${err.message}` });
      });

      proc.on('spawn', () => {
        log.info('[Launch] DayZ_BE.exe launched with', modPaths.length, 'mods');
        resolve({ success: true, launchedMods: orderedMods });
      });

      setTimeout(() => {
        resolve({ success: true, launchedMods: orderedMods, warning: 'Launch command sent (no confirmation received)' });
      }, 5000);
    } catch (err) {
      log.error('[Launch] Exception:', err.message);
      resolve({ success: false, error: `Launch error: ${err.message}` });
    }
  });
}

/**
 * Parse appmanifest_221100.acf from any Steam library to get the local DayZ build ID.
 * Note: ACF uses mixed casing — buildid is lowercase, LastUpdated is PascalCase.
 * Returns { buildid: string, lastUpdated: number } or null if DayZ is not found.
 */
function getLocalDayZBuild(steamPath) {
  const libraries = getSteamLibraries(steamPath);
  for (const lib of libraries) {
    const manifestPath = path.join(lib, 'steamapps', 'appmanifest_221100.acf');
    const parsed = readVdf(manifestPath);
    if (!parsed) continue;

    const state = parsed?.AppState;
    if (!state) continue;

    // buildid is lowercase in the file; LastUpdated is PascalCase — Steam ACF has mixed casing
    const buildid = state.buildid ?? state.BuildId ?? state.buildId ?? null;
    const lastUpdated = parseInt(state.LastUpdated ?? state.lastupdated ?? '0', 10);

    if (buildid) {
      log.info(`[Steam] Local DayZ build: ${buildid} (lastUpdated: ${lastUpdated})`);
      return { buildid: String(buildid), lastUpdated };
    }
  }
  log.warn('[Steam] appmanifest_221100.acf not found in any library');
  return null;
}

module.exports = {
  findSteamPath,
  findDayZPath,
  getSteamLibraries,
  launchDayZWithMods,
  getLocalDayZBuild,
};
