require('dotenv').config();
const { Client, Options } = require('discord.js-selfbot-v13');
require('./componentGuard'); // before any message is parsed
const { secChUa } = require('./clientHints');

const config = require('../config');
const logger = require('./logger');

// ponytail: Chrome identity — auto-fetched at startup, hardcoded fallback.
// Discord invalidates tokens when REST/gateway headers don't match the token source.
// Upgrade path: make source configurable in config/ if multiple browsers needed.
const FALLBACK_CHROME_VERSION = '160.0.0.0';
const FALLBACK_BUILD_NUMBER = 698700;

function chromeUA(v) {
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36`;
}

function buildChromeProps(chromeVersion, buildNumber) {
  const ua = chromeUA(chromeVersion);
  return {
    props: {
      os: 'Windows',
      browser: 'Chrome',
      device: '',
      system_locale: 'en-US',
      browser_user_agent: ua,
      browser_version: chromeVersion,
      os_version: '10',
      referrer: '',
      referring_domain: '',
      referrer_current: '',
      referring_domain_current: '',
      release_channel: 'stable',
      client_build_number: buildNumber,
      client_event_source: null,
      design_id: 0,
    },
    ua,
  };
}

async function fetchChromeIdentity() {
  const https = require('https');
  const get = (url) => new Promise((resolve) => {
    https.get(url, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(null); } });
    }).on('error', () => resolve(null));
  });

  // Try dolfies' API first (gives both in one call)
  const post = (url) => new Promise((resolve) => {
    const req = https.request(url, { method: 'POST', timeout: 5000 }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });

  let chromeVersion = FALLBACK_CHROME_VERSION;
  let buildNumber = FALLBACK_BUILD_NUMBER;

  const info = await post('https://cordapi.dolfi.es/api/v2/properties/web');
  if (info?.properties) {
    chromeVersion = info.properties.browser_version || chromeVersion;
    buildNumber = info.properties.client_build_number || buildNumber;
    logger.info(`Chrome identity: v${chromeVersion}, build ${buildNumber} (live)`);
  } else {
    // Fallback: fetch Chrome version separately
    const cv = await get('https://versionhistory.googleapis.com/v1/chrome/platforms/win/channels/stable/versions');
    if (cv?.versions?.[0]?.version) {
      chromeVersion = cv.versions[0].version.split('.')[0] + '.0.0.0';
    }
    logger.info(`Chrome identity: v${chromeVersion}, build ${buildNumber} (fallback)`);
  }

  return buildChromeProps(chromeVersion, buildNumber);
}

// Start with fallback, updated before login
const { props: CHROME_PROPERTIES, ua: CHROME_UA } = buildChromeProps(FALLBACK_CHROME_VERSION, FALLBACK_BUILD_NUMBER);
const { loadState, saveState } = require('./stateStore');
const {
  isSofiDropMessage, parseDropMessage, parseEventItems, parseCooldownMessage,
  parseCoffeeGrab, parseLotteryInfo, parseCoffeeBalance, isSevMessage, flatButtons,
} = require('./parser');
const { selectCard, logDecision } = require('./claimDecision');
const { shouldEnterLottery } = require('./lottery');
const { isOwnResponse } = require('./ownership');
const scheduler = require('./scheduler');
const overrides = require('./overrides');
const { instanceId } = require('./instance');
const {
  sleep,
  waitReactionDelay,
  getDropInterval,
  getSevInterval,
  isLateNight,
  simulateTyping,
  randInt,
} = require('./humanSim');

// -- Validate required env vars -----------------------------------------------
if (!config.TOKEN) {
  logger.error('TOKEN is not set in .env — cannot start');
  process.exit(1);
}
if (!config.CHANNELS || config.CHANNELS.length === 0) {
  logger.error('No CHANNELS configured in config/index.js — cannot start');
  process.exit(1);
}

// -- Dead token: stop for good instead of looping ---------------------------
// A token killed while connected keeps the gateway alive, but every send 401s
// and would read as "Sofi down". Restarting can't fix a dead token, so under
// pm2 we `pm2 stop` ourselves (exiting alone would just crash-loop).
// 403 is deliberately excluded — that's a channel permission, not the token.
const isAuthError = (err) => err?.httpStatus === 401 || err?.code === 'TOKEN_INVALID';
let stoppingForToken = false;
function stopForInvalidToken(err) {
  if (stoppingForToken) return;
  stoppingForToken = true;
  logger.error(`TOKEN INVALID (${err?.message || err}) — replace TOKEN for ${process.env.name || 'this bot'} and restart. Stopping.`);
  if (process.env.pm_id !== undefined) {
    require('child_process').spawn('pm2', ['stop', String(process.env.pm_id)], { detached: true, stdio: 'ignore', shell: true }).unref();
  } else {
    process.exit(1);
  }
}

// -- Bot state ----------------------------------------------------------------
const client = new Client({
  checkUpdate: false,
  ws: { properties: CHROME_PROPERTIES },
  http: { headers: { 'User-Agent': CHROME_UA, 'sec-ch-ua': secChUa(FALLBACK_CHROME_VERSION) } },
  makeCache: Options.cacheWithLimits({
    ...Options.defaultMakeCacheSettings,
    MessageManager: 50,      // keep only last 50 messages per channel
    GuildMemberManager: 10,  // minimal member cache (bot only needs its own user)
  }),
  sweepers: {
    ...Options.defaultSweeperSettings,
    messages: {
      interval: 5 * 60,   // run sweeper every 5 minutes
      lifetime: 10 * 60,  // evict messages older than 10 minutes
    },
  },
});

let isRunning = false;
let pendingDropMsgId = null;
let lastGrabTime = 0;
let waitingForDrop = false;
let pendingDropResult = null;

// Sofi downtime detection
let sofiRespondedDuringWait = false;  // true if Sofi sent ANY message while we waited (means she's alive)
let consecutiveSofiTimeouts = 0;      // count of drops where Sofi was completely silent
let pendingCooldownMs = 0;            // cooldown duration from Sofi's last cooldown reply

// Event currency / lottery
let coffeeBalance = 0;          // running estimate (seeded from config, +grabs, -entries)
let lastEnteredRound = null;    // last lottery round we entered (dedup)
let nextSevTime = 0;            // when the next lottery check is due

// Extra command tracking
let scdTimesToday = [];       // Planned timestamps for scd commands today
let lastSdailyTime = 0;      // Timestamp of last sdaily command
let lastScdPlanDate = null;   // Date string of last scd plan

// -- Channel session state ----------------------------------------------------
let activeChannelId = null;     // Currently active channel ID
let channelDropsRemaining = 0;  // Drops left in current channel session
let channelSessionTotal = 0;    // Total drops planned for current session (for logging)
// Channels that are cached but refuse our messages (kicked, muted, channel hidden).
// ponytail: cleared only on restart; fine since access rarely comes back on its own.
const blockedChannels = new Set();
const NO_ACCESS_CODES = new Set([50001, 50013, 10003]); // Missing Access, Missing Permissions, Unknown Channel

/**
 * Rotate to a new channel (different from the current one if possible).
 * Resets the session drop counter.
 */
function rotateChannel() {
  // Only consider channels the bot can currently access — silently skip others.
  // Discord transiently evicts channels from cache during reconnects, so if
  // nothing is accessible right now we keep the current channel (or pick any
  // from the full list) rather than crashing.
  let accessible = config.CHANNELS.filter(id => client.channels.cache.has(id) && !blockedChannels.has(id));

  if (accessible.length === 0) {
    // Fallback: keep using the current channel if it's still set, otherwise
    // pick from the configured list blindly and let getChannel() handle it.
    logger.warn('rotateChannel: no channels in cache right now — keeping current or picking from config list');
    accessible = activeChannelId ? [activeChannelId] : config.CHANNELS;
  }

  const candidates = accessible.length === 1
    ? accessible
    : accessible.filter(id => id !== activeChannelId);

  activeChannelId = candidates[Math.floor(Math.random() * candidates.length)];
  channelSessionTotal = randInt(config.CHANNEL_SESSION_MIN, config.CHANNEL_SESSION_MAX);
  channelDropsRemaining = channelSessionTotal;
  logger.info(`Channel session: ${getChannelName(activeChannelId)} (${activeChannelId}) — ${channelSessionTotal} drops planned`);
}

// -- Utility ------------------------------------------------------------------

function pickDropCommand() {
  return Math.random() < 0.5 ? 'sdrop' : 'sd';
}

/** Returns "ServerName › #channel-name" if cached, else the raw ID. */
function getChannelName(id) {
  const ch = client.channels.cache.get(id || activeChannelId);
  if (!ch) return `#${id || activeChannelId}`;
  const chName = `#${ch.name || ch.id}`;
  return ch.guild?.name ? `${ch.guild.name} › ${chName}` : chName;
}

