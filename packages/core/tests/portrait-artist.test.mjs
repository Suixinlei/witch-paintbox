import assert from 'node:assert/strict';
import test from 'node:test';
import { portraitArtist, portraitArtistHint } from '../dist/portrait-artist.js';

// The service illustrates a Risu card with its bound preset and falls back to the global words otherwise; 生成角色图 must agree.
const settings = { positive: 'global words', negative: 'global negative', artists: [
  { id: 'ink', name: '水墨', positive: 'ink wash', negative: 'ink negative' },
  { id: 'bare', name: '露胸版', positive: 'bare', negative: '' }] };

test("a card's bound preset replaces the global artist words", () => {
  assert.deepEqual(portraitArtist(settings, 'ink'), { id: 'ink', name: '水墨', positive: 'ink wash', negative: 'ink negative' });
  assert.match(portraitArtistHint(settings, 'bare'), /画师词用本卡绑定的「露胸版」/);
});

test('an unbound card keeps the global artist words', () => {
  assert.equal(portraitArtist(settings, undefined), null);
  assert.equal(portraitArtist(settings, ''), null);
  assert.match(portraitArtistHint(settings, undefined), /^生图参数沿用生图 API 的设置，画师词沿用全局，/);
});

test('a binding to a preset that no longer exists falls back to the global words and says so', () => {
  assert.equal(portraitArtist(settings, 'gone'), null);
  assert.match(portraitArtistHint(settings, 'gone'), /画师词沿用全局（本卡绑定的预设已不存在）/);
});
