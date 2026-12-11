import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import sharp from 'sharp';
import { defaultAllImageSettings } from '@witch-paintbox/plugin-sifang/runtime/image-settings.js';
import { registerBuiltinLayers } from '@witch-paintbox/plugin-sifang/runtime/builtin-layers.js';
import { defaultModelSettings, modelPresetSettings, validateAllModelSettings } from '@witch-paintbox/plugin-sifang/runtime/model-settings.js';
import { defaultSettings } from '@witch-paintbox/plugin-sifang/runtime/settings.js';
import { DRAW_INTERVAL_MS, fetchNovelAI } from '../request.mjs';
import { requestServiceModel } from '@witch-paintbox/plugin-sifang/runtime/model-api.js';
import { applyImageInsertions, createImageInsertionPlan } from '@witch-paintbox/plugin-sifang/runtime/image-insertion.js';
import { parseImageMarkers } from '@witch-paintbox/plugin-sifang/runtime/image-markers.js';
import { prepareImagePrompt } from '@witch-paintbox/plugin-sifang/runtime/image-prompt.js';
import { drawNovelAI } from '@witch-paintbox/plugin-sifang/runtime/novelai-draw.js';
import { snapshotCharacters } from '@witch-paintbox/plugin-sifang/runtime/novelai.js';
import { imagePlanningInput } from '@witch-paintbox/plugin-sifang/runtime/image-planning.js';
import { setServiceRasterDecoder } from '@witch-paintbox/plugin-sifang/runtime/raster-image.js';
import { PACKET_TYPE, packet, unpack } from '@witch-paintbox/plugin-sifang/runtime/service-protocol.js';
import { openRisuConfig, risuDefaults, risuLibrary } from '../risu.mjs';
import { createImageJobs } from '../jobs.mjs';
import { drawTrace } from '../draw-timing.mjs';

