/**
 * sec-ch-ua for a Chrome version. The library hardcodes Chromium 134.
 * Chrome derives the filler brand's text, version and position from the major
 * version (Chromium: GenerateBrandVersionList), so it can't be a fixed string.
 */
const CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const FILLER_VERSIONS = ['8', '99', '24'];
const ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

function secChUa(chromeVersion) {
  const major = parseInt(chromeVersion, 10);
  const filler = `Not${CHARS[major % 11]}A${CHARS[(major + 1) % 11]}Brand`;
  const brands = [[filler, FILLER_VERSIONS[major % 3]], ['Chromium', major], ['Google Chrome', major]];
  const out = [];
  ORDERS[major % 6].forEach((pos, i) => { out[pos] = `"${brands[i][0]}";v="${brands[i][1]}"`; });
  return out.join(', ');
}

module.exports = { secChUa };
