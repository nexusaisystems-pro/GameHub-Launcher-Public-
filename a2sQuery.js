const dgram = require('dgram');
const https = require('https');
const log = require('electron-log');

const A2S_RULES_REQUEST = Buffer.from([
  0xFF, 0xFF, 0xFF, 0xFF,
  0x56,
  0xFF, 0xFF, 0xFF, 0xFF,
]);

// ─── In-memory DZSA cache ─────────────────────────────────────────────────────
// Key: "ip:queryPort", value: { workshopIds: string[], timestamp: number }
const dzsaCache = new Map();
const DZSA_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const binaryKeyFlaggedIps = new Set(); // dedup binary-rule warnings per session

function rawA2SRulesQuery(ip, queryPort, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;
    let challengeReceived = false;

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch (_) {}
      if (err) reject(err);
      else resolve(result);
    };

    const timer = setTimeout(() => {
      finish(new Error(`A2S_RULES timeout on ${ip}:${queryPort}`));
    }, timeoutMs);

    socket.on('error', (err) => finish(err));

    socket.on('message', (msg) => {
      if (settled) return;

      if (msg.length < 5) {
        finish(new Error('Response too short'));
        return;
      }

      const header = msg.readInt32LE(0);
      if (header !== -1) {
        finish(new Error('Multi-packet response not supported'));
        return;
      }

      const type = msg[4];

      // Challenge response — resend with actual challenge
      if (type === 0x41) {
        if (challengeReceived) return;
        challengeReceived = true;
        const challenge = msg.slice(5, 9);
        const packet = Buffer.concat([
          Buffer.from([0xFF, 0xFF, 0xFF, 0xFF, 0x56]),
          challenge,
        ]);
        socket.send(packet, 0, packet.length, queryPort, ip, (err) => {
          if (err) finish(err);
        });
        return;
      }

      // Rules response
      if (type === 0x45) {
        try {
          const rules = parseRulesResponse(msg);
          finish(null, rules);
        } catch (err) {
          finish(err);
        }
        return;
      }

      finish(new Error(`Unexpected response type: 0x${type.toString(16)}`));
    });

    socket.send(A2S_RULES_REQUEST, 0, A2S_RULES_REQUEST.length, queryPort, ip, (err) => {
      if (err) finish(err);
    });
  });
}

function parseRulesResponse(buf) {
  let offset = 5;

  if (offset + 2 > buf.length) throw new Error('Rules response too short for count');
  const count = buf.readUInt16LE(offset);
  offset += 2;

  const rules = new Map();

  function readString() {
    const start = offset;
    while (offset < buf.length && buf[offset] !== 0) offset++;
    const str = buf.toString('utf8', start, offset);
    offset++;
    return str;
  }

  for (let i = 0; i < count && offset < buf.length; i++) {
    const key = readString();
    const value = readString();
    rules.set(key, value);
  }

  return rules;
}

// A2S_INFO request — "Source Engine Query\0" payload
const A2S_INFO_REQUEST = Buffer.concat([
  Buffer.from([0xFF, 0xFF, 0xFF, 0xFF, 0x54]),
  Buffer.from('Source Engine Query\x00'),
]);