test('Risu migrates old character outfits once, backs up the original and preserves card isolation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paintbox-risu-migration-'));
  try {
    const original = JSON.stringify({ revision: 'old', preferences: risuDefaults, cards: ['one', 'two'].map(id => ({
      card: { chaId: id, name: id }, library: { people: [{ id: 'actor', name: '角色', appearance: id,
        negative: 'blur', aliases: ['别名'], defaultOutfitId: 'daily', outfits: [{ id: 'daily', name: '日常装', description: 'dress' }] }],
        backgrounds: [{ name: '庭院', description: 'garden' }] },
    })) });
    await writeFile(join(directory, 'risu.json'), original);
    const migrated = await openRisuConfig(directory);
    const anchor = migrated.card('one').library.anchors[0];
    assert.equal(anchor.selectedOutfitId, 'daily');
    assert.equal(anchor.outfits[0].tags, 'dress');
    assert.equal(anchor.negative, 'blur');
    assert.ok(anchor.aliases.includes('别名'));
    assert.equal(migrated.card('two').library.anchors[0].appearance, 'two');
    assert.equal(migrated.card('one').library.people, undefined);
    const backups = (await readdir(directory)).filter(name => name.startsWith('risu.before-anchors-'));
    assert.equal(backups.length, 1);
    assert.equal(await readFile(join(directory, backups[0]), 'utf8'), original);
    await openRisuConfig(directory);
    assert.equal((await readdir(directory)).filter(name => name.startsWith('risu.before-anchors-')).length, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('Risu portraits endpoint serves panel-sized copies of one card, honours the library revision and the preference', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'paintbox-risu-portraits-'));
  const solid = (width, height, color) => sharp({ create: { width, height, channels: 3, background: color } });
  const png = await solid(200, 300, '#aa5c72').png().toBuffer();
  const jpeg = await solid(120, 90, '#5c72aa').jpeg().toBuffer();
  const webp = await solid(900, 1400, '#72aa5c').webp().toBuffer();
  const dataUrl = (type, bytes) => `data:${type};base64,${bytes.toString('base64')}`;
  const anchor = (id, name, aliases, portrait) => ({ id, name, aliases, appearance: '', negative: '', outfits: [], selectedOutfitId: '', portrait, updatedAt: 1 });
  // Saved before statusPortraits existed; the flag must default on instead of rejecting the file.
  await writeFile(join(root, 'risu.json'), JSON.stringify({ version: 2, revision: 'rev-1',
    preferences: { enabled: false, maxIllustrations: 3, dynamicSize: true, maxInputChars: 100000 }, cards: [
      { card: { chaId: 'card-0', name: '学园' }, library: { backgrounds: [], anchors: [
        anchor('chenhai', '镇海（Chen Hai）', ['Zhen Hai'], dataUrl('image/png', png)),
        anchor('lucie', '露琪亚', [], dataUrl('image/jpeg', jpeg)),
        anchor('plain', '无图', [], null),
        anchor('broken', '坏图', [], 'data:image/png;base64,bm90IGFuIGltYWdl'),
      ] } },
      { card: { chaId: 'card-1', name: '另一张卡' }, library: { backgrounds: [], anchors: [
        anchor('other', '其他', [], dataUrl('image/webp', webp)),
      ] } },
    ] }));
  assert.equal((await openRisuConfig(root)).snapshot().preferences.statusPortraits, true);
  const token = randomBytes(32).toString('hex');
  const risuToken = randomBytes(32).toString('hex');
  let child;
  let url;
  async function start() {
    child = spawn(process.execPath, [fileURLToPath(new URL('../index.mjs', import.meta.url))], { env: {
      ...process.env, PAINTBOX_TOKEN: token, PAINTBOX_RISU_TOKEN: risuToken, PAINTBOX_HOST: '127.0.0.1', PAINTBOX_PORT: '0', PAINTBOX_DATA_DIR: root,
    }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Service startup timed out')), 5000);
      let log = '';
      let stderr = '';
      child.stderr.on('data', part => { stderr += part.toString(); });
      child.stdout.on('data', part => {
        log += part.toString();
        const address = /127\.0\.0\.1:(\d+)/.exec(log);
        if (address) { clearTimeout(timer); resolve(address[1]); }
      });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`Service exited (${code}) ${stderr}`)); });
    });
    url = `http://127.0.0.1:${port}/v1`;
  }
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  };
  const send = (path, body, key = risuToken) => fetch(`${url}/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const portraits = async (body, key) => {
    const response = await send('risu/portraits', body, key);
    assert.equal(response.status, 200, response.ok ? '' : await response.text());
    assert.equal(response.headers.get('Content-Type'), PACKET_TYPE);
    const { value, blobs } = await unpack(await response.blob());
    return { ...value, blobs };
  };
  try {
    await start();
    assert.equal((await send('risu/portraits', { cardId: 'card-0' }, 'invalid')).status, 401);
    const first = await portraits({ cardId: 'card-0' });
    assert.equal(first.revision, 'rev-1');
    assert.deepEqual(first.portraits, [
      { id: 'chenhai', name: '镇海（Chen Hai）', aliases: ['Zhen Hai'], blobIndex: 0 },
      { id: 'lucie', name: '露琪亚', aliases: [], blobIndex: 1 },
    ], 'portraits without an image and undecodable images are skipped');
    assert.deepEqual(first.blobs.map(blob => blob.type), ['image/webp', 'image/webp']);
    assert.deepEqual(await sharp(Buffer.from(await first.blobs[0].arrayBuffer())).metadata().then(({ format, width, height }) => ({ format, width, height })),
      { format: 'webp', width: 200, height: 300 }, 'small portraits are not enlarged');
    const stale = await send('risu/portraits', { cardId: 'card-0', revision: 'rev-1' });
    assert.deepEqual(await stale.json(), { revision: 'rev-1', unchanged: true });
    // Newer plugins take content-addressed links and let the page load the pictures itself.
    const links = await send('risu/portraits', { cardId: 'card-0', links: true });
    assert.equal(links.status, 200);
    const table = await links.json();
    assert.equal(table.revision, 'rev-1');
    assert.deepEqual(table.portraits.map(({ id }) => id), ['chenhai', 'lucie']);
    const [chenhai, lucie] = table.portraits;
    assert.deepEqual([chenhai.width, chenhai.height, lucie.width, lucie.height], [200, 300, 120, 90]);
    assert.match(chenhai.thumb, /^\/v1\/risu\/portrait\/card-0\/[a-f0-9]{32}\.webp$/);
    assert.equal(chenhai.full, chenhai.thumb.replace(/\.webp$/, '.full.png'));
    assert.equal(lucie.full, lucie.thumb.replace(/\.webp$/, '.full.jpeg'));
    assert.equal((await send('risu/portraits', { cardId: 'card-0', links: 'yes' })).status, 400);
    assert.deepEqual(await (await send('risu/portraits', { cardId: 'card-0', revision: 'rev-1', links: true })).json(), { revision: 'rev-1', unchanged: true });
    // Picture links are absolute paths from the service origin and need no token at all.
    const picture = (path, options) => fetch(`${url.slice(0, -3)}${path}`, options);
    const thumb = await picture(chenhai.thumb);
    assert.equal(thumb.status, 200);
    assert.equal(thumb.headers.get('Content-Type'), 'image/webp');
    assert.equal(thumb.headers.get('Cache-Control'), 'private, max-age=31536000, immutable');
    assert.deepEqual(Buffer.from(await thumb.arrayBuffer()), Buffer.from(await first.blobs[0].arrayBuffer()));
    const original = await picture(chenhai.full);
    assert.equal(original.headers.get('Content-Type'), 'image/png');
    assert.deepEqual(Buffer.from(await original.arrayBuffer()), png);
    assert.deepEqual(Buffer.from(await (await picture(lucie.full)).arrayBuffer()), jpeg);
    // Another card, an unknown card, another extension and a wrong digest are unknown pictures; a missing suffix is not a picture link at all.
    for (const unknown of [
      chenhai.thumb.replace('card-0', 'card-1'), chenhai.thumb.replace('card-0', 'no-such-card'), chenhai.full.replace('.full.png', '.full.jpeg'),
      chenhai.thumb.slice(0, -6) + (chenhai.thumb.at(-6) === '0' ? '1' : '0') + '.webp',
    ]) assert.equal((await picture(unknown)).status, 404, unknown);
    for (const malformed of [chenhai.thumb.replace(/\.webp$/, ''), '/v1/risu/portrait/card-0/../card-1/x.webp'])
      assert.equal((await picture(malformed)).status, 401, malformed);
    assert.equal((await picture(chenhai.thumb, { method: 'POST' })).status, 401);
    const second = await portraits({ cardId: 'card-1' });
    assert.deepEqual(second.portraits.map(({ id }) => id), ['other']);
    const large = await sharp(Buffer.from(await second.blobs[0].arrayBuffer())).metadata();
    assert.ok(large.format === 'webp' && large.width <= 640 && large.height <= 960 && Math.max(large.width, large.height) === 960);
    assert.deepEqual((await portraits({ cardId: 'unknown' }, token)).portraits, []);
    for (const body of [{}, { cardId: 'not an id' }, { cardId: 'card-0', revision: 7 }]) {
      assert.equal((await send('risu/portraits', body)).status, 400);
    }
    const off = { enabled: false, autoDraw: true, maxIllustrations: 3, dynamicSize: true, maxInputChars: 100000, statusPortraits: false };
    const saved = await send('admin/risu/preferences', { revision: 'rev-1', preferences: off }, token);
    assert.equal(saved.status, 200);
    const next = (await saved.json()).revision;
    assert.notEqual(next, 'rev-1');
    assert.deepEqual(await (await send('risu/preferences')).json(), off);
    const disabled = await portraits({ cardId: 'card-0', revision: 'rev-1' });
    assert.equal(disabled.revision, next);
    assert.deepEqual([disabled.portraits, disabled.blobs.length], [[], 0], 'a stale revision is never reported as unchanged');
    assert.deepEqual(await (await send('risu/portraits', { cardId: 'card-0', revision: next })).json(), { revision: next, unchanged: true });
    await stop();
    await start();
    assert.deepEqual(await (await send('risu/preferences')).json(), off);
    assert.deepEqual((await portraits({ cardId: 'card-0' })).portraits, []);
    const on = await send('admin/risu/preferences', { revision: next, preferences: { ...off, statusPortraits: true } }, token);
    assert.equal((await portraits({ cardId: 'card-0' })).portraits.length, 2);
    assert.equal((await send('risu/portraits', { cardId: 'card-0', revision: (await on.json()).revision })).status, 200);
  } finally {
    await stop();
    await rm(root, { recursive: true, force: true });
  }
});

test('Risu planning output keeps environmental tags global and expands unambiguous short names', async () => {
  const { anchors } = risuLibrary({ card: {}, library: { people: [
    { id: 'lumi', name: '露米（Lumi）', appearance: 'white hair' },
    { id: 'ren', name: '小仁', appearance: 'black hair' },
  ] } });
  const scene = '1boy, 1girl | garden, moonlight | @露米, holding a lantern | @小仁, walking';
  const prepared = await prepareImagePrompt(scene, '', 'watercolor', 22, { anchors, outfits: [] });
  assert.equal(prepared.positive, 'watercolor, 1boy, 1girl, garden, moonlight');
  assert.deepEqual(prepared.characters.map(character => character.positive), ['white hair, holding a lantern', 'black hair, walking']);
});

test('composition coordinates stay bound to appearance and negative fields through NAI model conversion', async () => {
  setServiceRasterDecoder(async blob => {
    const { width, height } = await sharp(Buffer.from(await blob.arrayBuffer())).metadata();
    return { width, height };
  });
  const library = { anchors: [
    { id: 'a', name: '银发', aliases: [], appearance: 'silver hair', negative: 'black hair', outfits: [], selectedOutfitId: '' },
    { id: 'b', name: '黑发', aliases: [], appearance: 'black hair', negative: '', outfits: [], selectedOutfitId: '' },
  ], outfits: [] };
  const scene = '2girls, garden | @position(0.26,0.48) @银发, sitting on the left ~ red eyes | @position(0.74,0.52) @黑发, standing on the right';
  const prompt = await prepareImagePrompt(scene, 'blur', 'watercolor', 22, library);
  assert.equal(prompt.characters[0].positive, 'silver hair, sitting on the left');
  assert.equal(prompt.characters[0].negative, 'red eyes, black hair');
  assert.doesNotMatch(JSON.stringify(prompt), /@position/);
  const jpeg = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#aa5c72' } }).jpeg().toBuffer();
  for (const model of ['nai-diffusion-5-full', 'nai-diffusion-4-5-full', 'nai-diffusion-4-full']) {
    const settings = defaultAllImageSettings().profiles.novelai;
    settings.connection.key = 'fixture-key';
    settings.parameters.model = model;
    let request;
    const result = await drawNovelAI(settings, prompt, new AbortController().signal, undefined,
      { state: { items: [], normalize: false } }, async (_url, options) => {
        request = JSON.parse(options.body);
        return new Response(jpeg, { headers: { 'Content-Type': 'image/jpeg' } });
      });
    const centers = model.startsWith('nai-diffusion-5') ? [{ x: 0.26, y: 0.48 }, { x: 0.74, y: 0.52 }]
      : [{ x: 0.3, y: 0.5 }, { x: 0.7, y: 0.5 }];
    assert.equal(request.parameters.use_coords, true);
    assert.equal(request.parameters.v4_prompt.use_coords, true);
    assert.deepEqual(request.parameters.v4_prompt.caption.char_captions.map(item => item.centers[0]), centers);
    assert.deepEqual(request.parameters.v4_negative_prompt.caption.char_captions.map(item => item.centers[0]), centers);
    assert.deepEqual(request.parameters.characterPrompts.map(item => item.center), centers);
    assert.deepEqual(result.characters.map(item => item.center), centers);
    assert.equal(request.parameters.characterPrompts[0].uc, 'red eyes, black hair');
  }
  const legacy = await prepareImagePrompt('2girls | silver hair | black hair', '', '', 22, library);
  assert.ok(legacy.characters.every(character => character.center === undefined));
  for (const position of ['(1.2,0.5)', '(NaN,0.5)', '(0.5,-1)']) {
    await assert.rejects(prepareImagePrompt(`garden | @position${position} @银发`, '', '', 22, library), /角色位置无效/);
  }
  const plan = createImageInsertionPlan('两人在花园里。', []);
  assert.match(imagePlanningInput(plan), /@position\(x,y\)/);
  assert.match(imagePlanningInput(plan, [{ pointIds: [plan.points[0].id] }]), /@position\(x,y\)/);
  assert.doesNotMatch(imagePlanningInput(plan, undefined, false), /@position/);
});

test('a character column that lost its leading bar still expands its anchor', async () => {
  const library = { anchors: [
    { id: 'a', name: '银发', aliases: [], appearance: 'silver hair', negative: '',
      outfits: [{ id: 'dress', name: '礼服', tags: 'white dress' }], selectedOutfitId: 'dress' },
  ], outfits: [] };
  // Seen live on 2026-11-28: a one-character illustration came back with the reference as plain text and no anchor.
  const scene = '1girl, nsfw, a girl kneeling on a cushion. @position(0.5,0.55) @银发:礼服, She kneels with her back straight.';
  const prompt = await prepareImagePrompt(scene, '', '', 22, library);
  assert.equal(prompt.positive, '1girl, nsfw, a girl kneeling on a cushion.');
  assert.equal(prompt.characters.length, 1);
  assert.match(prompt.characters[0].positive, /^silver hair, white dress, She kneels with her back straight\.$/);
  assert.deepEqual(prompt.characters[0].center, { x: 0.5, y: 0.55 });
  assert.doesNotMatch(JSON.stringify(prompt), /@position|@银发/);
  // Two characters where only the second one kept its bar.
  const pair = '1boy, 1girl, garden. @position(0.3,0.5) @银发, waving | @position(0.7,0.5) boy, black hair';
  const both = await prepareImagePrompt(pair, '', '', 22, library);
  assert.equal(both.positive, '1boy, 1girl, garden.');
  assert.deepEqual(both.characters.map(character => character.center), [{ x: 0.3, y: 0.5 }, { x: 0.7, y: 0.5 }]);
  assert.equal(both.characters[1].positive, 'boy, black hair');
  // A reference that is already in a proper column is left alone.
  const proper = await prepareImagePrompt('1girl, garden | @position(0.5,0.5) @银发, standing', '', '', 22, library);
  assert.equal(proper.positive, '1girl, garden');
  assert.equal(proper.characters.length, 1);
});

test('positioned prose continuations stay on their character instead of becoming unpositioned cast', async () => {
  const prompt = await prepareImagePrompt(
    '1boy, 2girls, garden | @position(0.3,0.42) boy, black hair | @position(0.42,0.6) girl, silver hair | She kneels beside a flower bed. | @position(0.72,0.62) girl, brown hair | She holds a watering can. ~ red eyes',
    'blur', '', 22, { anchors: [], outfits: [] });
  assert.equal(prompt.characters.length, 3);
  assert.deepEqual(prompt.characters.map(character => character.center), [
    { x: 0.3, y: 0.42 }, { x: 0.42, y: 0.6 }, { x: 0.72, y: 0.62 },
  ]);
  assert.match(prompt.characters[1].positive, /silver hair, She kneels/);
  assert.match(prompt.characters[2].positive, /brown hair, She holds/);
  assert.equal(prompt.characters[2].negative, 'red eyes');
  assert.equal(snapshotCharacters(prompt.characters, 'nai-diffusion-5-full').length, 3);
});

test('reserved 无服装 works as a shared-outfit token while unknown names fall back to the default', async () => {
  const anchors = [{
    id: 'sali', name: '莎莉', aliases: [], appearance: 'silver hair', negative: '',
    outfits: [{ id: 'daily', name: '日常装', tags: 'school uniform' }], selectedOutfitId: 'daily',
  }];
  const outfits = [{ id: 'travel', name: '旅行装', tags: 'travel dress' }];
  const library = { anchors, outfits };
  const viaShared = await prepareImagePrompt('garden | @莎莉, #无服装', '', '', 22, library);
  assert.ok(viaShared.characters[0].positive.includes('silver hair'));
  assert.ok(!viaShared.characters[0].positive.includes('school uniform'));
  assert.ok(!viaShared.positive.includes('无服装') && !viaShared.characters[0].positive.includes('无服装'));
  const viaColon = await prepareImagePrompt('garden | @莎莉:无服装', '', '', 22, library);
  assert.ok(!viaColon.characters[0].positive.includes('school uniform'));
  const dressed = await prepareImagePrompt('garden | @莎莉, #旅行装', '', '', 22, library);
  assert.ok(dressed.characters[0].positive.includes('travel dress'));
  const owned = await prepareImagePrompt('garden | @莎莉, #日常装', '', '', 22, library);
  assert.ok(owned.characters[0].positive.includes('school uniform'));
  assert.equal(owned.characters[0].positive.split('school uniform').length, 2);
  const guessed = await prepareImagePrompt('garden | @莎莉, #不存在的服装', '', '', 22, library);
  assert.ok(guessed.characters[0].positive.includes('silver hair'));
  assert.ok(guessed.characters[0].positive.includes('school uniform'));
  assert.ok(!guessed.characters[0].positive.includes('不存在的服装'));
});

test('standalone service plans once, returns a binary image once and keeps history across restart', { timeout: 65000 }, async () => {
  const jpeg = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#aa5c72' } }).jpeg().toBuffer();
  const calls = [];
  let plansTwo = false;
  let emptyPlan = false;
  let secondPrompt = 'broken result';
  let activeDraws = 0;
  let finishedDrawAt;
  const drawIntervals = [];
  let peakDraws = 0;
  let onActiveCancelFixture;
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    calls.push({ url: req.url, body, key: req.headers.authorization });
    let output;
      if (req.url === '/v1/chat/completions') {
        const input = JSON.stringify(body.tools);
        const points = Array.from(input.matchAll(/【插入点 (P\d+)】/g), match => match[1]);
        const rows = [{ at: points[0], summary: '庭院', prompt: '@角色, moonlit courtyard' }];
        if (plansTwo) rows.push({ at: points[1] ?? points[0], summary: '第二张配图', prompt: secondPrompt });
        output = { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'emit_witch_paintbox_plan', arguments: JSON.stringify({ plan_json: JSON.stringify(emptyPlan ? [] : rows) }) } }] } }],
          usage: { prompt_tokens: 1000, completion_tokens: 40, prompt_cache_hit_tokens: 640, prompt_cache_miss_tokens: 360 } };
      } else {
      if (finishedDrawAt !== undefined) drawIntervals.push(performance.now() - finishedDrawAt);
      peakDraws = Math.max(peakDraws, ++activeDraws);
      try {
        if (body.input === 'cancelled caller') onActiveCancelFixture?.();
        await wait(75);
        if (body.input === 'broken result') { res.writeHead(429).end(); return; }
        // The global brushwork prefix precedes the scene once the style below is saved.
        if (body.input.endsWith('dropped connection')) { req.socket.destroy(); return; }
        res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(jpeg);
        return;
      } finally { activeDraws--; finishedDrawAt = performance.now(); }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(output));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const remote = `http://127.0.0.1:${upstream.address().port}/v1`;
  const root = await mkdtemp(join(tmpdir(), 'witch-paintbox-service-'));
  const token = randomBytes(32).toString('hex');
  const risuToken = randomBytes(32).toString('hex');
  const origin = 'https://fixture.invalid';
  let child;
  let url;
  let serviceLog = '';
  async function start() {
    child = spawn(process.execPath, [fileURLToPath(new URL('../index.mjs', import.meta.url))], { env: {
      ...process.env, PAINTBOX_TOKEN: token, PAINTBOX_RISU_TOKEN: risuToken, PAINTBOX_HOST: '127.0.0.1', PAINTBOX_PORT: '0', PAINTBOX_ORIGINS: origin,
      PAINTBOX_DATA_DIR: root, PAINTBOX_CONCURRENCY: '4', PAINTBOX_MODEL_URL: remote, PAINTBOX_MODEL_KEY: 'fixture-model-key', PAINTBOX_MODEL_NAME: 'fixture-model',
    }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Service startup timed out')), 5000);
      let log = '';
      let stderr = '';
      child.stderr.on('data', part => { stderr += part.toString(); serviceLog += part.toString(); });
      child.stdout.on('data', part => {
        serviceLog += part.toString();
        log += part.toString();
        const address = /127\.0\.0\.1:(\d+)/.exec(log);
        if (address) { clearTimeout(timer); resolve(address[1]); }
      });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`Service exited (${code}) ${stderr}`)); });
    });
    url = `http://127.0.0.1:${port}/v1`;
  }
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }
  const send = (path, body, overrides = {}, signal) => fetch(`${url}/${path}`, {
    signal,
    method: body === undefined ? 'GET' : 'POST',
    headers: { Origin: origin, Authorization: `Bearer ${token}`, ...overrides,
      ...(body === undefined ? {} : { 'Content-Type': body instanceof Blob ? PACKET_TYPE : 'application/json' }) },
    body: body === undefined || body instanceof Blob ? body : JSON.stringify(body),
  });
  try {
    await start();
    assert.equal((await send('health', undefined, { Authorization: 'invalid' })).status, 401);
    assert.equal((await send('health', undefined, { Origin: 'https://unexpected.invalid' })).status, 403);
    assert.deepEqual(await (await send('health')).json(), { version: 3, revision: null });
    const original = '角色走进庭院。\n\n月光照在水面上。';
    assert.equal((await send('plan', { original, excludedTags: [] })).status, 409);

    const imageSettings = defaultAllImageSettings();
    imageSettings.activeProvider = 'openai';
    const settings = imageSettings.profiles.novelai;
    // Legacy GPT profile with a stale key; the service must drop the whole channel on import.
    imageSettings.profiles.openai = { ...settings, provider: 'openai', connection: { channel: 'official', url: '', key: 'legacy-image-secret', appendSuffix: true } };
    settings.connection = { channel: 'custom', url: remote, key: 'fixture-image-key', appendSuffix: true };
    const model = validateAllModelSettings(defaultModelSettings());
    model.api.transport = 'nonstream';
    const preset = defaultModelSettings('novelai');
    preset.head = [{ id: 'fixture', name: 'fixture', role: 'system', enabled: true, content: 'Choose a marked location.' }];
    preset.tail = [
      { id: 'fixture-tail', name: 'fixture-tail', role: 'system', enabled: true, content: 'Return only the requested JSON. {{getvar::生图数量要求}}' },
      { id: 'fixture-quantity', name: 'fixture-quantity', role: 'system', enabled: true, content: '{{setvar::生图数量要求::可跳过配图}}' },
    ];
    preset.promptOrder = ['prompt:fixture', 'layer:worldbook', 'input', 'layer:anchors', 'prompt:fixture-tail', 'prompt:fixture-quantity'];
    preset.enabledLayers = ['anchors', 'worldbook'];
    preset.worldbooks = [{ name: 'Global artwork', entries: ['courtyard', 'ocean'] }];
    model.presets.novelai = modelPresetSettings(preset);
    const worldbooks = [{ name: 'Global artwork', entries: [
      { id: 'courtyard', name: 'Courtyard', content: 'GLOBAL_COURTYARD_LIGHTING', enabled: true,
        activation: { constant: false, keys: ['庭院'], secondaryKeys: [], selective: false, selectiveLogic: 0, caseSensitive: false, matchWholeWords: false } },
      { id: 'ocean', name: 'Ocean', content: 'UNMATCHED_OCEAN_LIGHTING', enabled: true,
        activation: { constant: false, keys: ['海岸'], secondaryKeys: [], selective: false, selectiveLogic: 0, caseSensitive: false, matchWholeWords: false } },
    ] }];
    const archive = {
      format: 'witch-paintbox-config', version: 2, kind: 'all', includesKeys: true, exportedAt: new Date().toISOString(),
      data: { image: imageSettings, model, preferences: defaultSettings(), sharedOutfits: [], worldbooks, anchors: [{
        id: 'actor', name: '角色', aliases: [], appearance: 'blue coat', negative: '', outfits: [],
        selectedOutfitId: '', portrait: null, updatedAt: 1,
      }] },
    };
    const config = revision => packet({ revision, normalize: false, vibes: [] }, [new Blob([JSON.stringify(archive)])]);
    const migrated = await send('config', config(null));
    assert.equal(migrated.status, 200, migrated.ok ? '' : await migrated.text());
    const first = (await migrated.json()).revision;
    assert.ok(first);
    assert.equal((await send('config', config(null))).status, 409);
    const updated = await send('config', config(first));
    assert.equal(updated.status, 200, updated.ok ? '' : await updated.text());
    const { revision } = await updated.json();
    assert.notEqual(revision, first);
    const downloaded = await unpack(await (await send('config')).blob());
    assert.equal(downloaded.value.revision, revision);
    assert.doesNotMatch(await downloaded.blobs[0].text(), /legacy-image-secret/);
    const stored = await unpack(new Blob([await readFile(join(root, 'settings.wp'))], { type: PACKET_TYPE }));
    const savedSource = await stored.blobs[0].text();
    const savedArchive = JSON.parse(savedSource);
    assert.equal(savedArchive.data.image.activeProvider, 'novelai');
    assert.deepEqual(Object.keys(savedArchive.data.image.profiles), ['novelai']);
    assert.deepEqual(Object.keys(savedArchive.data.model.presets), ['novelai']);
    assert.doesNotMatch(savedSource, /legacy-image-secret/);
    assert.equal((await send('image-models', { provider: 'openai' })).status, 404);
    const prompts = await (await send('admin/prompts')).json();
    assert.deepEqual(prompts.entries, [...preset.head, ...preset.tail]);
    assert.equal(prompts.provider, 'NAI');
    assert.doesNotMatch(JSON.stringify(prompts), /fixture-(image|model)-key/);
    assert.equal((await send('admin/prompts', undefined, { Authorization: `Bearer ${risuToken}` })).status, 403);

    const { value: result } = await unpack(await (await send('plan', { original, excludedTags: [] })).blob());
    assert.equal(result.added?.length, 1, JSON.stringify(result));
    assert.equal(parseImageMarkers(result.text)[0].summary, '庭院');
    assert.match(result.text, /^角色走进庭院。/);
    assert.match(result.text, /月光照在水面上。/);
    assert.equal(calls[0].key, 'Bearer fixture-model-key');
    assert.equal(calls[0].body.model, 'fixture-model');
    assert.equal(calls[0].body.stream, false);
    assert.equal(calls[0].body.tools[0].function.name, 'emit_witch_paintbox_plan');
    assert.match(JSON.stringify(calls[0].body.tools), /GLOBAL_COURTYARD_LIGHTING/);
    assert.doesNotMatch(JSON.stringify(calls[0].body.tools), /UNMATCHED_OCEAN_LIGHTING/);
    assert.match(JSON.stringify(calls[0].body.tools), /blue coat/);
    assert.match(JSON.stringify(calls[0].body.tools), /Return only the requested JSON\./);
    assert.match(JSON.stringify(calls[0].body.tools), /@position\(x,y\)/);
    // The dashboard reads the cached share of the newest plans from these counts.
    assert.deepEqual((await (await send('admin/status')).json()).planCache, { requests: 1, hit: 640, miss: 360 });

    const markerKey = JSON.stringify(['scope', 'chat', 'floor', parseImageMarkers(result.text)[0].raw, 1, 0]);
    const response = await send('images', {
      input: { scene: '@角色, moonlit courtyard' },
      history: { id: 'finished', markerKey, title: '庭院' },
    });
    assert.equal(response.status, 200, response.ok ? '' : await response.text());
    const image = await unpack(await response.blob());
    assert.equal(image.value.history.id, 'finished');
    assert.equal(image.value.history.error, undefined);
    assert.equal(image.value.copyPrompt, 'blue coat, moonlit courtyard');
    assert.equal(image.value.parameters.width, settings.parameters.width);
    assert.equal(image.blobs[0].type, 'image/jpeg');
    assert.deepEqual(Buffer.from(await image.blobs[0].arrayBuffer()), jpeg);
    assert.deepEqual(calls.map(call => call.url), ['/v1/chat/completions', '/v1/ai/generate-image']);
    assert.equal(calls[1].body.input, 'blue coat, moonlit courtyard');
    assert.equal(calls[1].key, 'Bearer fixture-image-key');

    plansTwo = true;
    const combining = send('plan', {
      original, excludedTags: [], draw: { scope: 'scope', chatId: 'chat', historyId: 'batch-floor', sourceName: '测试', delay: 0 },
    });
    let queuedTogether = false;
    for (let poll = 0; poll < 30 && !queuedTogether; poll++) {
      const { draw } = await (await send('admin/status')).json();
      queuedTogether = draw.active === 1 && draw.queued === 1;
      if (!queuedTogether) await wait(25);
    }
    assert.ok(queuedTogether, 'each planned picture immediately has its own queue position');
    const combined = await combining;
    assert.equal(combined.status, 200);
    const batch = await unpack(await combined.blob());
    assert.equal(batch.value.added.length, 2);
    assert.equal(batch.value.pictures.length, 2);
    assert.equal(batch.blobs.length, 1);
    assert.equal(batch.value.pictures[0].entry.markerKey, batch.value.pictures[0].markerKey);
    assert.match(batch.value.pictures[1].error, /过多|额度/);
    assert.equal(calls.length, 5);

    const pressure = await Promise.all([
      send('images', { input: { scene: 'first manual job' } }),
      send('plan', { original, excludedTags: [], draw: { scope: 'stress', chatId: 'chat', historyId: 'stress-floor', delay: 0 } }),
      send('images', { input: { scene: 'second manual job' } }),
    ]);
    assert.ok(pressure.every(response => response.ok));
    const outputs = await Promise.all(pressure.map(async response => unpack(await response.blob())));
    assert.deepEqual(outputs.map(output => output.blobs.length), [1, 1, 1]);
    assert.equal(peakDraws, 1, 'manual jobs and the automatic batch share a serial queue');
    assert.equal(calls.length, 10);

    const entered = new Promise(resolve => { onActiveCancelFixture = resolve; });
    const abort = new AbortController();
    const cancelled = send('images', { input: { scene: 'cancelled caller' } }, {}, abort.signal);
    await entered;
    abort.abort();
    const next = send('images', { input: { scene: 'following job' } });
    await assert.rejects(cancelled, { name: 'AbortError' });
    const afterCancel = await unpack(await (await next).blob());
    assert.equal(afterCancel.blobs.length, 1);
    assert.equal(peakDraws, 1, 'disconnecting a running draw keeps its slot until the provider finishes');
    assert.equal(calls.length, 12);

    const risu = { Authorization: `Bearer ${risuToken}` };
    assert.equal((await send('health', undefined, risu)).status, 200);
    assert.equal((await send('config', undefined, risu)).status, 403);
    assert.equal((await send('history/delete', { id: 'finished' }, risu)).status, 403);
    assert.equal((await send('plan', { original, excludedTags: [], draw: { scope: 'scope' } }, risu)).status, 400);
    const limited = await send('plan', { original, excludedTags: [], maxImages: 1,
      draw: { scope: 'risu:actor', chatId: 'chat', historyId: 'risu-floor', delay: 0 } }, risu);
    assert.equal(limited.status, 200);
    const limitedBatch = await unpack(await limited.blob());
    assert.equal(limitedBatch.value.added.length, 1);
    assert.equal(limitedBatch.value.pictures.length, 1);
    assert.equal(limitedBatch.blobs.length, 1);
    assert.equal(parseImageMarkers(limitedBatch.value.text).length, 1);
    assert.equal(limitedBatch.value.added[0].summary, '庭院');
    assert.match(limitedBatch.value.warnings[0], /保留前 1 张/);
    assert.equal(calls.length, 14, 'only the retained illustration starts an upstream draw');
    secondPrompt = 'still lake';
    const risuBatch = await unpack(await (await send('plan', { original, excludedTags: [], maxImages: 2,
      draw: { scope: 'risu:actor', chatId: 'chat', historyId: 'risu-floor', delay: 0 } }, risu)).blob());
    assert.equal(risuBatch.value.pictures.length, 2);
    assert.equal(risuBatch.blobs.length, 2);
    assert.equal(peakDraws, 1);
    const risuImageId = risuBatch.value.pictures[0].entry.id;
    assert.deepEqual(Buffer.from(await risuBatch.blobs[0].arrayBuffer()), jpeg);
    const risuImage = await unpack(await (await send('history/image', { id: risuImageId }, risu)).blob());
    assert.equal(risuImage.value.entries[0].id, risuImageId);
    const unrelated = await unpack(await (await send('history/image', { id: batch.value.pictures[0].entry.id }, risu)).blob());
    assert.equal(unrelated.blobs.length, 0);

    await stop();
    await start();
    assert.equal((await (await send('health')).json()).revision, revision);
    const history = await unpack(await (await send('history/marker', { markerKey })).blob());
    assert.equal(history.value.entries[0].id, 'finished');
    assert.deepEqual(Buffer.from(await history.blobs[0].arrayBuffer()), jpeg);
    const page = await unpack(await (await send('history/page', { scope: 'scope', before: null, limit: 12 })).blob());
    assert.equal(page.value.entries.length, 2);
    assert.ok(page.value.entries.some(entry => entry.id === batch.value.pictures[0].entry.id));
    await send('history/delete', { id: 'finished' });
    assert.deepEqual((await unpack(await (await send('history/marker', { markerKey })).blob())).value.entries, []);
    const batchKey = batch.value.pictures[0].markerKey;
    const grouped = await unpack(await (await send('history/marker', { markerKeys: [markerKey, batchKey], latest: true })).blob());
    assert.equal(grouped.value.groups.length, 2);
    assert.equal(grouped.value.groups[0].markerKey, markerKey);
    assert.deepEqual(grouped.value.groups[0].entries, []);
    assert.equal(grouped.value.groups[1].entries[0].markerKey, batchKey);
    assert.equal(grouped.blobs.length, 1);
    const meta = await unpack(await (await send('history/marker', { markerKeys: [markerKey, batchKey], latest: true, embed: false })).blob());
    assert.equal(meta.value.groups.length, 2);
    assert.deepEqual(meta.value.groups[0].entries, []);
    assert.equal(meta.value.groups[1].entries[0].markerKey, batchKey);
    assert.equal(meta.blobs.length, 0);
    const manyKeys = Array.from({ length: 512 }, (_, index) => `missing-${index}`);
    assert.equal((await unpack(await (await send('history/marker', { markerKeys: manyKeys, latest: true, embed: false })).blob())).value.groups.length, 512);
    assert.equal((await send('history/marker', { markerKeys: [...manyKeys, 'one-too-many'], latest: true, embed: false })).status, 400);
    assert.equal((await send('history/marker', { markerKeys: [markerKey, batchKey], latest: false })).status, 400);
    assert.equal((await send('history/marker', { markerKeys: [], latest: true })).status, 400);
    assert.equal((await send('history/marker', { markerKeys: [markerKey, markerKey], latest: true })).status, 400);
    assert.equal((await send('history/marker', { markerKeys: Array.from({ length: 65 }, () => markerKey + 'x'), latest: true })).status, 400);
    assert.equal(calls.length, 17);
    assert.ok(drawIntervals.every(ms => ms >= DRAW_INTERVAL_MS - 40), 'all image starts follow the cooldown');
    finishedDrawAt = undefined;

    settings.positive = 'global brushwork';
    settings.artists = [
      { id: 'ink', name: '水墨', positive: 'black ink wash', negative: '' },
      { id: 'oil', name: '油画', positive: 'thick oil paint', negative: '' },
    ];
    const styled = await send('config', config(revision));
    assert.equal(styled.status, 200);
    const stylesRevision = (await styled.json()).revision;
    const catalog = await (await send('admin/risu/artist-presets')).json();
    assert.deepEqual(catalog.novelai, [{ id: 'ink', name: '水墨' }, { id: 'oil', name: '油画' }]);
    assert.equal((await send('admin/risu/artist-presets', undefined, risu)).status, 403);

    const initial = await (await send('admin/risu')).json();
    const records = ['amber cloak', 'jade cloak'].map((appearance, index) => ({
      card: { chaId: `card-${index}`, name: '同名角色卡', desc: `Card context ${index}` },
      library: { people: [{ id: 'same-person', name: '角色', appearance }], backgrounds: [] },
    }));
    records[0].artistPresetIds = { novelai: 'ink' };
    assert.equal((await send('admin/risu/cards', { revision: initial.revision,
      cards: [{ ...records[0], artistPresetIds: { unknown: 'ink' } }] })).status, 400);
    const saved = await send('admin/risu/cards', { revision: initial.revision, cards: records });
    assert.equal(saved.status, 200);
    // A character's default may reference the shared outfit library; which outfit it names is checked when drawing, not on save.
    const referencing = { card: { chaId: 'card-2', name: '引用通用服装' }, library: { anchors: [{ id: 'sailor', name: '水手', aliases: [], appearance: '1girl', negative: '',
      outfits: [], selectedOutfitId: 'shared:uniform', portrait: null, updatedAt: 1 }], backgrounds: [] } };
    const stale = { revision: initial.revision, cards: [referencing] };
    assert.equal((await send('admin/risu/cards', stale)).status, 409, 'a shared reference passes validation and only fails the stale revision');
    referencing.library.anchors[0].selectedOutfitId = 'missing';
    assert.equal((await send('admin/risu/cards', stale)).status, 400, 'an owned id that does not exist is still rejected');
    const preferences = { ...initial.preferences, enabled: true, maxIllustrations: 1 };
    assert.equal((await send('admin/risu/preferences', { revision: (await saved.json()).revision, preferences })).status, 200);
    assert.equal((await send('admin/risu', undefined, risu)).status, 403);
    assert.deepEqual(await (await send('risu/preferences', undefined, risu)).json(), preferences);
    const request = cardId => ({ original, excludedTags: [], maxImages: 6, risu: { cardId, automatic: true },
      draw: { scope: `risu:${cardId}`, chatId: 'chat', historyId: 'scoped-floor', delay: 0 } });
    const capped = await send('plan', request('card-0'), risu);
    assert.equal(capped.status, 200);
    const cappedBatch = await unpack(await capped.blob());
    assert.equal(cappedBatch.value.added.length, 1, 'the service caps the requested image count without rejecting valid plans');
    assert.equal(cappedBatch.blobs.length, 1);
    plansTwo = false;
    for (const [index, record] of records.entries()) {
      const start = calls.length;
      const response = await send('plan', request(record.card.chaId), risu);
      assert.equal(response.status, 200);
      assert.equal((await unpack(await response.blob())).blobs.length, 1);
      const { appearance } = record.library.people[0];
      assert.equal(calls[start + 1].body.input,
        `${index === 0 ? 'black ink wash' : 'global brushwork'}, ${appearance}, moonlit courtyard`);
      const context = JSON.stringify(calls[start].body.tools);
      assert.ok(context.includes(record.library.people[0].appearance));
      assert.ok(context.includes(record.card.desc));
      assert.ok(!context.includes(records[1 - index].library.people[0].appearance));
      assert.ok(!context.includes('blue coat'));
      assert.match(context, /GLOBAL_COURTYARD_LIGHTING/);
      assert.doesNotMatch(context, /UNMATCHED_OCEAN_LIGHTING/);
      // The card's setting reads ahead of the reply, and a keyword-triggered entry sits beside the reply, after it.
      assert.ok(context.indexOf(record.card.desc) < context.indexOf('GLOBAL_COURTYARD_LIGHTING'));
      assert.ok(context.indexOf('GLOBAL_COURTYARD_LIGHTING') < context.indexOf(original.slice(0, 6)));
    }
    const mismatched = request('card-0');
    mismatched.draw.scope = 'risu:card-1';
    assert.equal((await send('plan', mismatched, risu)).status, 400);
    emptyPlan = true;
    const skipped = await send('plan', request('card-0'), risu);
    assert.equal(skipped.status, 200);
    assert.deepEqual((await unpack(await skipped.blob())).value.added, []);
    assert.match(JSON.stringify(calls.at(-1).body.tools), /可跳过配图/);
    const manual = request('card-0');
    manual.risu.automatic = false;
    const missing = await send('plan', manual, risu);
    assert.equal(missing.status, 422);
    assert.match((await missing.json()).error, /保留原有图片/);
    // A manual request keeps the preset's own count rule and only adds "at least one".
    assert.match(JSON.stringify(calls.at(-1).body.tools), /手动请求为本楼配图，有可画的人物事件时至少一张。本次最多 1 张，只是封顶不是目标：性爱场景按阶段各配至少一张，日常场景按上面的张数。/);
    assert.match(JSON.stringify(calls.at(-1).body.tools), /可跳过配图/);
    assert.doesNotMatch(JSON.stringify(calls.at(-1).body.tools), /1 至 1 个场景/);
    // A card's status blocks follow the story inside the last message, so the reused prefix is untouched.
    const story = '角色走进庭院';
    const escaped = value => JSON.stringify(value).slice(1, -1);
    const statusPlan = status => ({ original, excludedTags: [], risu: { cardId: 'card-0', automatic: true }, ...(status === undefined ? {} : { status }) });
    assert.equal((await send('plan', statusPlan(undefined), risu)).status, 200);
    const bare = JSON.stringify(calls.at(-1).body.tools);
    const replyStatus = '<statusData>c|varId:phoebe|equipment:婚纱、白头纱</statusData>';
    const earlierStatus = '<statusData>c|varId:phoebe|equipment:教士服</statusData>';
    assert.equal((await send('plan', statusPlan({ reply: replyStatus, before: earlierStatus }), risu)).status, 200);
    const withStatus = JSON.stringify(calls.at(-1).body.tools);
    assert.equal(withStatus.slice(0, withStatus.indexOf(story)), bare.slice(0, bare.indexOf(story)));
    assert.ok(withStatus.includes(escaped(`</角色站位协议>\n\n<状态栏原文>\n〔本楼结束时〕\n${replyStatus}\n〔上一楼结束时〕\n${earlierStatus}\n</状态栏原文>\n\n本次最多规划 1 张图`)));
    assert.equal((await send('plan', statusPlan({ before: earlierStatus }), risu)).status, 200);
    assert.ok(JSON.stringify(calls.at(-1).body.tools).includes(escaped(`\n\n<状态栏原文>\n〔上一楼结束时〕\n${earlierStatus}\n</状态栏原文>\n\n本次最多规划`)));
    const fullState={场景:{时间:'18:40',出场人物:['phoebe']},人物:{phoebe:{穿戴:'黑色外套'}},主角:{上限:90},物品:{大册:'存'.repeat(17000)},约定:{明早:'图书馆'}};
    assert.equal((await send('plan',{...statusPlan(undefined),mvu:{state:fullState,settled:true}},risu)).status,200);
    const fullPrompt=JSON.stringify(calls.at(-1).body.tools);
    const toolSpec=calls.at(-1).body.tools[0].function;
    const stateLeaf=toolSpec.description+Object.entries(toolSpec.parameters.properties).filter(([key])=>key.startsWith('context_vol_')).map(([,v])=>v.description.replace(/^\[Specification Segment Volume \d+\]\n/,'')).join('');
    const candidate=stateLeaf.split('本楼已结算〕').at(-1).trimStart().split('\n')[0];
    assert.deepEqual(JSON.parse(candidate),fullState,'complete state must reach model intact beyond old 16K limit');
    assert.ok(!fullPrompt.includes('<状态栏原文>'));
    const beforeMalformed = calls.length;
    for (const status of ['c|varId:phoebe', { reply: 7 }, { during: 'x' }, { reply: 'x'.repeat(16_385) }])
      assert.equal((await send('plan', statusPlan(status), risu)).status, 400);
    assert.equal(calls.length, beforeMalformed, 'a malformed status never reaches the model');
    emptyPlan = false;
    await stop();
    await start();
    assert.deepEqual(await (await send('risu/preferences', undefined, risu)).json(), preferences);
    const migratedRecord = { ...records[1], library: { backgrounds: [], anchors: risuLibrary(records[1]).anchors } };
    assert.deepEqual(await (await send('admin/risu/card', { id: 'card-1' })).json(), migratedRecord);
    const cardDraft = await (await send('admin/risu/card', { id: 'card-1', withRevision: true })).json();
    assert.deepEqual(cardDraft.entry, migratedRecord);
    assert.equal(cardDraft.revision, (await (await send('admin/risu')).json()).revision);
    const changedCard = { ...cardDraft.entry, card: { ...cardDraft.entry.card, scenario: 'Only this card changes.' },
      artistPresetIds: { novelai: 'oil' } };
    assert.equal((await send('admin/risu/cards', { revision: cardDraft.revision, cards: [changedCard] })).status, 200);
    assert.equal((await send('admin/risu/cards', { revision: cardDraft.revision, cards: [cardDraft.entry] })).status, 409);
    assert.deepEqual(await (await send('admin/risu/card', { id: 'card-1' })).json(), changedCard);
    assert.deepEqual(await (await send('admin/risu/card', { id: 'card-0' })).json(), {
      ...records[0], library: { backgrounds: [], anchors: risuLibrary(records[0]).anchors },
    });
    assert.deepEqual(await (await send('risu/preferences', undefined, risu)).json(), preferences);
    const drawCard = (id, drawId) => send('images', { input: { scene: 'moonlit courtyard' },
      history: { id: drawId, markerKey: JSON.stringify([`risu:${id}`, 'chat', drawId]), title: '庭院' } }, risu);
    const beforeOil = calls.length;
    const [oilDraw, sameOil] = await Promise.all([drawCard('card-1', 'oil-draw'), drawCard('card-1', 'oil-draw')]);
    assert.equal(sameOil.status, 200);
    assert.equal(calls.length, beforeOil + 1);
    assert.equal(oilDraw.status, 200);
    assert.equal((await unpack(await oilDraw.blob())).value.copyPrompt, 'moonlit courtyard');
    assert.equal(calls.at(-1).body.input, 'thick oil paint, moonlit courtyard');
    const timings = async id => {
      const trace = drawTrace(id);
      let entries;
      for (let attempt = 0; attempt < 40; attempt++) {
        entries = Array.from(serviceLog.matchAll(/^画匣生图耗时 (.*)\n/gm), match => JSON.parse(match[1]))
          .filter(item => item.trace === trace);
        if (entries.some(item => item.event === 'finished')) return entries;
        await wait(25);
      }
      return entries;
    };
    const oilTimings = await timings('oil-draw');
    assert.deepEqual(oilTimings.map(item => item.event), ['request', 'finished']);
    const oilTiming = oilTimings[1];
    assert.equal(oilTiming.outcome, 'done');
    assert.equal(oilTiming.httpStatus, 200);
    assert.equal(oilTiming.attempts, 1);
    for (const key of ['queueMs', 'prepareMs', 'providerPrepareMs', 'responseHeadersMs', 'downloadDecodeMs', 'historyMs', 'totalMs']) {
      assert.ok(Number.isInteger(oilTiming[key]) && oilTiming[key] >= 0, key);
    }
    assert.ok(oilTiming.responseHeadersMs >= 50, 'the fixture delays its response headers');
    assert.ok(!JSON.stringify(oilTimings).includes('moonlit courtyard'));


    settings.artists = [{ ...settings.artists[0], positive: 'updated ink wash' }];
    assert.equal((await send('config', config(stylesRevision))).status, 200);
    assert.equal((await drawCard('card-0', 'updated-ink-draw')).status, 200);
    assert.equal(calls.at(-1).body.input, 'updated ink wash, moonlit courtyard');
    assert.equal((await drawCard('card-1', 'deleted-oil-draw')).status, 200);
    assert.equal(calls.at(-1).body.input, 'global brushwork, moonlit courtyard');

    const positioned = await send('images', { input: { scene: '2girls, garden | @position(0.3,0.5) girl, silver hair ~ black hair | @position(0.7,0.5) girl, black hair' },
      history: { id: 'positioned', markerKey: JSON.stringify(['scope', 'positions', 'floor']), title: '双人站位' } });
    assert.equal(positioned.status, 200);
    const coordinates = [{ x: 0.3, y: 0.5 }, { x: 0.7, y: 0.5 }];
    assert.deepEqual((await unpack(await positioned.blob())).value.characters.map(character => character.center), coordinates);
    assert.equal(calls.at(-1).body.parameters.use_coords, true);
    assert.deepEqual(calls.at(-1).body.parameters.characterPrompts.map(character => character.center), coordinates);
    const beforeInvalid = calls.length;
    assert.equal((await send('images', { input: { prompt: { positive: '2girls', negative: '', characters: [
      { positive: 'silver hair', negative: '', center: { x: 2, y: 0.5 } },
    ] } } })).status, 400);
    assert.equal(calls.length, beforeInvalid, 'bad coordinates never reach the paid endpoint');
    await stop();
    await start();
    const savedPositions = await unpack(await (await send('history/image', { id: 'positioned' })).blob());
    assert.deepEqual(savedPositions.value.entries[0].characters.map(character => character.center), coordinates);
    // A page that reloads mid-draw asks again for the same history id and gets the stored picture.
    const drawn = calls.length;
    const repeated = await unpack(await (await send('images', { input: { scene: '2girls, garden | @position(0.3,0.5) girl, silver hair ~ black hair | @position(0.7,0.5) girl, black hair' },
      history: { id: 'positioned', markerKey: JSON.stringify(['scope', 'positions', 'floor']), title: '双人站位' } })).blob());
    assert.equal(repeated.value.history.id, 'positioned');
    assert.equal(repeated.blobs.length, 1);
    assert.equal(calls.length, drawn, 'a repeated history id never draws again');
    // A connection that drops after the request reached the provider says where it broke, and each failed picture leaves one log line.
    plansTwo = true;
    secondPrompt = 'dropped connection';
    const cut = await unpack(await (await send('plan', {
      original, excludedTags: [], draw: { scope: 'scope', chatId: 'chat', historyId: 'cut-floor', delay: 0 },
    })).blob());
    assert.equal(cut.blobs.length, 1);
    assert.match(cut.value.pictures[1].error, /^未能确认 NovelAI 是否接收了生图请求，服务未重复提交。请检查服务端网络或代理。〔等待响应时连接出错（[A-Z_]+），已等 \d+ 秒〕$/);
    const dropped = await send('images', { input: { scene: 'dropped connection' },
      history: { id: 'dropped-draw', markerKey: JSON.stringify(['scope', 'dropped', 'floor']), title: '断线' } });
    assert.equal(dropped.status, 502);
    assert.match((await dropped.json()).error, /〔等待响应时连接出错（[A-Z_]+），已等 \d+ 秒〕$/);
    const droppedTiming = (await timings('dropped-draw')).at(-1);
    assert.equal(droppedTiming.event, 'finished');
    assert.equal(droppedTiming.outcome, 'failed');
    assert.equal(droppedTiming.stage, 'responseHeaders');
    assert.equal(droppedTiming.attempts, 1);
    assert.equal(droppedTiming.downloadDecodeMs, undefined);
    let logged;
    for (let poll = 0; poll < 40 && !logged; poll++) {
      logged = serviceLog.split('\n').filter(line => line.includes('画匣配图失败 ['));
      if (logged.length < 4) await wait(50);
    }
    // The two "broken result" pictures above were refused with 429.
    assert.equal(logged.length, 4, serviceLog);
    for (const line of logged.slice(0, 2)) assert.match(line, /^画匣配图失败 \[[0-9a-f-]{36}\] 当前请求过多，请稍后手动重试。$/);
    assert.match(logged[2], /^画匣配图失败 \[[0-9a-f-]{36}\] 未能确认 NovelAI 是否接收了生图请求，服务未重复提交。请检查服务端网络或代理。〔等待响应时连接出错（[A-Z_]+），已等 \d+ 秒〕$/);
    assert.match(logged[3], /^画匣配图失败 \[dropped-draw\] 未能确认 NovelAI/);
  } finally {
    await stop();
    await new Promise(resolve => upstream.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});


