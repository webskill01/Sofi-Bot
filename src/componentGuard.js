/**
 * discord.js-selfbot-v13 3.7.1 throws INVALID_TYPE on component types it doesn't
 * know when they sit inside a container/section. Any such message in any channel
 * killed the process, and each pm2 restart sent another drop command.
 * Unknown components become inert placeholders instead.
 * ponytail: patches a library internal; delete once the library handles this itself.
 */
const BaseMessageComponent = require('discord.js-selfbot-v13/src/structures/BaseMessageComponent');
const logger = require('./logger');

const seenTypes = new Set(); // log each unknown type once per run

const original = BaseMessageComponent.create;

BaseMessageComponent.create = function create(data, client) {
  try {
    const component = original.call(this, data, client);
    if (component) return component;
  } catch (err) {
    if (err.code !== 'INVALID_TYPE') throw err;
  }
  if (!seenTypes.has(data?.type)) {
    seenTypes.add(data?.type);
    logger.warn(`Unknown component type ${data?.type}: ${String(JSON.stringify(data)).slice(0, 600)}`);
  }
  return new BaseMessageComponent({ type: null });
};
