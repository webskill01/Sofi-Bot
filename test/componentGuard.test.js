const test = require('node:test');
const assert = require('node:assert');
const BaseMessageComponent = require('discord.js-selfbot-v13/src/structures/BaseMessageComponent');

const container = { type: 17, components: [
  { type: 99, id: 1 },
  { type: 1, components: [{ type: 2, style: 2, label: '82', custom_id: 'grab' }] },
] };

test('unknown component inside a container does not throw, known ones survive', () => {
  assert.throws(() => BaseMessageComponent.create(container), { code: 'INVALID_TYPE' }); // the crash
  require('../src/componentGuard');
  const { flatButtons } = require('../src/parser');
  const c = BaseMessageComponent.create(container);
  assert.equal(c.components.length, 2);
  assert.equal(c.components[1].components[0].customId, 'grab');
  assert.doesNotThrow(() => flatButtons({ components: [c, BaseMessageComponent.create({ type: 99 }, { emit() {} })] }));
});