function getChannel() {
  if (!activeChannelId) rotateChannel();
  let ch = client.channels.cache.get(activeChannelId);
  if (!ch) {
    // Active channel dropped from cache (reconnect/guild sync) — pick another
    logger.warn(`Channel ${activeChannelId} not in cache — rotating to next available`);
    rotateChannel();
    ch = client.channels.cache.get(activeChannelId);
  }
  if (!ch) throw new Error(`No accessible channel found after rotate — dropping this cycle`);
  return ch;
}

function canGrab() {
  return Date.now() - lastGrabTime >= config.GRAB_COOLDOWN_MS;
}

// Sofi enforces a ~3s global cooldown between ANY two commands. Track the last
// outbound command and pause before the next so sends never collide (e.g. a
// lottery `sev` immediately followed by an `sdrop`). Call paceCommand() before
// sending, markCommand() right after the send lands.
let lastCommandAt = 0;
async function paceCommand() {
  const since = Date.now() - lastCommandAt;
  if (since < config.COMMAND_MIN_GAP_MS) {
    await sleep(config.COMMAND_MIN_GAP_MS - since + randInt(200, 800));
  }
}
function markCommand() { lastCommandAt = Date.now(); }

/** Is this Sofi message a response to our own command? (see ownership.js) */
function isOurSofiResponse(message) {
  return isOwnResponse(message, { commandMsgId: pendingDropMsgId, selfUserId: client.user?.id });
}