function rawA2SInfoQuery(ip, queryPort, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch (_) {}
      resolve(result);
    };

    const timer = setTimeout(() => finish({ gamePort: null }), timeoutMs);

    socket.on('error', () => finish({ gamePort: null }));

    socket.on('message', (msg) => {
      if (settled) return;
      try {
        if (msg.length < 6) return finish({ gamePort: null });
        const header = msg.readInt32LE(0);
        if (header !== -1) return finish({ gamePort: null });
        if (msg[4] !== 0x49) return finish({ gamePort: null }); // not A2S_INFO response

        // Offset-advancing parser — strings are null-terminated, can contain any bytes
        let off = 5;
        const readStr = () => {
          const start = off;
          while (off < msg.length && msg[off] !== 0) off++;
          off++; // skip null terminator
          return msg.slice(start, off - 1).toString('utf8');
        };
        const readByte = () => (off < msg.length ? msg[off++] : 0);
        const readShort = () => { const v = msg.readUInt16LE(off); off += 2; return v; };

        readByte();       // protocol
        readStr();        // name
        readStr();        // map
        readStr();        // folder
        readStr();        // game
        readShort();      // id (AppID)
        readByte();       // players
        readByte();       // maxplayers
        readByte();       // bots
        readByte();       // server_type
        readByte();       // environment
        readByte();       // visibility
        readByte();       // vac
        readStr();        // version
        if (off >= msg.length) return finish({ gamePort: null });
        const edf = readByte(); // Extra Data Flag
        if (edf & 0x80) {
          const gamePort = readShort();
          return finish({ gamePort });
        }
        finish({ gamePort: null });
      } catch (_) {
        finish({ gamePort: null });
      }
    });

    socket.send(A2S_INFO_REQUEST, 0, A2S_INFO_REQUEST.length, queryPort, ip, (err) => {
      if (err) finish({ gamePort: null });
    });
  });
}

async function tryQueryPort(ip, queryPort, expectedGamePort, timeoutMs) {
  // Run A2S_RULES and A2S_INFO in parallel.
  // INFO probe is wrapped so its failure never rejects the pair.
  const [rules, info] = await Promise.all([
    rawA2SRulesQuery(ip, queryPort, timeoutMs),
    rawA2SInfoQuery(ip, queryPort, 2000).catch(() => ({ gamePort: null })),
  ]);

  // Cross-validate: if INFO returned a game port and it doesn't match, this is the wrong server
  if (info.gamePort !== null && info.gamePort !== expectedGamePort) {
    throw new Error(
      `Wrong server on port ${queryPort}: expected game port ${expectedGamePort}, got ${info.gamePort}`
    );
  }

  return { rules, port: queryPort };
}

// ─── DZSA API fallback ────────────────────────────────────────────────────────

function fetchDzsaJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DZSA request timed out')), timeoutMs);
    const req = https.get(url, {
      headers: {
        'User-Agent': 'GameHubLauncher/1.0',
        'Accept': 'application/json',
      },
    }, (res) => {
      if (res.statusCode !== 200) {
        clearTimeout(timer);
        reject(new Error(`DZSA HTTP ${res.statusCode}`));
        return;
      }
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        clearTimeout(timer);
        try { resolve(JSON.parse(raw)); }
        catch (e) { reject(new Error('DZSA JSON parse error')); }
      });
    });
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

let _dzsaShapeLogged = false;

function extractDzsaWorkshopIds(data) {
  if (!_dzsaShapeLogged) {
    log.info('[DZSA] Response shape:', JSON.stringify(data).slice(0, 300));
    _dzsaShapeLogged = true;
  }

  // Reject any non-success response (banned, rate-limited, server error, etc.)
  if (data?.status !== 0 || data?.error) {
    throw new Error(`DZSA rejected: ${data?.error ?? 'status=' + data?.status}`);
  }

  // Handle various known DZSA response shapes
  const mods =
    data?.result?.mods ||
    data?.mods ||
    data?.result?.modList ||
    data?.modList ||
    [];

  const ids = [];
  for (const mod of mods) {
    const id =
      mod?.workshopId ||
      mod?.workshopID ||
      mod?.steamWorkshopId ||
      mod?.steamWorkshopID ||
      mod?.id ||
      null;
    if (id) ids.push(String(id));
  }

  // Fallback: DZSA sometimes returns a flat comma-separated string
  if (ids.length === 0) {
    const raw =
      data?.result?.mods ||
      data?.result?.modIds ||
      data?.modIds ||
      null;
    if (typeof raw === 'string') {
      raw.split(',').map(s => s.trim()).filter(s => /^\d+$/.test(s)).forEach(id => ids.push(id));
    }
  }

  return ids;
}