test('DeepSeek thinking control is explicit and limited to the official service endpoint', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    requests.push(JSON.parse(body));
    return Response.json({ choices: [{ message: { tool_calls: [{ function: { name: 'emit_witch_paintbox_plan', arguments: '{"plan_json":"[]"}' } }] } }] });
  });
  const defaults = { ...defaultModelSettings(), mode: 'custom', url: 'https://api.deepseek.com', model: 'deepseek-flash', transport: 'nonstream' };
  const { thinkingMode: _absent, ...legacy } = defaults;
  assert.equal(validateAllModelSettings(legacy).api.thinkingMode, 'default');
  const signal = new AbortController().signal;
  const messages = [{ role: 'user', content: 'Return an empty JSON array.' }];
  for (const settings of [
    legacy, { ...defaults, thinkingMode: 'off' }, { ...defaults, thinkingMode: 'low' }, { ...defaults, thinkingMode: 'high' },
    { ...defaults, thinkingMode: 'off', url: 'https://api.deepseek.com.example.test' },
  ]) {
    assert.equal(await requestServiceModel(settings, messages, signal), '[]');
  }
  assert.ok(requests.every(request => request.stream === false));
  assert.deepEqual(requests.map(request => [request.thinking, request.reasoning_effort]), [
    [undefined, undefined], [{ type: 'disabled' }, undefined], [{ type: 'enabled' }, 'low'], [{ type: 'enabled' }, 'high'], [undefined, undefined],
  ]);
});