/**
 * Send a command and wait for the next Sofi message in the active channel
 * that satisfies `predicate`. Uses a scoped listener so it never collides
 * with the drop-wait globals. Returns the message, or null on timeout.
 */
async function sendAndAwait(command, predicate, timeoutMs) {
  const channel = getChannel();
  await paceCommand();
  await simulateTyping(command);
  try {
    await channel.send(command);
    markCommand();
  } catch (err) {
    if (isAuthError(err)) stopForInvalidToken(err);
    logger.warn(`Failed to send ${command}: ${err.message}`);
    return null;
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      client.off('messageCreate', onMsg);
      clearTimeout(timer);
      resolve(val);
    };
    const onMsg = (m) => {
      if (m.author.id !== config.SOFI_BOT_ID) return;
      if (m.channelId !== activeChannelId) return;
      try { if (predicate(m)) finish(m); } catch { /* ignore */ }
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    client.on('messageCreate', onMsg);
  });
}

// -- Extra commands -----------------------------------------------------------

/**
 * Plan scd command times for today.
 * Divides waking hours into equal slots and picks one random time per slot,
 * guaranteeing a minimum gap between consecutive scd commands.
 */
function planScdTimes() {
  const now = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const dateStr = now.toISOString().slice(0, 10);

  if (dateStr === lastScdPlanDate) return; // Already planned for today
  lastScdPlanDate = dateStr;

  const lazy = scheduler.isLazyDay();
  const countMin = lazy ? config.LAZY_SCD_DAILY_COUNT_MIN : config.SCD_DAILY_COUNT_MIN;
  const countMax = lazy ? config.LAZY_SCD_DAILY_COUNT_MAX : config.SCD_DAILY_COUNT_MAX;
  const count = randInt(countMin, countMax);
  const times = [];

  // Waking hours: sleep end to sleep start (lazy day: 10am-8pm, normal: 5am-2am)
  const normalWakeHour = config.EVENT_MODE ? config.EVENT_SLEEP_END_HOUR_IST : config.SLEEP_END_HOUR_IST;
  const wakeStartMin = lazy
    ? config.LAZY_SLEEP_END_HOUR_IST * 60
    : normalWakeHour * 60;
  const wakeEndMin = lazy
    ? config.LAZY_SLEEP_START_HOUR_IST * 60
    : 24 * 60;
  const slotSize = Math.floor((wakeEndMin - wakeStartMin) / count); // even slots

  const nowMs = Date.now();
  const istNow = now.getUTCHours() * 60 + now.getUTCMinutes();

  for (let i = 0; i < count; i++) {
    // Pick a random minute within this slot, leaving 10% margin at each edge
    const slotStart = wakeStartMin + i * slotSize;
    const margin = Math.floor(slotSize * 0.1);
    const targetMin = randInt(slotStart + margin, slotStart + slotSize - margin);

    let diffMin = targetMin - istNow;
    if (diffMin < 0) diffMin += 24 * 60; // wrap to next occurrence

    const targetMs = nowMs + diffMin * 60 * 1000 + randInt(0, 59000);
    times.push(targetMs);
  }

  times.sort((a, b) => a - b);
  scdTimesToday = times;
  saveState({ scdTimesToday, lastScdPlanDate });
  logger.info(`Planned ${count} scd commands for today (slot-spaced, ~${slotSize}min apart)`);
}

/**
 * Check and run one pending scd command (if due).
 * Deliberately runs at most ONE per call so that even if multiple timestamps
 * became overdue (e.g. during an AFK break), they fire one-per-drop-cycle
 * (~8 min apart) instead of all at once.
 */
async function checkScdCommands() {
  planScdTimes();

  const now = Date.now();
  if (scdTimesToday.length > 0 && scdTimesToday[0] <= now) {
    scdTimesToday.shift();
    saveState({ scdTimesToday, lastScdPlanDate });

    try {
      const channel = getChannel();
      await paceCommand();
      await simulateTyping('scd');
      await channel.send('scd');
      markCommand();
      logger.info(`Sent scd command (${scdTimesToday.length} remaining today)`);
      await sleep(randInt(2000, 5000));
    } catch (err) {
      if (isAuthError(err)) stopForInvalidToken(err);
      logger.error(`Failed to send scd: ${err.message}`);
    }
  }
}

/**
 * Check and run sdaily if it's due (every ~24 hours).
 */