function extractWorkshopIdsFromEntry(entry) {
  const mods = entry?.mods || entry?.modList || entry?.workshopMods || [];
  if (!Array.isArray(mods)) return [];
  return mods
    .map(m => String(m?.steamWorkshopId || m?.workshopId || m?.workshopID || m?.id || m || '').trim())
    .filter(id => /^\d{6,}$/.test(id));
}

async function searchDzsaByName(serverName) {
  const trimmed = (serverName || '').trim();
  if (!trimmed) return null;
  const encoded = encodeURIComponent(trimmed);
  const url = `https://dayzsalauncher.com/api/v1/search?name=${encoded}`;
  log.info(`[DZSA] Name search: ${url}`);
  const data = await fetchDzsaJson(url, 8000);
  log.info('[DZSA] Name search response shape:', JSON.stringify(data).slice(0, 300));

  const results = Array.isArray(data?.result) ? data.result
                : data?.result ? [data.result]
                : [];

  for (const entry of results) {
    const ids = extractWorkshopIdsFromEntry(entry);
    if (ids.length > 0) return { workshopIds: ids };
  }
  return null;
}

async function tryDzsaPort(ip, queryPort) {
  const cacheKey = `${ip}:${queryPort}`;
  const cached = dzsaCache.get(cacheKey);
  if (cached && (Date.now() - cached.timestamp) < DZSA_CACHE_TTL_MS) {
    log.info(`[DZSA] Cache hit for ${ip}:${queryPort} (${cached.workshopIds.length} mods)`);
    return { workshopIds: cached.workshopIds, port: queryPort, gamePort: cached.gamePort ?? null, fromCache: true };
  }

  const url = `https://dayzsalauncher.com/api/v1/query/${ip}/${queryPort}`;
  const data = await fetchDzsaJson(url, 5000);
  const workshopIds = extractDzsaWorkshopIds(data);
  const gamePort = data?.result?.gamePort ?? null;

  dzsaCache.set(cacheKey, { workshopIds, gamePort, timestamp: Date.now() });
  return { workshopIds, port: queryPort, gamePort };
}

async function queryDzsaFallback(ip, candidatePorts, expectedGamePort) {
  // Use allSettled so every result is available for gamePort validation
  const results = await Promise.allSettled(
    candidatePorts.map(qp => tryDzsaPort(ip, qp))
  );

  // Separate successes from failures and log failures
  const successes = results
    .map((r, i) => ({ result: r, qp: candidatePorts[i] }))
    .filter(({ result, qp }) => {
      if (result.status === 'rejected') {
        log.warn(`[DZSA] Port ${qp} failed for ${ip}: ${result.reason?.message ?? result.reason}`);
        return false;
      }
      return true;
    })
    .map(({ result }) => result.value);

  if (successes.length === 0) {
    log.warn(`[DZSA] All ports failed for ${ip}`);

    // Last-resort: try the game port directly — this is what DZSA's own launcher does.
    // Servers that block all UDP A2S query ports are often still reachable this way.
    // tryDzsaPort uses fetchDzsaJson with a 5s timeout — no hanging risk on dead servers.
    if (expectedGamePort) {
      try {
        log.info(`[DZSA] Trying game port directly: ${ip}:${expectedGamePort}`);
        const gamePortResult = await tryDzsaPort(ip, expectedGamePort);
        if (gamePortResult.workshopIds.length > 0) {
          log.info(`[DZSA] Game port success: ${ip}:${expectedGamePort} (${gamePortResult.workshopIds.length} mods)`);
          return { workshopIds: gamePortResult.workshopIds, port: expectedGamePort };
        }
        // 0 mods = either a vanilla server or DZSA has no record of this server.
        // Either way, fall through to the banned check and return null.
        log.warn(`[DZSA] Game port ${expectedGamePort} returned 0 mods for ${ip} — vanilla server or unknown to DZSA`);
      } catch (err) {
        log.warn(`[DZSA] Game port ${expectedGamePort} failed for ${ip}: ${err.message}`);
      }
    }

    const anyBanned = results.some(r =>
      r.status === 'rejected' && /banned/i.test(r.reason?.message ?? '')
    );
    if (anyBanned) {
      log.warn(`[DZSA] Server ${ip} is flagged as banned on DZSA`);
      return { dzsaBanned: true, workshopIds: [], port: null };
    }
    return null;
  }

  // Prefer a result whose gamePort matches the expected game port
  const matched = successes.find(s => s.gamePort !== null && s.gamePort === expectedGamePort);
  const winner = matched ?? successes[0];

  if (!matched && successes.some(s => s.gamePort !== null)) {
    const mismatch = successes.find(s => s.gamePort !== null);
    log.warn(
      `[DZSA] Rejected port ${mismatch.port}: gamePort ${mismatch.gamePort} ≠ expected ${expectedGamePort} — using best available`
    );
  }

  log.info(`[DZSA] Got mod list from ${ip}:${winner.port} (${winner.workshopIds.length} mods, gamePort=${winner.gamePort})`);
  return { workshopIds: winner.workshopIds, port: winner.port };
}

