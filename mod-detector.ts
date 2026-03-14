import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

let _cachedScanResult: ModScanResult | null = null;
let _cacheTimestamp = 0;
const SCAN_CACHE_TTL = 30_000;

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

async function getDirSize(dirPath: string): Promise<number> {
  let size = 0;
  try {
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    await Promise.all(entries.map(async (entry) => {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isFile()) {
        const stat = await fs.promises.stat(fullPath).catch(() => null);
        if (stat) size += stat.size;
      } else if (entry.isDirectory()) {
        size += await getDirSize(fullPath);
      }
    }));
  } catch {
    // Permission denied or other error
  }
  return size;
}

async function extractModName(modPath: string, workshopId: string): Promise<string> {
  for (const filename of ['meta.cpp', 'mod.cpp']) {
    const file = path.join(modPath, filename);
    try {
      const content = await fs.promises.readFile(file, 'utf-8');
      const nameMatch = content.match(/name\s*=\s*"([^"]+)"/);
      if (nameMatch) return nameMatch[1];
    } catch {
      // File not found or unreadable — try next
    }
  }
  return `Mod_${workshopId}`;
}

export async function getInstalledMods(customSteamPath?: string, forceRefresh = false): Promise<ModScanResult> {
  if (!forceRefresh && _cachedScanResult && Date.now() - _cacheTimestamp < SCAN_CACHE_TTL) {
    return _cachedScanResult;
  }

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

      await Promise.all(entries.map(async (entry) => {
        if (!entry.isDirectory()) return;
        const workshopId = entry.name;
        if (!/^\d+$/.test(workshopId)) return;

        const modPath = path.join(workshopPath, workshopId);
        const [stat, size, modName] = await Promise.all([
          fs.promises.stat(modPath).catch(() => null),
          getDirSize(modPath),
          extractModName(modPath, workshopId),
        ]);

        if (!stat) return;
        allMods.push({
          workshopId,
          name: modName,
          path: modPath,
          size,
          lastModified: stat.mtimeMs,
        });
      }));
    }

    const totalSize = allMods.reduce((sum, mod) => sum + mod.size, 0);

    const result: ModScanResult = {
      success: true,
      mods: allMods,
      totalSize,
      scanPath: scannedPaths.join('; '),
    };
    _cachedScanResult = result;
    _cacheTimestamp = Date.now();
    return result;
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

export async function isModInstalled(workshopId: string, customSteamPath?: string): Promise<boolean> {
  const result = await getInstalledMods(customSteamPath);
  return result.mods.some(mod => mod.workshopId === workshopId);
}

export async function getInstalledModIds(customSteamPath?: string): Promise<string[]> {
  const result = await getInstalledMods(customSteamPath);
  return result.mods.map(mod => mod.workshopId);
}