async function checkSdaily() {
  const now = Date.now();

  if (lastSdailyTime === 0) {
    // First run — set it so we run sdaily soon (within 5-30 min)
    lastSdailyTime = now - config.SDAILY_INTERVAL_MS + randInt(5 * 60 * 1000, 30 * 60 * 1000);
  }

  const interval = config.SDAILY_INTERVAL_MS + randInt(0, config.SDAILY_JITTER_MS);

  if (now - lastSdailyTime >= interval) {
    try {
      const channel = getChannel();
      await paceCommand();
      await simulateTyping('sdaily');
      await channel.send('sdaily');
      markCommand();
      lastSdailyTime = now;
      saveState({ lastSdailyTime });
      logger.info('Sent sdaily command');
      await sleep(randInt(3000, 8000));
    } catch (err) {
      if (isAuthError(err)) stopForInvalidToken(err);
      logger.error(`Failed to send sdaily: ${err.message}`);
    }
  }
}

/**
 * Lottery check — sends `sev`, and enters the round if it's new and affordable.
 * Self-gates on nextSevTime + LOTTERY_ENABLED. Called from the main loop, so it
 * only runs while the bot is "awake" (not sleeping / AFK) — organic cadence.
 */
async function checkLottery() {
  if (!config.LOTTERY_ENABLED) return;
  const now = Date.now();
  if (now < nextSevTime) return;
  nextSevTime = now + getSevInterval(); // schedule next check regardless of outcome

  if (Math.random() < config.LOTTERY_SKIP_CHANCE) {
    logger.info('Lottery: skipping this check (human skip)');
    return;
  }

  logger.info('Lottery: checking sev...');
  const sevMsg = await sendAndAwait('sev', isSevMessage, config.SEV_RESPONSE_TIMEOUT_MS);
  if (!sevMsg) {
    logger.warn('Lottery: no sev response — will retry next cycle');
    return;
  }

  const info = parseLotteryInfo(sevMsg);
  await syncCoffeeBalance(); // read the true balance so affordability is exact
  const decision = shouldEnterLottery({ info, lastEnteredRound, coffeeBalance, nowMs: Date.now(), cfg: config });
  logger.info(`Lottery: ${decision.reason}`);
  if (!decision.enter) return;

  await waitReactionDelay(isLateNight());

  if (config.DRY_RUN) {
    logger.info(`[DRY RUN] Would enter lottery round #${info.round} (cost ${info.cost})`);
    lastEnteredRound = info.round;
    return;
  }

  const btn = flatButtons(sevMsg).find(b => (b.label || '').toLowerCase() === 'lottery');
  if (!btn) {
    logger.warn('Lottery: Lottery button not found on sev message');
    return;
  }

  try {
    await sevMsg.clickButton(btn.customId);
  } catch (err) {
    logger.error(`Lottery: click failed: ${err.message}`);
    return;
  }

  // Confirm via Sofi's reply; if it says insufficient coffee, correct the estimate.
  const reply = await sendReplyWaiter(sevMsg);
  if (reply && /not enough|insufficient|don'?t have|need\s+\d+/i.test(reply.content || '')) {
    logger.warn('Lottery: entry rejected (insufficient coffee) — correcting estimate');
    coffeeBalance = Math.max(0, info.cost - 1); // below cost so we stop trying until grabs refill
    saveState({ coffeeBalance });
    return;
  }

  lastEnteredRound = info.round;
  coffeeBalance = Math.max(0, coffeeBalance - info.cost);
  saveState({ lastEnteredRound, coffeeBalance });
  logger.info(`Lottery: entered round #${info.round} (−${info.cost} coffee → ~${coffeeBalance})`);
}

/**
 * Sync the coffee ledger from Sofi's real count via `si <currency>`.
 * More reliable than the running +grab/−entry estimate. Best-effort: on
 * timeout or parse miss it silently keeps the current estimate.
 */
async function syncCoffeeBalance() {
  const item = config.EVENT_CURRENCY_NAME;
  const msg = await sendAndAwait(`si ${item}`, m => parseCoffeeBalance(m) !== null, config.SEV_RESPONSE_TIMEOUT_MS);
  if (!msg) return;
  const bal = parseCoffeeBalance(msg);
  if (bal !== null) {
    coffeeBalance = bal;
    saveState({ coffeeBalance });
    logger.info(`Coffee synced from si ${item}: ~${bal}`);
  }
}

/** Wait briefly for Sofi's follow-up to a lottery click (success/fail text). */
function sendReplyWaiter(afterMsg) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; client.off('messageCreate', onMsg); clearTimeout(t); resolve(v); };
    const onMsg = (m) => {
      if (m.author.id !== config.SOFI_BOT_ID) return;
      if (m.channelId !== activeChannelId) return;
      if (m.id === afterMsg.id) return;
      finish(m);
    };
    const t = setTimeout(() => finish(null), 8000);
    client.on('messageCreate', onMsg);
  });
}

// -- Drop routine -------------------------------------------------------------

/**
 * Send the drop command and wait for Sofi's drop message.
 */