test('planning reports the cached share of the prompt, and a DeepSeek stream asks for it', async t => {
  const requests = [];
  const tool = { name: 'emit_witch_paintbox_plan', arguments: JSON.stringify({ plan_json: '[]' }) };
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body);
    requests.push(request);
    const usage = { prompt_tokens: 1000, completion_tokens: 40, prompt_cache_hit_tokens: 640, prompt_cache_miss_tokens: 360 };
    if (!request.stream) return Response.json({ choices: [{ message: { tool_calls: [{ function: tool }] } }], usage });
    const event = value => `data: ${JSON.stringify(value)}\n\n`;
    return new Response(event({ choices: [{ delta: { tool_calls: [{ index: 0, function: tool }] } }] })
      + event({ choices: [], usage }) + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const base = { ...defaultModelSettings(), mode: 'custom', url: 'https://api.deepseek.com', model: 'deepseek-flash' };
  const signal = new AbortController().signal;
  const messages = [{ role: 'user', content: 'Return an empty JSON array.' }];
  const usage = [];
  const onUsage = value => usage.push(value);
  await requestServiceModel({ ...base, transport: 'nonstream' }, messages, signal, fetch, { onUsage });
  assert.equal(requests[0].stream_options, undefined, 'a plain reply already carries the counts');
  await requestServiceModel({ ...base, transport: 'compatible' }, messages, signal, fetch, { onUsage });
  assert.deepEqual(requests[1].stream_options, { include_usage: true });
  assert.deepEqual(usage, [{ prompt: 1000, completion: 40, hit: 640 }, { prompt: 1000, completion: 40, hit: 640 }]);
  await requestServiceModel({ ...base, transport: 'compatible', url: 'https://compatible.example.test' }, messages, signal, fetch, { onUsage });
  assert.equal(requests[2].stream_options, undefined, 'other gateways are not asked');
});

