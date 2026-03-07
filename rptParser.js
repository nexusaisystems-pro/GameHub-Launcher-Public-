const fs = require('fs');
const path = require('path');

function findLatestRpt() {
  try {
    const dayZDir = path.join(process.env.LOCALAPPDATA || '', 'DayZ');
    if (!fs.existsSync(dayZDir)) return null;

    const files = fs.readdirSync(dayZDir)
      .filter(f => f.toUpperCase().endsWith('.RPT'))
      .map(f => {
        const full = path.join(dayZDir, f);
        try {
          const stat = fs.statSync(full);
          return { full, mtime: stat.mtimeMs };
        } catch (_) {
          return null;
        }
      })
      .filter(Boolean);

    if (files.length === 0) return null;
    files.sort((a, b) => b.mtime - a.mtime);
    return files[0];
  } catch (_) {
    return null;
  }
}

function parseRptLog(content) {
  try {
    const lines = content.split('\n');

    // Extract connect address from command-line header
    // Matches: == "... -connect=1.2.3.4 -port=2302 ..."
    let connectAddress = null;
    const connectMatch = content.match(/-connect=([\d.]+)\s+-port=(\d+)/);
    if (connectMatch) {
      connectAddress = `${connectMatch[1]}:${connectMatch[2]}`;
    }

    // Missing mods: lines containing #STR_ve_missing_pbo
    // Format: (#STR_ve_missing_pbo\n(C:\...\221100\<ID>\addons\<Name>.pbo))
    const missingMods = [];
    const missingRegex = /\\221100\\(\d+)\\[^\n]*?\\([^\\]+\.pbo)/gi;
    let mMatch;
    // Only scan near #STR_ve_missing_pbo lines
    const missingSection = content.match(/#STR_ve_missing_pbo[\s\S]{0,500}/g) || [];
    for (const section of missingSection) {
      while ((mMatch = missingRegex.exec(section)) !== null) {
        missingMods.push({ workshopId: mMatch[1], pboName: mMatch[2] });
      }
      missingRegex.lastIndex = 0;
    }

    // Deduplicate missing mods by workshopId+pboName
    const seenMissing = new Set();
    const uniqueMissing = missingMods.filter(m => {
      const key = `${m.workshopId}:${m.pboName}`;
      if (seenMissing.has(key)) return false;
      seenMissing.add(key);
      return true;
    });

    // Errors: [ErrorModuleHandler] :: Error thrown: 0xXXXXXXXX (Mod1; Mod2)
    const errors = [];
    const errorRegex = /\[ErrorModuleHandler\] :: Error thrown:\s*(0x[0-9A-Fa-f]+)\s*(?:\(([^)]*)\))?/g;
    let eMatch;
    while ((eMatch = errorRegex.exec(content)) !== null) {
      const code = eMatch[1];
      const modStr = eMatch[2] || '';
      const mods = modStr
        .split(';')
        .map(s => s.trim())
        .filter(Boolean);
      errors.push({ code, mods });
    }

    // Crashed: game didn't exit cleanly
    const crashed = !content.includes('--- Termination successfully completed ---');

    return { connectAddress, missingMods: uniqueMissing, errors, crashed, raw: content };
  } catch (_) {
    return { connectAddress: null, missingMods: [], errors: [], crashed: false, raw: content };
  }
}

module.exports = { findLatestRpt, parseRptLog };