async function triggerDrop() {
  const channel = getChannel();
  const command = pickDropCommand();
  const dropNum = channelSessionTotal - channelDropsRemaining + 1;

  logger.info(`Sending ${command} in ${getChannelName()} (drop ${dropNum}/${channelSessionTotal} in session)`);
  await paceCommand();
  await simulateTyping(command);

  let ourMsg;
  try {
    ourMsg = await channel.send(command);
    markCommand();
    pendingDropMsgId = ourMsg.id;
  } catch (err) {
    if (isAuthError(err)) stopForInvalidToken(err);
    logger.error(`Failed to send ${command}: ${err.message}`);
    pendingDropMsgId = null;
    // We lost access to this channel. Without this the bot retried the same
    // channel forever and mistook it for Sofi downtime (no claims for days).
    if (NO_ACCESS_CODES.has(err.code) && !blockedChannels.has(activeChannelId)) {
      blockedChannels.add(activeChannelId);
      logger.warn(`No access to ${getChannelName()} (${activeChannelId}) — removed from rotation until restart`);
      rotateChannel();
      return triggerDrop(); // the guard above stops this recursing if every channel is blocked
    }
    return null;
  }

  // Wait up to DROP_RESPONSE_TIMEOUT_MS for Sofi to respond
  const deadline = Date.now() + config.DROP_RESPONSE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(500);
    // Our own drop is on cooldown — no drop is coming, so don't burn the rest
    // of the timeout. The main loop will wait pendingCooldownMs from here.
    if (pendingCooldownMs > 0) {
      pendingDropMsgId = null;
      channelDropsRemaining--;
      if (channelDropsRemaining <= 0) rotateChannel();
      return null;
    }
    if (pendingDropResult !== null) {
      const result = pendingDropResult;
      pendingDropResult = null;
      // Decrement channel session counter; rotate when exhausted
      channelDropsRemaining--;
      if (channelDropsRemaining <= 0) rotateChannel();
      return result;
    }
  }

  logger.warn('Sofi did not respond to drop command within timeout');
  pendingDropMsgId = null;

  // Still count this as a drop attempt for channel session tracking
  channelDropsRemaining--;
  if (channelDropsRemaining <= 0) rotateChannel();

  return null;
}

// -- Claim routine ------------------------------------------------------------

/**
 * Parse, decide, and claim a card from a Sofi drop message.
 * Handles dual claim: event item (free) + regular card.
 */
async function handleDrop(dropMsg) {
  const cards = parseDropMessage(dropMsg);

  if (cards.length === 0) {
    logger.warn('Parsed 0 cards from drop message — format may have changed');
    logger.debug(`Message ID: ${dropMsg.id}`);
    logger.debug(`Content: ${(dropMsg.content || '').substring(0, 500)}`);
    logger.debug(`Components: ${JSON.stringify(dropMsg.components.map(r => r.components?.map(b => b.label)))}`);
    return;
  }

  // -- Step 1: Click event item buttons (free, no grab cooldown) --------------
  const eventItems = parseEventItems(dropMsg);
  if (eventItems.length > 0) {
    logger.info(`Found ${eventItems.length} event item(s) — claiming first`);

    for (const item of eventItems) {
      const delay = randInt(config.EVENT_ITEM_DELAY_MIN_MS, config.EVENT_ITEM_DELAY_MAX_MS);
      logger.debug(`Event item delay: ${(delay / 1000).toFixed(1)}s`);
      await sleep(delay);

      if (config.DRY_RUN) {
        logger.info(`[DRY RUN] Would click event item button ${item.buttonIndex + 1} (label: "${item.label}")`);
        continue;
      }

      try {
        const row = dropMsg.components[0];
        const button = row?.components[item.buttonIndex];
        if (button) {
          if (item.customId) {
            await dropMsg.clickButton(item.customId);
          } else {
            await dropMsg.clickButton(item.buttonIndex);
          }
          logger.info(`Claimed event item at button ${item.buttonIndex + 1} (label: "${item.label}")`);
        }
      } catch (err) {
        logger.error(`Failed to click event item button: ${err.message}`);
      }
    }

    // Small pause between event item claim and regular card claim
    await sleep(randInt(1000, 3000));
  }

  // -- Step 2: Select and claim a regular card --------------------------------
  const decision = selectCard(cards);
  logDecision(cards, decision);

  if (!decision.card) {
    logger.info('No card claimed this drop.');
    return;
  }

  // Check grab cooldown
  if (!canGrab()) {
    const waitMs = config.GRAB_COOLDOWN_MS - (Date.now() - lastGrabTime);
    logger.warn(`Grab cooldown active — waiting ${Math.round(waitMs / 1000)}s before claiming`);
    await sleep(waitMs + randInt(2000, 5000));
  }

  // Human-like delay before clicking
  await waitReactionDelay();

  // Log button details for debugging
  if (dropMsg.components && dropMsg.components.length > 0) {
    const row = dropMsg.components[0];
    const btns = row.components || [];
    logger.debug(`Button details: ${JSON.stringify(btns.map((b, i) => ({
      idx: i, label: b.label, customId: b.customId, type: b.type, style: b.style
    })))}`);
  }

  if (config.DRY_RUN) {
    const genStr = decision.card.isEventCard ? 'EVENT' : decision.card.gen;
    logger.info(`[DRY RUN] Would click button for "${decision.card.name}" (Gen:${genStr} WL:${decision.card.wishlist})`);
    return;
  }

  // Click the claim button
  try {
    // Look up across ALL button rows, not just row 0 — a 4-card (paid-tier)
    // drop plus a Cafe/event button can overflow into a second row, and the
    // parser's buttonIndex is already a flat index across rows.
    const allButtons = flatButtons(dropMsg);
    let button;

    // Try to find button by customId first
    if (decision.card.customId) {
      button = allButtons.find(b => b.customId === decision.card.customId);
    }

    // Fallback to index
    if (!button && decision.card.buttonIndex !== null) {
      button = allButtons[decision.card.buttonIndex];
    }

    if (!button) {
      logger.error(`Button not found for card "${decision.card.name}"`);
      return;
    }

    if (button.customId) {
      await dropMsg.clickButton(button.customId);
    } else {
      await dropMsg.clickButton(allButtons.indexOf(button));
    }

    lastGrabTime = Date.now();
    const genStr = decision.card.isEventCard ? 'EVENT' : decision.card.gen;
    logger.info(`Claimed "${decision.card.name}" (Gen:${genStr} WL:${decision.card.wishlist})`);
  } catch (err) {
    logger.error(`Failed to click claim button: ${err.message}`);
    logger.debug(`Error stack: ${err.stack}`);
  }
}