test('Legacy JSON output settings use ToolCall and preserve insertion validation', async t => {
  const plan = createImageInsertionPlan('信使走上石桥。\n\n薄雾浮在河面。');
  const rows = [{ at: plan.points[0].id, summary: '石桥', prompt: 'a stone bridge in the fog' }];
  const wrapped = JSON.stringify({ images: rows });
  let request;
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    request = JSON.parse(body);
    return Response.json({ choices: [{ message: { tool_calls: [{ function: { name: 'emit_witch_paintbox_plan', arguments: JSON.stringify({ plan_json: wrapped }) } }] } }] });
  });
  const settings = { ...defaultModelSettings(), mode: 'custom', url: 'https://api.deepseek.com', model: 'deepseek-flash',
    transport: 'nonstream', jsonOutput: true };
  const signal = new AbortController().signal;
  const messages = [{ role: 'system', content: 'Return an array of illustrations.' }];
  const answer = await requestServiceModel(settings, messages, signal);
  assert.equal(request.response_format, undefined);
  assert.equal(request.tool_choice, 'required');
  assert.equal(request.stream, false);
  assert.match(JSON.stringify(request.tools), /Return an array of illustrations/);
  assert.equal(validateAllModelSettings(settings).api.jsonOutput, true);
  assert.deepEqual(applyImageInsertions(plan, answer), applyImageInsertions(plan, JSON.stringify(rows)));
  assert.deepEqual(applyImageInsertions(plan, JSON.stringify({ images: rows, text: '改写' })), applyImageInsertions(plan, JSON.stringify(rows)), 'extra model metadata cannot rewrite the original text');
  assert.throws(() => applyImageInsertions(plan, '{"images":{} }'), /images/);
  await requestServiceModel({ ...settings, url: 'https://compatible.example.test' }, messages, signal);
  assert.equal(request.response_format, undefined);
  assert.equal(request.tools[0].function.name, 'emit_witch_paintbox_plan');
  await requestServiceModel({ ...settings, transport: 'toolcall' }, messages, signal);
  assert.equal(request.response_format, undefined);
});

