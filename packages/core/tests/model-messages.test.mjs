import assert from 'node:assert/strict';
import test from 'node:test';
import { formatAnchorCatalog } from '../dist/anchor-catalog.js';
import { registerBuiltinLayers } from '../dist/builtin-layers.js';
import { buildModelMessages, registerFeatureLayer } from '../dist/feature-layers.js';
import { defaultModelSettings, validateModelSettings } from '../dist/model-settings.js';

registerBuiltinLayers();

const activation = keys => ({ constant: !keys.length, keys, secondaryKeys: [], selective: false, selectiveLogic: 0, caseSensitive: false, matchWholeWords: false });
const entry = (id, content, keys) => ({ id, name: id, content, enabled: true, activation: activation(keys) });
const anchor = { id: 'actor', name: '角色', aliases: [], appearance: 'blue coat', negative: '', outfits: [], selectedOutfitId: '', portrait: null, updatedAt: 0 };
// The book interleaves both kinds of entry; only the first triggered one is switched on by the text below.
const libraries = { anchors: [anchor], sharedOutfits: [], worldbooks: [{ name: 'Book', entries: [
  entry('a', 'TRIGGERED_A', ['庭院']), entry('b', 'STABLE_B', []), entry('c', 'TRIGGERED_C', ['海岸']),
] }] };
const material = '角色走进庭院。';
const catalog = formatAnchorCatalog([anchor], []);
const rule = { id: 'rule', name: 'rule', role: 'system', enabled: true, content: 'RULE' };
const tail = { id: 'tail', name: 'tail', role: 'system', enabled: true, content: 'TAIL' };
const settings = (promptOrder, enabledLayers = ['worldbook', 'anchors']) => validateModelSettings({ ...defaultModelSettings('novelai'),
  head: promptOrder.includes('prompt:rule') ? [rule] : [], tail: promptOrder.includes('prompt:tail') ? [tail] : [],
  enabledLayers, promptOrder, worldbooks: [{ name: 'Book', entries: ['a', 'b', 'c'] }] });
const context = (messages = [{ role: 'user', content: material }]) => ({ messages, sourceText: material, libraries });
const contents = messages => messages.map(message => message.content);

test('keyword-triggered worldbook entries follow the constant ones and every stable layer ahead of the text', async () => {
  const messages = await buildModelMessages(settings(['prompt:rule', 'layer:worldbook', 'layer:anchors', 'input', 'prompt:tail']), context());
  assert.deepEqual(contents(messages), ['RULE', 'STABLE_B', catalog, 'TRIGGERED_A', material, 'TAIL']);
  assert.ok(messages.every(message => !('defer' in message)), 'a deferred message is placed, never passed on with its flag');
});

test('a worldbook placed after the text keeps its triggered entries where it stands', async () => {
  const messages = await buildModelMessages(settings(['prompt:rule', 'input', 'layer:worldbook', 'layer:anchors', 'prompt:tail']), context());
  assert.deepEqual(contents(messages), ['RULE', material, 'STABLE_B', 'TRIGGERED_A', catalog, 'TAIL']);
});

test('context sent ahead of the text stays ahead of the triggered entries too', async () => {
  const messages = await buildModelMessages(settings(['layer:worldbook', 'layer:anchors', 'input']),
    context([{ role: 'system', content: 'CARD' }, { role: 'user', content: material }]));
  assert.deepEqual(contents(messages), ['STABLE_B', catalog, 'CARD', 'TRIGGERED_A', material]);
});

test('another layer may hold a message back the same way', async () => {
  const stop = registerFeatureLayer({ id: 'late', title: '迟发', messages: () => [{ role: 'system', content: 'SOON' }, { role: 'system', content: 'LATE', defer: true }] });
  try {
    const messages = await buildModelMessages(settings(['layer:late', 'layer:anchors', 'input'], ['anchors', 'late']), context());
    assert.deepEqual(contents(messages), ['SOON', catalog, 'LATE', material]);
  } finally { stop(); }
});

test('a defer flag that is not a flag is rejected', async () => {
  const stop = registerFeatureLayer({ id: 'broken', title: '坏的', messages: () => [{ role: 'system', content: 'LATE', defer: 'yes' }] });
  try {
    await assert.rejects(buildModelMessages(settings(['layer:broken', 'input'], ['broken']), context()), /功能层返回的消息格式无效/);
  } finally { stop(); }
});