// -- Message event ------------------------------------------------------------

client.on('messageCreate', async (message) => {
  if (message.author.id !== config.SOFI_BOT_ID) return;
  if (message.channelId !== activeChannelId) return;

  // Coffee grab confirmations arrive as a separate message AFTER we click a
  // free item — i.e. outside the drop-wait window — so handle them up front.
  const coffeeGained = parseCoffeeGrab(message);
  if (coffeeGained !== null && message.mentions?.users?.has(client.user.id)) {
    coffeeBalance += coffeeGained;
    logger.info(`Coffee +${coffeeGained} → estimated balance ~${coffeeBalance}`);
    saveState({ coffeeBalance });
    return;
  }

  // Ignore ambient Sofi traffic unless this instance is actively waiting for
  // a response to its own drop command. Shared drop channels can contain other
  // users' cooldown replies, which would otherwise create false warnings.
  if (!waitingForDrop) return;

  // Any response from Sofi (cooldown, drop, anything) proves she's online
  sofiRespondedDuringWait = true;

  // Only act on responses to OUR OWN command — never another player's drop.
  if (!isOurSofiResponse(message)) return;

  // Check if Sofi is telling us there's a cooldown
  const cooldown = parseCooldownMessage(message, config.SOFI_BOT_ID);
  if (cooldown.onCooldown) {
    logger.warn(`Sofi cooldown detected — drop ready in ${Math.round(cooldown.remainingMs / 1000)}s`);
    // Store the remaining cooldown so the main loop can add it to the next drop interval
    pendingCooldownMs = cooldown.remainingMs;
    // Our drop won't come — stop waiting so we don't latch onto a foreign drop.
    waitingForDrop = false;
    return;
  }

  if (isSofiDropMessage(message, config.SOFI_BOT_ID)) {
    logger.debug(`Received Sofi drop message: ${message.id}`);
    pendingDropResult = message;
    waitingForDrop = false;
  }
});

// Also handle message edits — Sofi sometimes adds buttons on edit
client.on('messageUpdate', async (oldMsg, newMsg) => {
  if (!newMsg || newMsg.author?.id !== config.SOFI_BOT_ID) return;
  if (newMsg.channelId !== activeChannelId) return;
  if (!waitingForDrop) return;

  // Only act on an edit of OUR OWN drop — never another player's.
  if (!isOurSofiResponse(newMsg)) return;

  const hadButtons = oldMsg.components && oldMsg.components.length > 0;
  const hasButtons = newMsg.components && newMsg.components.length > 0;

  if (!hadButtons && hasButtons && isSofiDropMessage(newMsg, config.SOFI_BOT_ID)) {
    logger.debug(`Received Sofi drop (via message update): ${newMsg.id}`);
    pendingDropResult = newMsg;
    waitingForDrop = false;
  }
});

// -- Sofi downtime handling ---------------------------------------------------

/**
 * Called when Sofi has been completely silent for SOFI_DOWNTIME_THRESHOLD
 * consecutive drops (she's likely offline/restarting).
 *
 * Strategy:
 *   1. Wait 1–2 hours
 *   2. Probe with a drop command
 *   3. If probe succeeds → return (resume normal loop)
 *   4. If probe fails → wait SOFI_PROBE_INTERVAL_MS and retry (up to SOFI_PROBE_RETRY_COUNT extra times)
 *   5. If all probes fail → loop back to step 1 (keep waiting)
 */