// ─── Main export ──────────────────────────────────────────────────────────────

async function queryServerModIds(ip, gamePort, junctionMap = {}, serverName = '') {
  const port = parseInt(gamePort) || 2302;

  const candidatePorts = [...new Set([
    port + 1,
    port + 2,
    port + 4,
    27016, 27017, 27018, 27019,
    27015,
  ])].filter(p => p > 0 && p <= 65535);

  log.info(`[A2S] Querying ${ip} for mods on ports: ${candidatePorts.join(', ')}`);

  const probes = candidatePorts.map(qp =>
    tryQueryPort(ip, qp, port, 3000).catch(err => {
      log.warn(`[A2S] Port ${qp} failed: ${err.message}`);
      throw { port: qp, error: err.message };
    })
  );

  // Run A2S and DZSA in parallel — both always fire regardless of which succeeds first
  const [a2sSettled, dzsaSettled] = await Promise.allSettled([
    Promise.any(probes),
    queryDzsaFallback(ip, candidatePorts, port),
  ]);

  const a2sWinner = a2sSettled.status === 'fulfilled' ? a2sSettled.value : null;
  const dzsaResult = dzsaSettled.status === 'fulfilled' ? dzsaSettled.value : null;

  // ── Parse A2S rules through Pattern A/B/C ─────────────────────────────────
  let a2sWorkshopIds = [];
  let a2sPort = null;

  if (a2sWinner) {
    const { rules, port: resolvedPort } = a2sWinner;
    a2sPort = resolvedPort;
    log.info(`[A2S] Got rules from ${ip}:${resolvedPort} (${rules.size} rules)`);

    const KNOWN_MOD_RULE_NAMES = [
      'modIds', 'modid', 'modIDs', 'Modids',
      'Workshop_modids', 'workshop_modids',
      'DayZ_modids', 'dayz_modids',
      'Mods', 'mods',
      'modList', 'ModList',
      'workshopIds', 'WorkshopIds',
      'workshop', 'Workshop',
    ];

    let modIdsRule = null;
    let foundRuleKey = null;

    for (const name of KNOWN_MOD_RULE_NAMES) {
      if (rules.has(name)) {
        modIdsRule = rules.get(name);
        foundRuleKey = name;
        break;
      }
    }

    // Existing scan: value looks like comma-separated IDs
    if (!modIdsRule) {
      for (const [key, value] of rules.entries()) {
        if (/^\d{6,}(,\s*\d{6,})*$/.test(value.trim())) {
          modIdsRule = value;
          foundRuleKey = key;
          log.info(`[A2S] Found workshop IDs via value scan — rule key is: "${key}" (add to KNOWN_MOD_RULE_NAMES)`);
          break;
        }
      }
    }

    // Pattern A: rule KEY itself is a workshop ID (numeric key = mod ID, value = version/1)
    if (!modIdsRule) {
      const numericKeys = [...rules.keys()].map(k => k.trim()).filter(k => /^\d{7,10}$/.test(k));
      if (numericKeys.length > 0) {
        modIdsRule = numericKeys.join(',');
        foundRuleKey = '(numeric keys)';
        log.info(`[A2S] Found ${numericKeys.length} workshop IDs as rule KEYS for ${ip}`);
      }
    }

    // Pattern B: value of an unrecognised-key rule is semicolon/comma-separated IDs
    const KNOWN_SERVER_RULE_KEYS = new Set([
      'allowedBuild', 'clientPort', 'dedicated', 'island', 'language',
      'platform', 'requiredBuild', 'requiredVersion', 'timeLeft',
      ...KNOWN_MOD_RULE_NAMES,
    ]);
    if (!modIdsRule) {
      for (const [key, value] of rules.entries()) {
        if (KNOWN_SERVER_RULE_KEYS.has(key.trim())) continue;
        const parts = value.split(/[;,]/).map(v => v.trim()).filter(v => /^\d{7,10}$/.test(v));
        if (parts.length >= 2) {
          modIdsRule = parts.join(',');
          foundRuleKey = key;
          log.info(`[A2S] Found ${parts.length} workshop IDs as encoded rule value (key hex: "${Buffer.from(key).toString('hex')}") for ${ip}`);
          break;
        }
      }
    }

    // Pattern C: binary-chunked blob (e.g. keys \x01\x0a…\x0a\x0a or \x01\x04…\x04\x04)
    // Key is exactly 2 bytes: byte[0] = chunk sequence index (0x01–0x1f), byte[1] = server-defined
    // separator constant (any control char 0x01–0x0f). Different server builds use different
    // separators — match the structural invariant rather than a hard-coded byte list.
    if (!modIdsRule && Object.keys(junctionMap).length > 0) {
      const chunks = [];
      for (const [key, value] of rules.entries()) {
        const buf = Buffer.from(key, 'binary');
        if (buf.length === 2 && buf[0] >= 0x01 && buf[0] <= 0x1f && buf[1] >= 0x01 && buf[1] <= 0x0f) {
          chunks.push({ idx: buf[0], value });
        }
      }

      if (chunks.length > 0) {
        chunks.sort((a, b) => a.idx - b.idx);
        const blob = chunks.map(c => c.value).join('');

        // Split at the first tab — everything before is mod display names,
        // everything after is Steam author/creator tags that fuzzy-match wrong mods
        const displaySection = blob.split('\t')[0];
        const printable = displaySection.match(/[\x20-\x7e\u0080-\u017e\u2019]{4,}/g) || [];

        const candidates = printable.filter(s =>
          s.length <= 60 &&
          !/^https?:\/\//i.test(s) &&
          !/discord/i.test(s) &&
          !/Join the|All settings|per the|creator|Quality of Life|balance/i.test(s)
        );

        const normalise = str => str
          .toLowerCase()
          .replace(/[@\s_\-]/g, '')
          .replace(/v\d+[\d.]*$/i, '');

        const resolved = new Set();
        for (const name of candidates) {
          const id =
            junctionMap[name.toLowerCase()] ||
            junctionMap[('@' + name).toLowerCase()] ||
            junctionMap[normalise(name)];
          if (id) resolved.add(id);
        }

        if (resolved.size > 0) {
          modIdsRule = [...resolved].join(',');
          foundRuleKey = '(binary chunks)';
          log.info(`[A2S] Pattern C: found ${chunks.length} chunks, display section ${displaySection.length} chars, extracted ${candidates.length} names, resolved ${resolved.size} workshop IDs for ${ip}`);
        } else if (candidates.length > 0) {
          log.warn(`[A2S] Pattern C: extracted names (unresolved): ${candidates.slice(0, 20).map(s => `"${s}"`).join(', ')}`);
        }
      }
    }

    if (!modIdsRule) {
      log.warn(`[A2S] No modIds rule found for ${ip}. Rule keys present: ${[...rules.keys()].join(', ')}`);
      for (const [key, value] of rules.entries()) {
        if (!new Set(['allowedBuild','clientPort','dedicated','island','language','platform','requiredBuild','requiredVersion','timeLeft']).has(key.trim())) {
          log.warn(`[A2S] Unknown rule — key hex: "${Buffer.from(key).toString('hex')}" → value: "${value}"`);
          const keyBuf = Buffer.from(key, 'binary');
          const hasBinaryBytes = keyBuf.some(b => b < 0x20 && b !== 0x09 && b !== 0x0a);
          // Suppress false positive: 2-byte chunk keys (Pattern C structural shape) are a valid
          // DayZ server mod-list format — not ad-injection or ban-evasion.
          const isChunkKey = keyBuf.length === 2 && keyBuf[0] >= 0x01 && keyBuf[0] <= 0x1f && keyBuf[1] >= 0x01 && keyBuf[1] <= 0x0f;
          if (hasBinaryBytes && !isChunkKey && !binaryKeyFlaggedIps.has(ip)) {
            binaryKeyFlaggedIps.add(ip);
            log.warn(`[A2S] Suspicious binary rule key on ${ip} — likely ad-injection or ban-evasion server`);
          }
        }
      }
    } else {
      log.info(`[A2S] Found mod IDs under rule key "${foundRuleKey}" from ${ip}:${resolvedPort}`);
      a2sWorkshopIds = modIdsRule
        .split(',')
        .map(id => id.trim())
        .filter(id => /^\d+$/.test(id));
      log.info(`[A2S] Parsed ${a2sWorkshopIds.length} workshop IDs from ${ip}:${resolvedPort}`);
    }
  }

  // ── Pick winner: DZSA is authoritative when available, A2S is the safety net ─
  const dzsaWorkshopIds = dzsaResult?.workshopIds ?? [];
  const a2sCount  = a2sWorkshopIds.length;
  const dzsaCount = dzsaWorkshopIds.length;

  const dzsaBanned = dzsaResult?.dzsaBanned === true;

  if (a2sCount === 0 && dzsaCount === 0) {
    log.warn(`[A2S] No mod data from A2S or DZSA for ${ip}`);

    // Last resort: search DZSA by server name.
    // Handles NAT/proxy servers registered in DZSA under a different IP than the one Steam exposes.
    if (serverName) {
      try {
        const nameResult = await searchDzsaByName(serverName);
        if (nameResult?.workshopIds?.length > 0) {
          log.info(`[DZSA] Name search success for "${serverName}": ${nameResult.workshopIds.length} mods`);
          return {
            success: true,
            workshopIds: nameResult.workshopIds,
            port: candidatePorts[0],
            source: 'dzsa_name_search',
            dzsaBanned: false,
          };
        }
        log.warn(`[DZSA] Name search returned no mods for "${serverName}"`);
      } catch (err) {
        log.warn(`[DZSA] Name search failed for "${serverName}": ${err.message}`);
      }
    }

    return {
      success: false,
      workshopIds: [],
      error: `No mod data available for ${ip} (A2S and DZSA both returned 0 mods)`,
      source: 'none',
      dzsaBanned,
    };
  }

  const workshopIds = dzsaCount > 0 ? dzsaWorkshopIds : a2sWorkshopIds;
  const source      = dzsaCount > 0 ? 'dzsa' : 'a2s';
  const finalPort   = dzsaCount > 0 ? (dzsaResult?.port ?? candidatePorts[0]) : (a2sPort ?? candidatePorts[0]);

  log.info(`[A2S] Parallel result — A2S: ${a2sCount} mods, DZSA: ${dzsaCount} mods → using ${source}`);

  return { success: true, workshopIds, port: finalPort, source, dzsaBanned: false };
}

module.exports = { queryServerModIds };
