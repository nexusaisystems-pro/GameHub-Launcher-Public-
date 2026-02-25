const dgram = require('dgram');
const log = require('electron-log');

const A2S_RULES_REQUEST = Buffer.from([
  0xFF, 0xFF, 0xFF, 0xFF,
  0x56,
  0xFF, 0xFF, 0xFF, 0xFF,
]);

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
  // buf[0..4] = header + type (already checked)
  let offset = 5;

  if (offset + 2 > buf.length) throw new Error('Rules response too short for count');
  const count = buf.readUInt16LE(offset);
  offset += 2;

  const rules = new Map();

  function readString() {
    const start = offset;
    while (offset < buf.length && buf[offset] !== 0) offset++;
    const str = buf.toString('utf8', start, offset);
    offset++; // consume null terminator
    return str;
  }

  for (let i = 0; i < count && offset < buf.length; i++) {
    const key = readString();
    const value = readString();
    rules.set(key, value);
  }

  return rules;
}

async function tryQueryPort(ip, queryPort, timeoutMs) {
  const rules = await rawA2SRulesQuery(ip, queryPort, timeoutMs);
  return { rules, port: queryPort };
}

async function queryServerModIds(ip, gamePort) {
  const port = parseInt(gamePort) || 2302;

  const candidatePorts = [...new Set([
    port + 1,
    27016,
    port + 4,
    27015,
  ])].filter(p => p > 0 && p <= 65535);

  log.info(`[A2S] Querying ${ip} for mods on ports: ${candidatePorts.join(', ')}`);

  const probes = candidatePorts.map(qp =>
    tryQueryPort(ip, qp, 3000).catch(err => {
      log.warn(`[A2S] Port ${qp} failed: ${err.message}`);
      throw { port: qp, error: err.message };
    })
  );

  let winner;
  try {
    winner = await Promise.any(probes);
  } catch (aggErr) {
    const errors = aggErr.errors
      ? aggErr.errors.map(e => e?.error || String(e)).join('; ')
      : 'All ports failed';
    log.warn(`[A2S] All ports failed for ${ip}: ${errors}`);
    return { success: false, workshopIds: [], error: `No A2S response from ${ip} (tried: ${candidatePorts.join(', ')})` };
  }

  const { rules, port: resolvedPort } = winner;
  log.info(`[A2S] Got rules from ${ip}:${resolvedPort} (${rules.size} rules)`);

  // DayZ stores workshop IDs in a rules key — try known names first, then scan all values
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

  // Fallback: scan all rule values for comma-separated workshop ID patterns (6+ digit numbers)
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

  if (!modIdsRule) {
    log.warn(`[A2S] No modIds rule found for ${ip}. Rule keys present: ${[...rules.keys()].join(', ')}`);
    return { success: true, workshopIds: [], port: resolvedPort };
  }

  log.info(`[A2S] Found mod IDs under rule key "${foundRuleKey}" from ${ip}:${resolvedPort}`);

  const workshopIds = modIdsRule
    .split(',')
    .map(id => id.trim())
    .filter(id => /^\d+$/.test(id));

  log.info(`[A2S] Parsed ${workshopIds.length} workshop IDs from ${ip}:${resolvedPort}`);
  return { success: true, workshopIds, port: resolvedPort };
}

module.exports = { queryServerModIds };