async function handleSofiDowntime() {
  consecutiveSofiTimeouts = 0;

  while (true) {
    const waitMs = randInt(config.SOFI_DOWNTIME_WAIT_MIN_MS, config.SOFI_DOWNTIME_WAIT_MAX_MS);
    logger.warn(`Sofi downtime detected — pausing all activity for ${Math.round(waitMs / 60000)}min`);
    await sleep(waitMs);

    const totalAttempts = 1 + config.SOFI_PROBE_RETRY_COUNT;
    let sofiBack = false;

    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
      logger.info(`Sofi probe attempt ${attempt}/${totalAttempts}...`);

      sofiRespondedDuringWait = false;
      waitingForDrop = true;
      let probeMsg = null;
      try {
        probeMsg = await triggerDrop();
      } catch (err) {
        logger.warn(`Probe drop failed: ${err.message}`);
      }
      waitingForDrop = false;

      if (probeMsg || sofiRespondedDuringWait) {
        logger.info('Sofi is back online — resuming normal operation');
        if (probeMsg) await handleDrop(probeMsg);
        sofiBack = true;
        break;
      }

      logger.warn(`Probe ${attempt}/${totalAttempts} — Sofi still not responding`);
      if (attempt < totalAttempts) {
        logger.info(`Waiting ${config.SOFI_PROBE_INTERVAL_MS / 60000}min before next probe`);
        await sleep(config.SOFI_PROBE_INTERVAL_MS);
      }
    }

    if (sofiBack) return;
    logger.warn(`All ${totalAttempts} probes failed — Sofi still down, waiting again`);
    // loop: wait another 1–2h and probe again
  }
}

// -- Main loop ----------------------------------------------------------------

async function mainLoop() {
  isRunning = true;
  logger.info('Main loop started');

  while (isRunning) {
    // Check sleep window (2am-5am IST)
    const slept = await scheduler.waitForSleepEnd();
    if (slept) {
      logger.info('Woke up from sleep window');
      continue;
    }

    // Check AFK breaks
    if (!scheduler.isActive()) {
      const afkSlept = await scheduler.handleAfkBreak();
      if (afkSlept) {
        logger.info('Returned from AFK break');
        continue;
      }
      // If not active for some other reason, wait a bit
      logger.debug(`Scheduler status: ${scheduler.getStatus()}`);
      await sleep(30000);
      continue;
    }

    logger.debug(`Scheduler status: ${scheduler.getStatus()}`);

    // Run extra commands if due
    await checkScdCommands();
    await checkSdaily();
    await checkLottery();

    // Trigger a drop
    sofiRespondedDuringWait = false;
    pendingCooldownMs = 0;
    waitingForDrop = true;
    let dropMsg = null;
    try {
      dropMsg = await triggerDrop();
    } catch (err) {
      logger.warn(`Drop cycle skipped — channel unavailable: ${err.message}`);
    }
    waitingForDrop = false;

    if (dropMsg) {
      consecutiveSofiTimeouts = 0;
      await handleDrop(dropMsg);
    } else if (sofiRespondedDuringWait) {
      // Sofi replied (e.g. cooldown) — she's online, just not a drop message
      consecutiveSofiTimeouts = 0;
      logger.warn('No drop received (Sofi responded but not a drop) — retrying next cycle');
    } else {
      // Complete silence — Sofi may be offline
      consecutiveSofiTimeouts++;
      logger.warn(`Sofi did not respond (${consecutiveSofiTimeouts}/${config.SOFI_DOWNTIME_THRESHOLD} consecutive silences)`);
      if (consecutiveSofiTimeouts >= config.SOFI_DOWNTIME_THRESHOLD) {
        await handleSofiDowntime();
        consecutiveSofiTimeouts = 0;
      }
    }

    // If Sofi told us exactly when the drop is ready, wait that long.
    // Otherwise use the normal 8-min (+/- jitter) interval.
    let waitMs;
    if (pendingCooldownMs > 0) {
      waitMs = pendingCooldownMs + randInt(2000, 8000); // tiny buffer after cooldown expires
      logger.info(`Sofi cooldown — waiting ${Math.round(waitMs / 1000)}s until drop is ready`);
      pendingCooldownMs = 0;
    } else {
      const lazy = scheduler.isLazyDay();
      const windDown = scheduler.isWindDownEvening();
      waitMs = getDropInterval({ lazy, windDown });
      const mode = lazy ? ' (lazy day)' : windDown ? ' (wind-down)' : '';
      logger.info(`Next drop in ${Math.round(waitMs / 1000)}s${mode}`);
    }
    await sleep(waitMs);
  }
}

// -- Client events ------------------------------------------------------------

