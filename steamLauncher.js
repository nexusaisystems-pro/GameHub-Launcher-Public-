const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const log = require('electron-log');

const DEFAULT_STEAM_PATHS = [
  'C:\\Program Files (x86)\\Steam\\steam.exe',
  'C:\\Program Files\\Steam\\steam.exe',
  'D:\\Steam\\steam.exe',
  'E:\\Steam\\steam.exe',
];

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
    const dayzPath = settings.dayzPath;

    if (!steamPath) {
      resolve({ success: false, error: 'Steam path not set. Please configure it in Settings.' });
      return;
    }

    const steamExe = path.join(steamPath, 'steam.exe');
    if (!fs.existsSync(steamExe)) {
      resolve({ success: false, error: `Steam not found at: ${steamExe}` });
      return;
    }

    const gameArgs = [];
    gameArgs.push(`-connect=${ip}`);
    if (port) {
      gameArgs.push(`-port=${port}`);
    }

    if (mods && mods.length > 0) {
      const libraries = getSteamLibraries(steamPath);
      const modPaths = [];

      for (const modId of mods) {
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

      if (modPaths.length > 0) {
        gameArgs.push(`-mod=${modPaths.join(';')}`);
      }
    }

    const additionalParams = settings.additionalParameters || '';
    if (additionalParams.trim()) {
      const extra = additionalParams.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
      gameArgs.push(...extra.map(arg => arg.replace(/^"(.*)"$/, '$1')));
    }

    // Launch via Steam with -nolauncher to bypass the DayZ launcher UI.
    // DayZ_BE.exe cannot be spawned directly — it requires Steam as its parent
    // process to initialise BattleEye correctly, so we always go through Steam.
    // The -nolauncher flag suppresses the DayZ launcher and passes the args
    // (-connect, -port, -mod) straight through to the game executable.
    const launchExe = steamExe;
    const launchArgs = ['-applaunch', '221100', '-nolauncher', ...gameArgs];

    log.info('[Launch] Executable:', launchExe);
    log.info('[Launch] Arguments:', launchArgs.join(' '));

    try {
      const proc = spawn(launchExe, launchArgs, {
        detached: true,
        stdio: 'ignore',
      });

      proc.unref();

      proc.on('error', (err) => {
        log.error('[Launch] Spawn error:', err.message);
        resolve({ success: false, error: `Failed to launch: ${err.message}` });
      });

      proc.on('spawn', () => {
        log.info('[Launch] DayZ launched successfully via Steam -nolauncher');
        resolve({ success: true });
      });

      setTimeout(() => {
        resolve({ success: true, warning: 'Launch command sent (no confirmation received)' });
      }, 5000);
    } catch (err) {
      log.error('[Launch] Exception:', err.message);
      resolve({ success: false, error: `Launch error: ${err.message}` });
    }
  });
}

module.exports = {
  findSteamPath,
  findDayZPath,
  getSteamLibraries,
  launchDayZWithMods,
};
