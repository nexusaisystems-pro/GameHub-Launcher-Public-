const vdf = require('@node-steam/vdf');
const fs = require('fs');

/**
 * Parse a VDF/ACF string into a plain JS object.
 * Normalises \r\n → \n before parsing to handle Windows line endings on all platforms.
 * Returns null on any parse error.
 */
function parseVdf(content) {
  try {
    const normalised = content.replace(/\r\n/g, '\n');
    return vdf.parse(normalised);
  } catch (_) {
    return null;
  }
}

/**
 * Read a VDF/ACF file from disk and parse it.
 * Returns null if the file does not exist or cannot be parsed — never throws.
 */
function readVdf(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return parseVdf(content);
  } catch (_) {
    return null;
  }
}

module.exports = { parseVdf, readVdf };
