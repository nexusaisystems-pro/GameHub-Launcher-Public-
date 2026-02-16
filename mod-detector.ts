import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

export interface InstalledMod {
  workshopId: string;
  name: string;
  path: string;
  size: number;
  lastModified: number;
}

export interface ModScanResult {
  success: boolean;
  mods: InstalledMod[];
  totalSize: number;
  scanPath: string;
  error?: string;
}

const STEAM_WORKSHOP_APP_ID = '221100'; // DayZ

function findSteamPath(): string | null {
  const platform = os.platform();

  if (platform === 'win32') {
    const possiblePaths = [
      path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Steam'),
      path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Steam'),
      'D:\\Steam',
      'D:\\SteamLibrary',
      'E:\\Steam',
      'E:\\SteamLibrary',
    ];

    for (const steamPath of possiblePaths) {
      if (fs.existsSync(steamPath)) {
        return steamPath;
      }
    }
  }

  return null;
}

function findSteamLibraryFolders(steamPath: string): string[] {
  const libraries: string[] = [steamPath];

  const libraryFoldersFile = path.join(steamPath, 'steamapps', 'libraryfolders.vdf');
  if (!fs.existsSync(libraryFoldersFile)) return libraries;

  try {
    const content = fs.readFileSync(libraryFoldersFile, 'utf-8');
    const pathMatches = content.match(/"path"\s+"([^"]+)"/g);
    if (pathMatches) {
      for (const match of pathMatches) {
        const pathValue = match.match(/"path"\s+"([^"]+)"/)?.[1];
        if (pathValue) {
          const normalized = pathValue.replace(/\\\\/g, '\\');
          if (fs.existsSync(normalized) && !libraries.includes(normalized)) {
            libraries.push(normalized);
          }
        }
      }
    }
  } catch (err) {
    console.error('[ModDetector] Error reading library folders:', err);
  }

  return libraries;
}

function getWorkshopModsPath(libraryPath: string): string {
  return path.join(libraryPath, 'steamapps', 'workshop', 'content', STEAM_WORKSHOP_APP_ID);
}

function getDirSize(dirPath: string): number {
  let size = 0;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isFile()) {
        size += fs.statSync(fullPath).size;
      } else if (entry.isDirectory()) {
        size += getDirSize(fullPath);
      }
    }
  } catch {
    // Permission denied or other error
  }
  return size;
}

function extractModName(modPath: string, workshopId: string): string {
  const metaFile = path.join(modPath, 'meta.cpp');
  if (fs.existsSync(metaFile)) {
    try {
      const content = fs.readFileSync(metaFile, 'utf-8');
      const nameMatch = content.match(/name\s*=\s*"([^"]+)"/);
      if (nameMatch) return nameMatch[1];
    } catch {
      // Ignore read errors
    }
  }

  const modCppFile = path.join(modPath, 'mod.cpp');
  if (fs.existsSync(modCppFile)) {
    try {
      const content = fs.readFileSync(modCppFile, 'utf-8');
      const nameMatch = content.match(/name\s*=\s*"([^"]+)"/);
      if (nameMatch) return nameMatch[1];
    } catch {
      // Ignore read errors
    }
  }

  return `Mod_${workshopId}`;
}

export function getInstalledMods(customSteamPath?: string): ModScanResult {
  try {
    const steamPath = customSteamPath || findSteamPath();
    if (!steamPath) {
      return {
        success: false,
        mods: [],
        totalSize: 0,
        scanPath: '',
        error: 'Steam installation not found',
      };
    }

    const libraries = findSteamLibraryFolders(steamPath);
    const allMods: InstalledMod[] = [];
    const scannedPaths: string[] = [];

    for (const library of libraries) {
      const workshopPath = getWorkshopModsPath(library);
      scannedPaths.push(workshopPath);

      if (!fs.existsSync(workshopPath)) continue;

      const entries = fs.readdirSync(workshopPath, { withFileTypes: true });

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;

        const workshopId = entry.name;
        if (!/^\d+$/.test(workshopId)) continue;

        const modPath = path.join(workshopPath, workshopId);
        const stat = fs.statSync(modPath);
        const size = getDirSize(modPath);
        const modName = extractModName(modPath, workshopId);

        allMods.push({
          workshopId,
          name: modName,
          path: modPath,
          size,
          lastModified: stat.mtimeMs,
        });
      }
    }

    const totalSize = allMods.reduce((sum, mod) => sum + mod.size, 0);

    return {
      success: true,
      mods: allMods,
      totalSize,
      scanPath: scannedPaths.join('; '),
    };
  } catch (error: any) {
    return {
      success: false,
      mods: [],
      totalSize: 0,
      scanPath: '',
      error: error.message || 'Failed to scan mods',
    };
  }
}

export function isModInstalled(workshopId: string, customSteamPath?: string): boolean {
  const result = getInstalledMods(customSteamPath);
  return result.mods.some(mod => mod.workshopId === workshopId);
}

export function getInstalledModIds(customSteamPath?: string): string[] {
  const result = getInstalledMods(customSteamPath);
  return result.mods.map(mod => mod.workshopId);
}