client.once('ready', async () => {
  logger.setUser(client.user.username);
  logger.info(`Logged in as ${client.user.tag} (${client.user.id})`);
  logger.info(`Sofi bot ID: ${config.SOFI_BOT_ID}`);
  logger.info(`Dry run mode: ${config.DRY_RUN}`);
  logger.info(`Event mode: ${config.EVENT_MODE ? `ON (wake ~${config.EVENT_SLEEP_END_HOUR_IST}am IST, fewer/shorter breaks, lazy day off)` : 'off'}`);
  logger.info(`Lottery auto-entry: ${config.LOTTERY_ENABLED ? 'ON' : 'OFF'}`);
  // Panel settings: pick up overrides.json edits live (checked every 30s).
  overrides.watch(config, config.DEFAULTS, instanceId, (changed) =>
    logger.info(`Settings updated from panel: ${changed.join(', ')}`));
  if (!config.EVENT_MODE) {
    logger.info(`Lazy day weights: Mon=${config.LAZY_DAY_WEIGHTS[0]} Tue=${config.LAZY_DAY_WEIGHTS[1]} Wed=${config.LAZY_DAY_WEIGHTS[2]} Thu=${config.LAZY_DAY_WEIGHTS[3]} Fri=${config.LAZY_DAY_WEIGHTS[4]}`);
  }
  logger.info(`Configured channels: ${config.CHANNELS.length}`);

  // Validate all configured channels are accessible
  let anyValid = false;
  let validCount = 0;
  for (const id of config.CHANNELS) {
    const ch = client.channels.cache.get(id);
    if (!ch) {
      logger.warn(`Channel ${id} — not joined / inaccessible (skipped)`);
    } else {
      logger.info(`Channel OK: ${id} (#${ch.name || ch.id})`);
      anyValid = true;
      validCount++;
    }
  }
  logger.info(`${validCount}/${config.CHANNELS.length} configured channels accessible`);
  if (!anyValid) {
    logger.error('None of the configured channels are accessible — check CHANNELS in config/index.js');
    process.exit(1);
  }

  // Restore persisted state so restarts don't reset schedules mid-day
  const saved = loadState();
  if (saved.lastSdailyTime) {
    lastSdailyTime = saved.lastSdailyTime;
    logger.info(`Restored lastSdailyTime from state (${new Date(lastSdailyTime).toISOString()})`);
  }
  if (saved.lastScdPlanDate && saved.scdTimesToday) {
    lastScdPlanDate = saved.lastScdPlanDate;
    scdTimesToday = saved.scdTimesToday;
    logger.info(`Restored scd plan: ${scdTimesToday.length} commands remaining today`);
  }
  scheduler.restoreState(saved);

  // Restore / seed the coffee ledger
  coffeeBalance = (saved.coffeeBalance !== undefined) ? saved.coffeeBalance : config.COFFEE_STARTING_BALANCE;
  lastEnteredRound = saved.lastEnteredRound ?? null;
  nextSevTime = Date.now() + randInt(2 * 60 * 1000, 10 * 60 * 1000); // first check soon
  logger.info(`Coffee ledger: ~${coffeeBalance} coffee, last lottery round ${lastEnteredRound ?? 'none'}`);

  // Pick the first channel session
  rotateChannel();

  if (isRunning) {
    logger.warn('Main loop already running — skipping duplicate start (stale ready event?)');
    return;
  }

  mainLoop().catch(err => {
    logger.error(`Main loop crashed: ${err.message}`, err);
    process.exit(1);
  });
});

client.on('error', (err) => {
  logger.error(`Discord client error: ${err.message}`);
});

client.on('disconnect', () => {
  logger.warn('Disconnected from Discord');
});

// -- Graceful shutdown --------------------------------------------------------

async function shutdown(signal) {
  logger.info(`${signal} received — shutting down gracefully`);
  isRunning = false;
  // Force-kill after 3s in case client.destroy() hangs (prevents zombie processes)
  const forceExit = setTimeout(() => {
    logger.warn('Shutdown timed out — forcing exit');
    process.exit(0);
  }, 3000);
  forceExit.unref(); // Don't keep the process alive just for this timer
  try { await client.destroy(); } catch (e) {}
  clearTimeout(forceExit);
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('unhandledRejection', (err) => {
  logger.error(`Unhandled rejection: ${err?.message || err}`);
});

// -- Start --------------------------------------------------------------------

(async () => {
  logger.info('Starting Sofi Auto-Claim Bot...');
  try {
    const { props, ua } = await fetchChromeIdentity();
    // ponytail: patch client options in place before login
    Object.assign(client.options.ws.properties, props);
    client.options.http.headers['User-Agent'] = ua;
    client.options.http.headers['sec-ch-ua'] = secChUa(props.browser_version);
  } catch (e) {
    logger.warn(`Chrome identity fetch failed, using fallback: ${e.message}`);
  }
  client.login(config.TOKEN).catch((err) => {
    if (isAuthError(err)) return stopForInvalidToken(err);
    logger.error(`Login failed: ${err.message}`);
    process.exit(1);
  });
})();
