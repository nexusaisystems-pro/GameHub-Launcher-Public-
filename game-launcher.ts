import * as path from 'path';
import * as fs from 'fs';
import { spawn } from 'child_process';

export interface LaunchConfig {
  serverAddress: string;
  serverPort: number;
  modList: string[];
  dayzPath: string;
  useBattlEye: boolean;
  profileName?: string;
  extraParams?: string[];
}

export interface LaunchResult {
  success: boolean;
  pid?: number;
  executable: string;
  args: string[];
  error?: string;
}

const DAYZ_EXECUTABLES = {
  battleye: 'DayZ_BE.exe',
  standard: 'DayZ_x64.exe',
};

function findDayZPath(): string | null {
  const possiblePaths = [
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Steam', 'steamapps', 'common', 'DayZ'),
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Steam', 'steamapps', 'common', 'DayZ'),
    'D:\\SteamLibrary\\steamapps\\common\\DayZ',
    'D:\\Steam\\steamapps\\common\\DayZ',
    'E:\\SteamLibrary\\steamapps\\common\\DayZ',
    'E:\\Steam\\steamapps\\common\\DayZ',
  ];

  for (const p of possiblePaths) {
    const exePath = path.join(p, DAYZ_EXECUTABLES.battleye);
    if (fs.existsSync(exePath)) return p;

    const altExePath = path.join(p, DAYZ_EXECUTABLES.standard);
    if (fs.existsSync(altExePath)) return p;
  }

  return null;
}

function buildModParameter(modList: string[], dayzPath: string): string {
  if (modList.length === 0) return '';

  const modPaths = modList.map(workshopId => {
    const modDirName = `@${workshopId}`;
    const modPath = path.join(dayzPath, 'GameHubMods', modDirName);
    if (fs.existsSync(modPath)) {
      return modPath;
    }
    return modDirName;
  });

  return `-mod=${modPaths.join(';')}`;
}

function buildLaunchArgs(config: LaunchConfig): string[] {
  const args: string[] = [];
  const [ip, portStr] = config.serverAddress.split(':');
  const port = config.serverPort || parseInt(portStr, 10) || 2302;

  args.push(`-connect=${ip}`);
  args.push(`-port=${port}`);

  if (config.modList.length > 0) {
    args.push(buildModParameter(config.modList, config.dayzPath));
  }

  args.push('-nosplash');
  args.push('-noPause');

  if (config.profileName) {
    args.push(`-name=${config.profileName}`);
  }

  if (config.extraParams) {
    args.push(...config.extraParams);
  }

  return args.filter(Boolean);
}

export function copyBikeys(modList: string[], dayzPath: string): { copied: number; errors: string[] } {
  const keysDir = path.join(dayzPath, 'Keys');
  const errors: string[] = [];
  let copied = 0;

  if (!fs.existsSync(keysDir)) {
    try {
      fs.mkdirSync(keysDir, { recursive: true });
    } catch (err: any) {
      return { copied: 0, errors: [`Failed to create Keys directory: ${err.message}`] };
    }
  }

  for (const workshopId of modList) {
    const modKeysDir = path.join(dayzPath, 'GameHubMods', `@${workshopId}`, 'Keys');
    const altKeysDir = path.join(dayzPath, 'GameHubMods', `@${workshopId}`, 'keys');

    const sourceDir = fs.existsSync(modKeysDir) ? modKeysDir : (fs.existsSync(altKeysDir) ? altKeysDir : null);
    if (!sourceDir) continue;

    try {
      const keyFiles = fs.readdirSync(sourceDir).filter(f => f.endsWith('.bikey'));
      for (const keyFile of keyFiles) {
        const src = path.join(sourceDir, keyFile);
        const dest = path.join(keysDir, keyFile);

        if (!fs.existsSync(dest)) {
          fs.copyFileSync(src, dest);
          copied++;
          console.log(`[Launcher] Copied bikey: ${keyFile}`);
        }
      }
    } catch (err: any) {
      errors.push(`Failed to copy keys for mod ${workshopId}: ${err.message}`);
    }
  }

  return { copied, errors };
}

export function launchDayZ(config: LaunchConfig): LaunchResult {
  const dayzPath = config.dayzPath || findDayZPath();

  if (!dayzPath) {
    return {
      success: false,
      executable: '',
      args: [],
      error: 'DayZ installation not found. Please set the DayZ path in settings.',
    };
  }

  const execName = config.useBattlEye ? DAYZ_EXECUTABLES.battleye : DAYZ_EXECUTABLES.standard;
  let execPath = path.join(dayzPath, execName);

  if (!fs.existsSync(execPath)) {
    const fallbackExec = config.useBattlEye ? DAYZ_EXECUTABLES.standard : DAYZ_EXECUTABLES.battleye;
    const fallbackPath = path.join(dayzPath, fallbackExec);

    if (!fs.existsSync(fallbackPath)) {
      return {
        success: false,
        executable: execPath,
        args: [],
        error: `DayZ executable not found at ${execPath}`,
      };
    }

    console.log(`[Launcher] Primary executable not found, using fallback: ${fallbackExec}`);
    execPath = fallbackPath;
  }

  const configWithPath = { ...config, dayzPath };

  if (config.modList.length > 0) {
    console.log(`[Launcher] Copying bikeys for ${config.modList.length} mods...`);
    const bikeyResult = copyBikeys(config.modList, dayzPath);
    console.log(`[Launcher] Copied ${bikeyResult.copied} bikeys, ${bikeyResult.errors.length} errors`);
    if (bikeyResult.errors.length > 0) {
      console.warn('[Launcher] Bikey copy errors:', bikeyResult.errors);
    }
  }

  const args = buildLaunchArgs(configWithPath);

  console.log(`[Launcher] Launching: ${execPath}`);
  console.log(`[Launcher] Args: ${args.join(' ')}`);

  try {
    const child = spawn(execPath, args, {
      detached: true,
      stdio: 'ignore',
      cwd: dayzPath,
    });

    child.unref();

    return {
      success: true,
      pid: child.pid,
      executable: execPath,
      args,
    };
  } catch (error: any) {
    return {
      success: false,
      executable: execPath,
      args,
      error: `Failed to launch DayZ: ${error.message}`,
    };
  }
}

export function launchDayZWithAddress(
  serverAddress: string,
  modIds: string[],
  options: {
    dayzPath?: string;
    useBattlEye?: boolean;
    profileName?: string;
  } = {}
): LaunchResult {
  const [ip, portStr] = serverAddress.split(':');
  const port = parseInt(portStr, 10) || 2302;

  return launchDayZ({
    serverAddress: ip,
    serverPort: port,
    modList: modIds,
    dayzPath: options.dayzPath || findDayZPath() || '',
    useBattlEye: options.useBattlEye ?? true,
    profileName: options.profileName,
  });
}