test('GLM thinking maps to reasoning_effort and legacy JSON settings use ToolCall', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    requests.push(JSON.parse(body));
    return Response.json({ choices: [{ message: { tool_calls: [{ function: { name: 'emit_witch_paintbox_plan', arguments: '{"plan_json":"[]"}' } }] } }] });
  });
  const base = { ...defaultModelSettings(), mode: 'custom', url: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.3-flash', transport: 'nonstream' };
  const signal = new AbortController().signal;
  const messages = [{ role: 'user', content: 'Return an empty images object.' }];
  for (const settings of [base, { ...base, thinkingMode: 'low' }, { ...base, thinkingMode: 'off' }, { ...base, thinkingMode: 'high' }]) {
    assert.equal(await requestServiceModel(settings, messages, signal), '[]');
  }
  // GLM-5.3-Flash always thinks and rejects { type: 'disabled' }, so "off" and "low" both use the lightest effort and "default" leaves it unset.
  assert.deepEqual(requests.map(request => [request.thinking, request.reasoning_effort]), [
    [undefined, undefined], [undefined, 'low'], [undefined, 'low'], [undefined, 'high'],
  ]);
  requests.length = 0;
  await requestServiceModel({ ...base, jsonOutput: true }, messages, signal);
  assert.equal(requests[0].response_format, undefined);
  assert.equal(requests[0].tool_choice, 'required');
  assert.match(JSON.stringify(requests[0].tools), /Return an empty images object/);
  await requestServiceModel({ ...base, jsonOutput: true, url: 'https://compatible.example.test' }, messages, signal);
  assert.equal(requests[1].response_format, undefined);
});

