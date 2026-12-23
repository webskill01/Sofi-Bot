const test = require('node:test');
const assert = require('node:assert');
const { secChUa } = require('../src/clientHints');

test('sec-ch-ua matches real Chrome', () => {
  // 159 captured from an installed Chrome on 2026-12-23
  assert.equal(secChUa('159.0.0.0'), '"Google Chrome";v="159", "Not/A)Brand";v="8", "Chromium";v="159"');
  assert.equal(secChUa('134.0.0.0'), '"Chromium";v="134", "Not:A-Brand";v="24", "Google Chrome";v="134"');
});

test('the library sends our sec-ch-ua instead of its hardcoded one', async () => {
  const APIRequest = require('discord.js-selfbot-v13/src/rest/APIRequest');
  let sent;
  const client = { options: {
    ws: { properties: {} }, restRequestTimeout: 1000,
    http: { agent: {}, api: 'https://discord.invalid/api', version: 9, headers: { 'User-Agent': 'x', 'sec-ch-ua': secChUa('160.0.0.0') } },
  } };
  const rest = { client, fetch: async (_url, o) => { sent = o.headers; } }; // no network
  await new APIRequest(rest, 'get', '/x', { auth: false }).make();
  assert.match(sent['sec-ch-ua'], /"Google Chrome";v="160"/);
  assert.doesNotMatch(sent['sec-ch-ua'], /134/);
});