test('a plan cut off at an output limit keeps the rows written whole, and a cap of 0 is the endpoint\'s own most', async t => {
  const plan = createImageInsertionPlan('信使走上石桥。\n\n薄雾浮在河面。\n\n远处有人撑伞。');
  const rows = [
    { at: plan.points[0].id, summary: '石桥', prompt: 'a stone bridge in the fog' },
    { at: plan.points[1].id, summary: '薄雾', prompt: 'mist over the river' },
    { at: plan.points[2].id, summary: '撑伞人', prompt: 'a figure with an umbrella far away' },
  ];
  const whole = JSON.stringify(rows);
  const settings = { ...defaultModelSettings(), mode: 'custom', url: 'https://open.bigmodel.cn/api/coding/paas/v4', model: 'glm-5.3-flash',
    transport: 'nonstream', thinkingMode: 'high', maxTokens: 0 };
  assert.equal(validateAllModelSettings(settings).api.maxTokens, 0);
  assert.throws(() => validateAllModelSettings({ ...settings, maxTokens: -1 }));
  const requests = [];
  let answer = whole.slice(0, whole.length - 40);
  let finish = 'length';
  // Gemini names the limit on the candidate and answers in events; otherwise the limit is on the choice.
  let events = false;
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    requests.push(JSON.parse(body));
    const call = { name: 'emit_witch_paintbox_plan' };
    const plan = { plan_json: answer };
    if (!events) return Response.json({ choices: [{ finish_reason: finish, message: { tool_calls: [{ type: 'function',
      function: { ...call, arguments: JSON.stringify(plan) } }] } }] });
    const event = value => `data: ${JSON.stringify(value)}\n\n`;
    return new Response(event({ candidates: [{ content: { parts: [{ functionCall: { ...call, args: plan } }] }, finishReason: 'MAX_TOKENS' }] })
      + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const signal = new AbortController().signal;
  const messages = [{ role: 'user', content: 'Place illustrations.' }];
  const finishes = [];
  const kept = applyImageInsertions(plan, await requestServiceModel(settings, messages, signal, fetch, { onFinish: reason => finishes.push(reason) }));
  assert.deepEqual(finishes, ['length']);
  assert.equal(requests[0].max_tokens, 131072, 'a cap of 0 sends the most the endpoint takes, not one of our own');
  assert.deepEqual(kept.added.map(marker => marker.summary), ['石桥', '薄雾']);
  assert.match(kept.warnings[0], /^AI 的配图 JSON 没有写完（输出被截断），只用了写完整的前 2 项。$/);
  // The same cut inside an object wrapper.
  answer = `{"images":${whole.slice(0, whole.length - 1)}`;
  const wrapped = applyImageInsertions(plan, await requestServiceModel(settings, messages, signal, fetch, { onFinish: reason => finishes.push(reason) }));
  assert.deepEqual(wrapped.added.map(marker => marker.summary), ['石桥', '薄雾', '撑伞人']);
  answer = JSON.stringify(rows.slice(0, 1));
  events = true;
  await requestServiceModel({ ...settings, transport: 'compatible' }, messages, signal, undefined, { onFinish: reason => finishes.push(reason) });
  assert.deepEqual(finishes, ['length', 'length', 'length']);
  // An array that closes is not a cut: its fault is in what the model wrote, and the answer stays refused.
  for (const closed of [`${JSON.stringify([rows[0]]).slice(0, -2)},]`, '[{"at":"P00']) {
    assert.throws(() => applyImageInsertions(plan, closed), /未返回有效的配图 JSON/);
  }
  events = false;
  await requestServiceModel({ ...settings, maxTokens: 65536 }, messages, signal);
  assert.equal(requests.at(-1).max_tokens, 65536);
  await requestServiceModel({ ...settings, url: 'https://compatible.example.test' }, messages, signal);
  assert.equal(requests.at(-1).max_tokens, undefined, 'an endpoint that has not said its most keeps its own default');
});

test('the service names in one log line why a plan failed, and when it kept a cut plan', async t => {
  const model = validateAllModelSettings(defaultModelSettings());
  model.api = { ...model.api, mode: 'custom', url: 'https://open.bigmodel.cn/api/coding/paas/v4', model: 'glm-5.3-flash',
    key: 'fixture-model-key', transport: 'nonstream', maxTokens: 0 };
  const preset = defaultModelSettings('novelai');
  preset.head = [{ id: 'fixture', name: 'fixture', role: 'system', enabled: true, content: 'Choose a marked location.' }];
  preset.promptOrder = ['prompt:fixture', 'layer:worldbook', 'input', 'layer:anchors'];
  model.presets.novelai = modelPresetSettings(preset);
  const snapshot = { image: defaultAllImageSettings(), model, preferences: defaultSettings(), anchors: [], sharedOutfits: [], worldbooks: [] };
  let answer = '[{"at":"P001","summary":"庭院","prompt":"moonlit courtyard"},{"at":"P002","summary":"水面","prompt":"moonlit water"';
  let finish = 'length';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ finish_reason: finish, message: { tool_calls: [{ type: 'function',
    function: { name: 'emit_witch_paintbox_plan', arguments: JSON.stringify({ plan_json: answer }) } }] } }] }));
  const warned = t.mock.method(console, 'warn', () => {});
  const unregister = registerBuiltinLayers();
  try {
    const jobs = createImageJobs({ config: { snapshot: () => snapshot }, library: {}, defaultModel: { url: '', key: '', name: '' } });
    const original = '角色走进庭院。\n\n月光照在水面上。';
    const { value } = await unpack(await jobs.plan({ original, excludedTags: [] }, new AbortController().signal));
    assert.deepEqual(value.added.map(marker => marker.summary), ['庭院']);
    assert.deepEqual(warned.mock.calls.map(call => call.arguments[0]), ['画匣规划被截断 〔输出被截断〕 保留 1 张']);
    // Cut before any row is whole, and then an answer that is no plan at all: each is refused and named.
    for ([answer, finish] of [['[{"at":"P00', 'length'], ['not a plan', 'stop']]) {
      await assert.rejects(jobs.plan({ original, excludedTags: [] }, new AbortController().signal), /AI 未返回有效的配图 JSON/);
    }
    assert.deepEqual(warned.mock.calls.slice(1).map(call => call.arguments[0]), [
      '画匣规划失败 〔输出被截断〕 回答 11 字 AI 未返回有效的配图 JSON，原文未修改。',
      '画匣规划失败 〔stop〕 回答 10 字 AI 未返回有效的配图 JSON，原文未修改。',
    ]);
    // The model interface itself refusing (a cleared key answers 401) is named as well, instead of nothing.
    t.mock.method(globalThis, 'fetch', async () => new Response('{"error":"令牌已过期或验证不正确"}', { status: 401 }));
    await assert.rejects(jobs.plan({ original, excludedTags: [] }, new AbortController().signal), /模型接口请求失败（HTTP 401）/);
    assert.match(String(warned.mock.calls.at(-1).arguments[0]), /^画匣规划失败 〔模型接口〕 等了 \d+ 秒 模型接口请求失败（HTTP 401）。$/);
  } finally { unregister(); }
});

test('all transports prefer tool arguments, preserve text fallback and keep tools on gateway retry', async t => {
  const settings = { ...defaultModelSettings(), mode: 'custom', url: 'https://compatible.example.test', model: 'test-model', jsonOutput: true };
  const signal = new AbortController().signal;
  const messages = [{ role: 'user', content: 'Generate illustration plans.' }];
  let respond;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body);
    requests.push(request);
    assert.equal(request.tools[0].function.name, 'emit_witch_paintbox_plan');
    assert.equal(request.response_format, undefined);
    return respond(request);
  });
  const tool = { name: 'emit_witch_paintbox_plan', arguments: JSON.stringify({ plan_json: '[]' }) };
  for (const transport of ['nonstream', 'stream', 'compatible', 'toolcall']) {
    const response = payload => transport === 'stream'
      ? new Response(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
      : Response.json(payload);
    respond = () => response({ choices: [{ message: { content: 'ignore narration', tool_calls: [{ function: tool }] } }] });
    assert.equal(await requestServiceModel({ ...settings, transport }, messages, signal), '[]');
    respond = () => response({ choices: [{ message: { content: '[]' } }] });
    assert.equal(await requestServiceModel({ ...settings, transport }, messages, signal), '[]');
  }
  const args = JSON.stringify({ plan_json: '[{"summary":"桥上等候"}]' });
  const events = [
    { choices: [{ delta: { content: '先阅读正文' } }] },
    ...Array.from(args, fragment => ({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: fragment } }] } }] })),
    { choices: [{ delta: { content: '忽略工具之后的说明' } }] },
  ];
  respond = () => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n');
  assert.equal(await requestServiceModel({ ...settings, transport: 'stream' }, messages, signal), '[{"summary":"桥上等候"}]');
  requests.length = 0;
  respond = request => request.tool_choice === 'required' ? new Response('', { status: 400 })
    : Response.json({ choices: [{ message: { content: '[]' } }] });
  assert.equal(await requestServiceModel({ ...settings, transport: 'nonstream' }, messages, signal), '[]');
  assert.deepEqual(requests.map(request => request.tool_choice), ['required', 'auto']);
  assert.deepEqual(requests[0].tools, requests[1].tools);
});

test('NovelAI retries a failed TLS handshake with the same payload and never repeats an ambiguous reset', async t => {
  const times = [];
  const payload = '{"input":"scene"}';
  const preTls = new TypeError('fetch failed', {
    cause: Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' }),
  });
  const ambiguous = new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
  let failures = [preTls, preTls];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.body, payload);
    times.push(performance.now());
    if (failures.length) throw failures.shift();
    return new Response();
  });
  const options = { body: payload, signal: new AbortController().signal };
  assert.equal((await fetchNovelAI('https://image.example.invalid', options)).status, 200);
  assert.equal(times.length, 3);
  assert.ok(times.slice(1).every((time, index) => time - times[index] >= DRAW_INTERVAL_MS - 20));
  failures = [ambiguous];
  await assert.rejects(fetchNovelAI('https://image.example.invalid', options), error => error === ambiguous);
  assert.equal(times.length, 4);
  // A link that never connects gives up with the code of its last attempt.
  failures = [preTls, preTls, preTls];
  await assert.rejects(fetchNovelAI('https://image.example.invalid', options), {
    fault: 'network', message: '连接 NovelAI 失败，已重试两次。请检查服务端到 NovelAI 的网络或代理。〔ECONNRESET〕',
  });
});

test('A connection that fails after the request reached NovelAI says which step broke and how long it waited', async () => {
  const settings = defaultAllImageSettings().profiles.novelai;
  settings.connection.key = 'fixture-key';
  const prompt = { positive: 'moonlit courtyard', negative: '', characters: [] };
  const vibes = { state: { items: [], normalize: false } };
  const broke = (step, code) => error => error.fault === 'network' && new RegExp(
    `^未能确认 NovelAI 是否接收了生图请求，服务未重复提交。请检查服务端网络或代理。〔${step}连接出错（${code}），已等 \\d+ 秒〕$`).test(error.message);
  const reset = new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
  await assert.rejects(drawNovelAI(settings, prompt, new AbortController().signal, undefined, vibes, async () => { throw reset; }),
    broke('等待响应时', 'ECONNRESET'));
  const cut = new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
    controller.error(new TypeError('terminated'));
  } }), { headers: { 'Content-Type': 'application/zip' } });
  await assert.rejects(drawNovelAI(settings, prompt, new AbortController().signal, undefined, vibes, async () => cut),
    broke('读取图片数据时', 'TypeError'));
});
