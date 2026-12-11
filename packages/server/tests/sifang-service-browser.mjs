import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { unpack } from '@witch-paintbox/plugin-sifang/runtime/service-protocol.js';

const { chromium } = await import(process.env.WITCH_PLAYWRIGHT || 'playwright');
const photo = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#a68656' } }).jpeg().toBuffer();
const calls = [];
const draws = [];
let pausePlan;
let pauseDraw;
const upstream = createServer(async (req, res) => {
  const parts = [];
  for await (const part of req) parts.push(part);
  const body = JSON.parse(Buffer.concat(parts).toString());
  calls.push(req.url);
  let output;
  if (req.url.endsWith('/chat/completions')) {
    if (pausePlan) await pausePlan();
    const input = JSON.stringify(body.tools);
    const at = /【插入点 (P\d+)】/.exec(input)[1];
    output = { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'emit_witch_paintbox_plan', arguments: JSON.stringify({ plan_json: JSON.stringify([{ at, summary: '庭院', prompt: 'garden' }]) }) } }] } }] };
  } else {
    if (pauseDraw) await pauseDraw();
    draws.push(body);
    res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(photo);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(output));
});
const repoRoot = new URL('../../../', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('manifest.json', repoRoot), 'utf8'));
const web = createServer(async (req, res) => {
  if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><div id="extensions_settings"></div><script type="module" src="/${manifest.js}"></script>`);
  } else if (/^\/packages\/plugin-sifang\/(?:dist\/[\w/-]+\.js|style\.css)$/.test(req.url)) {
    res.writeHead(200, { 'Content-Type': req.url.endsWith('.css') ? 'text/css' : 'text/javascript' }).end(await readFile(new URL(req.url.slice(1), repoRoot)));
  } else res.writeHead(404).end();
});
await Promise.all([web, upstream].map(server => { server.listen(0, '127.0.0.1'); return once(server, 'listening'); }));
const origin = server => `http://127.0.0.1:${server.address().port}`;
const directory = await mkdtemp(join(tmpdir(), 'paintbox-sifang-browser-'));
const portraitArchive = join(directory, 'portrait-archive');
const token = randomBytes(32).toString('hex');
const child = spawn(process.execPath, [fileURLToPath(new URL('../index.mjs', import.meta.url))], { windowsHide: true, env: {
  ...process.env, PAINTBOX_HOST: '127.0.0.1', PAINTBOX_PORT: '0', PAINTBOX_DATA_DIR: directory,
  PAINTBOX_TOKEN: token, PAINTBOX_PORTRAIT_ARCHIVE: portraitArchive, PAINTBOX_ORIGINS: origin(web), PAINTBOX_MODEL_URL: origin(upstream) + '/v1', PAINTBOX_MODEL_NAME: 'fixture-model',
} });
let browser;
try {
  const service = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Service did not start')), 5000);
    child.stderr.on('data', part => console.error(part.toString()));
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Service exited ${code}`)); });
    child.stdout.on('data', line => {
      const match = /127\.0\.0\.1:(\d+)/.exec(line);
      if (match) { clearTimeout(timer); resolve('http://127.0.0.1:' + match[1]); }
    });
  });
  browser = await chromium.launch({ executablePath: process.env.WITCH_CHROMIUM });
  const adminContext = await browser.newContext({ reducedMotion: 'reduce' });
  const admin = await adminContext.newPage();
  await admin.goto(service);
  await admin.locator('#token').fill(token);
  await admin.getByRole('button', { name: '进入管理' }).click();
  const editor = admin.locator('#service-editor');
  const adminHeaders = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  // Settings are filed by who uses them: shared, 四方 only, Risu only, then records.
  assert.deepEqual(await admin.locator('.page-nav .page-nav-group').evaluateAll(groups => groups.map(group => [
    group.dataset.scope, [...group.querySelectorAll('[data-dashboard-page]')].map(link => link.dataset.dashboardPage)])), [
    ['global', ['image', 'artists', 'model', 'prompts', 'worldbooks', 'outfits', 'transfer']],
    ['sifang', ['anchors', 'sifang-workflow', 'sifang-appearance']],
    ['risu', ['risu-workflow', 'cards']],
    ['records', ['history']],
  ]);
  assert.deepEqual(await admin.locator('#page-picker optgroup').evaluateAll(groups => groups.map(group => [
    group.label, [...group.querySelectorAll('option')].map(option => option.value)])), [
    ['全局', ['image', 'artists', 'model', 'prompts', 'worldbooks', 'outfits', 'transfer']],
    ['四方世界', ['anchors', 'sifang-workflow', 'sifang-appearance']], ['Risu', ['risu-workflow', 'cards']], ['记录', ['history']],
  ]);
  const seedCard = await fetch(service + '/v1/admin/risu/cards', { method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ revision: null, cards: [{ card: { chaId: 'fixture-card', name: '测试卡' },
      library: { people: [], backgrounds: [] } }] }) });
  assert.ok(seedCard.ok);
  const navigate = async name => {
    await admin.locator(`[data-dashboard-page="${name}"]`).click();
    await admin.locator(`[data-dashboard-page="${name}"][aria-current="page"]`).waitFor();
  };
  await admin.locator('#overview').waitFor();
  // The card arrived after the page loaded; 刷新状态 picks it up.
  await admin.locator('#refresh').click();
  await admin.locator('#scopes [data-scope="risu"]').getByText(/测试卡（0 人 · 0 处场景）/).waitFor();
  assert.equal(await admin.locator('#scopes [data-scope="sifang"] a').count(), 3);
  await navigate('image');
  await editor.locator('[data-image-settings] [data-connection="key"]').waitFor();
  assert.equal(await editor.locator('[data-action="switch-provider"]').count(), 0);
  assert.equal((await (await fetch(service + '/v1/health', { headers: { Authorization: 'Bearer ' + token } })).json()).revision, null);
  await admin.evaluate(async upstream => {
    const images = await import('/dist/image-settings.js');
    const image = images.defaultImageSettings('novelai');
    image.connection = { channel: 'custom', url: upstream + '/v1', key: 'fixture-image-key', appendSuffix: true };
    image.artists = [{ id: 'ink', name: '水墨', positive: 'ink wash', negative: '' }];
    await images.saveImageSettings(image);
    const model = await import('/dist/model-settings.js');
    const settings = model.defaultModelSettings('novelai');
    Object.assign(settings, { mode: 'tavern', transport: 'nonstream', enabledLayers: [],
      head: [{ id: 'test', name: 'test', role: 'system', enabled: true, content: 'Choose one marked position.' }],
      promptOrder: ['prompt:test', 'input'] });
    await model.saveModelSettings(settings);
  }, origin(upstream));

  await admin.locator('[data-editor-status]').filter({ hasText: '已保存到服务' }).waitFor();
  await admin.reload();
  await admin.locator('#dashboard').waitFor();
  await admin.locator('#auth').waitFor({ state: 'hidden' });
  await admin.locator('#live-connection').getByText('在线 · 接收请求').waitFor();
  // A single failed heartbeat is a delayed update, not proof of a lost connection.
  let statusFailures = 0;
  const statusRoute = '**/v1/admin/status';
  await admin.route(statusRoute, route => {
    statusFailures++;
    return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'fixture unavailable' }) });
  });
  await admin.locator('#live-connection').getByText('状态更新延迟 · 正在重试').waitFor();
  assert.ok(statusFailures < 3);
  await admin.locator('#live-connection').getByText('连接中断 · 正在重连').waitFor();
  assert.ok(statusFailures >= 3);
  assert.match(await admin.locator('#live-check').textContent(), /fixture unavailable/);
  await admin.unroute(statusRoute);
  await admin.locator('#live-connection').getByText('在线 · 接收请求').waitFor();
  // Recovery resets the failure streak.
  await admin.route(statusRoute, route => route.fulfill({ status: 503, contentType: 'application/json', body: '{}' }));
  await admin.locator('#live-connection').getByText('状态更新延迟 · 正在重试').waitFor();
  await admin.unroute(statusRoute);
  await admin.locator('#live-connection').getByText('在线 · 接收请求').waitFor();
  assert.equal(new URL(admin.url()).hash, '#image');
  await navigate('model');
  const modelFields = editor.locator('[aria-labelledby="model-connection-heading"]');
  await modelFields.locator('[data-model-field="mode"]').selectOption('custom');
  const thinkingMode = modelFields.locator('[data-model-field="thinkingMode"]');
  await modelFields.locator('[data-model-field="url"]').fill('https://api.deepseek.com');
  await thinkingMode.selectOption('off');
  const jsonOutput = modelFields.locator('[data-model-field="jsonOutput"]');
  assert.equal(await jsonOutput.count(), 0);
  const savedThinking = admin.waitForResponse(response => response.url() === service + '/v1/config' && response.request().method() === 'POST');
  await modelFields.locator('[data-model-action="save-model"]').click();
  assert.ok((await savedThinking).ok());
  await modelFields.locator('[data-model-status]').filter({ hasText: /^已保存。$/ }).waitFor();
  await admin.reload();
  await thinkingMode.waitFor();
  assert.equal(await thinkingMode.inputValue(), 'off');
  assert.equal(await jsonOutput.count(), 0);
  await modelFields.locator('[data-model-field="url"]').fill(origin(upstream) + '/v1');
  assert.ok(await thinkingMode.isHidden());
  assert.equal(await jsonOutput.count(), 0);
  await modelFields.locator('[data-model-field="model"]').fill('fixture-local-model');
  await modelFields.locator('[data-model-action="save-model"]').click();
  await modelFields.locator('[data-model-status]').filter({ hasText: /^已保存。$/ }).waitFor();
  await admin.locator('#scopes').getByText('fixture-local-model').waitFor({ state: 'attached' });

  // Risu and 四方 automation used to share one page; each now has its own.
  await navigate('risu-workflow');
  await admin.locator('#risu-workflow').waitFor();
  assert.ok(await editor.locator('[name="autoProcessReplies"]').isHidden());
  assert.equal(await admin.title(), 'Risu · 自动配图 · 魔女画匣');
  await navigate('sifang-workflow');
  assert.ok(await admin.locator('#risu-workflow').isHidden());
  assert.ok(await editor.locator('[data-worldbook-file]').isHidden());
  await editor.locator('[name="autoProcessReplies"]').waitFor();
  assert.ok(await editor.locator('[name="imageRetentionDays"]').isHidden());
  await admin.locator('[name="autoProcessReplies"]').check();
  await admin.locator('[name="autoGenerateImages"]').check();
  await admin.locator('[name="autoImageDelay"]').fill('0');
  await admin.locator('[name="autoImageDelay"]').blur();
  await admin.locator('[data-editor-status]').filter({ hasText: '已保存到服务' }).waitFor({ timeout: 5000 }).catch(async error => {
    throw new Error(await admin.locator('[data-editor-status]').textContent(), { cause: error });
  });
  const prefs = await (await fetch(service + '/v1/client/preferences', { headers: { Authorization: 'Bearer ' + token } })).json();
  assert.equal(prefs.preferences.autoGenerateImages, true);
  assert.equal(prefs.preferences.autoProcessReplies, true);
  assert.equal(prefs.preferences.autoImageDelay, 0);
  assert.equal(await admin.evaluate(() => localStorage.length), 0);
  assert.equal(await editor.locator('dialog').count(), 0);
  for (const [name, control] of [
    ['anchors', '[data-anchor-action="new"]'], ['outfits', '[data-anchor-action="new-shared"]'],
    ['worldbooks', '[data-worldbook-file]'], ['artists', '[data-field="positive"]'], ['transfer', '[data-transfer-file]'],
    ['sifang-appearance', '[name="petScale"]'],
  ]) {
    await navigate(name);
    await editor.locator(control).waitFor();
    assert.ok(await editor.locator('[data-image-settings] [data-connection="key"]').isHidden());
  }
  await navigate('transfer');
  assert.ok(await editor.locator('[name="petScale"]').isHidden());
  // A long character list gets a search box; shorter ones are scanned by eye.
  await admin.evaluate(async () => {
    const { saveAnchor } = await import('/dist/anchor-store.js');
    for (const name of ['艾丽', '贝拉', '赛拉', '黛拉', '艾芙', '格蕾丝', '海伦', '伊莎']) {
      await saveAnchor({ id: 'search-' + name, name, aliases: [], appearance: '1girl', negative: '',
        outfits: [{ id: 'uniform', name: '校服', tags: 'school uniform' }], selectedOutfitId: '', portrait: null, updatedAt: Date.now() });
    }
  });
  await navigate('anchors');
  const anchorSearch = editor.locator('[data-anchor-search]');
  await anchorSearch.waitFor();
  assert.equal(await editor.locator('.anchor-record').count(), 8);
  await anchorSearch.fill('海');
  assert.equal(await editor.locator('.anchor-record').count(), 1);
  assert.equal(await editor.locator('.anchor-record strong').textContent(), '海伦');
  await anchorSearch.fill('校服');
  assert.equal(await editor.locator('.anchor-record').count(), 8);
  await anchorSearch.fill('不存在');
  await editor.getByText('没有名称、别名或服装含「不存在」的角色。').waitFor();
  assert.equal(await editor.locator('.anchor-record').count(), 0);
  await anchorSearch.fill('伊');
  await editor.locator('.anchor-record').getByText('伊莎', { exact: true }).click();
  await editor.locator('[data-anchor-field="name"]').waitFor();
  await editor.getByRole('button', { name: '返回列表' }).click();
  // Coming back from the editor keeps the filter that found the character.
  assert.equal(await anchorSearch.inputValue(), '伊');
  assert.equal(await editor.locator('.anchor-record').count(), 1);
  // Addresses from before the split open the page that took the settings over.
  for (const [old, current] of [['workflow', 'risu-workflow'], ['preferences', 'transfer'], ['global', 'image']]) {
    await admin.evaluate(hash => { location.hash = hash; }, old);
    await admin.locator(`[data-dashboard-page="${current}"][aria-current="page"]`).waitFor();
    assert.equal(new URL(admin.url()).hash, '#' + current);
  }
  await navigate('prompts');
  assert.ok(await modelFields.isHidden());
  assert.ok(await editor.locator('[data-worldbook-file]').isHidden());
  await editor.locator('.preset-select').getByText('test', { exact: true }).click();
  const prompt = editor.locator('[data-prompt-field="content"]');
  assert.equal(await prompt.inputValue(), 'Choose one marked position.');
  await prompt.fill('Unsaved prompt draft');
  await navigate('cards');
  await admin.locator('#cards').waitFor();
  assert.ok(await editor.isHidden());
  await admin.locator('#risu-card').selectOption('fixture-card');
  const artist = admin.getByLabel('NAI 画师预设');
  await artist.selectOption('ink');
  const saveCard = () => admin.getByRole('button', { name: '保存卡片资料' }).click();
  const cardSaved = () => admin.locator('#card-status').getByText('已保存本卡资料。').waitFor();
  await saveCard();
  await cardSaved();
  const reloadCard = () => admin.getByRole('button', { name: '重新读取本卡' }).click();
  await reloadCard();
  await artist.waitFor();
  assert.equal(await artist.inputValue(), 'ink');
  await artist.selectOption('');
  await saveCard();
  await cardSaved();
  await reloadCard();
  await artist.waitFor();
  assert.equal(await artist.inputValue(), '');
  // A card is three panels; scenes are rows that can be added and removed without the JSON view.
  assert.equal(await admin.locator('#card-form [data-card-panel]').count(), 3);
  const scenes = admin.locator('#card-scenes');
  const sceneStatus = admin.locator('[data-card-panel="scenes"] .panel-status');
  const saveScenes = () => admin.getByRole('button', { name: '保存场景 Prompt' }).click();
  await admin.getByRole('button', { name: '＋ 新增场景' }).click();
  await saveScenes();
  await sceneStatus.getByText('第 1 个场景还没有名称，请填写后再保存。').waitFor();
  await scenes.getByLabel('场景名称').fill('庭院');
  await scenes.getByLabel('场景描述').fill('moonlit garden');
  await saveScenes();
  await sceneStatus.getByText('已保存本卡资料。').waitFor();
  await reloadCard();
  assert.equal(await scenes.getByLabel('场景名称').inputValue(), '庭院');
  assert.equal(await scenes.getByLabel('场景描述').inputValue(), 'moonlit garden');
  assert.equal(await admin.locator('#card-scene-count').textContent(), '1 项');
  await scenes.getByRole('button', { name: '删除场景 1' }).click();
  await scenes.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await scenes.locator('.scene-row').count(), 1);
  await scenes.getByRole('button', { name: '删除场景 1' }).click();
  await scenes.getByRole('button', { name: '确认删除' }).click();
  assert.equal(await scenes.locator('.scene-row').count(), 0);
  await saveScenes();
  await sceneStatus.getByText('已保存本卡资料。').waitFor();
  await reloadCard();
  assert.equal(await scenes.locator('.scene-row').count(), 0);
  await admin.goBack();
  await prompt.waitFor();
  assert.equal(await prompt.inputValue(), 'Unsaved prompt draft');
  await prompt.fill('Choose one marked position.');
  const cardPage = await admin.context().newPage();
  await cardPage.goto(service + '/#cards');
  await cardPage.locator('#token').fill(token);
  await cardPage.getByRole('button', { name: '进入管理' }).click();
  await cardPage.locator('#card-form').waitFor();
  await cardPage.reload();
  await cardPage.locator('#card-form').waitFor().catch(async error => {
    throw new Error(JSON.stringify(await cardPage.evaluate(() => ({
      selected: document.getElementById('risu-card').value,
      remembered: localStorage.getItem('witch-paintbox.admin-card'),
      status: document.getElementById('card-status').textContent,
    }))), { cause: error });
  });
  assert.equal(await cardPage.locator('#risu-card').inputValue(), 'fixture-card');
  assert.equal(await cardPage.locator('[name="cardName"]').inputValue(), '测试卡');
  await cardPage.evaluate(async base64 => {
    const { mountRisuCardAnchors } = await import('/dist/risu-card-editor.js');
    const root = document.createElement('div');
    root.id = 'portrait-fixture';
    document.body.append(root);
    const anchors = [{ id: 'portrait-anchor', name: '预览角色', aliases: [], appearance: 'portrait', negative: '',
      outfits: [], selectedOutfitId: '', portrait: 'data:image/jpeg;base64,' + base64, updatedAt: Date.now() }];
    window.removePortraitFixture = mountRisuCardAnchors(root, () => anchors, async () => {});
  }, photo.toString('base64'));
  const portraitFixture = cardPage.locator('#portrait-fixture');
  await portraitFixture.getByRole('button', { name: '展开人设图' }).click();
  const portraitDialog = cardPage.getByRole('dialog', { name: '人设图预览' });
  await portraitDialog.waitFor();
  assert.ok(await portraitDialog.locator('img').evaluate(async image => { await image.decode(); return image.naturalWidth > 0; }));
  assert.equal(await portraitFixture.locator('[data-anchor-field="name"]').count(), 0);
  await cardPage.keyboard.press('Escape');
  await portraitDialog.waitFor({ state: 'detached' });
  await portraitFixture.locator('[data-anchor-id="portrait-anchor"]').first().click();
  await portraitFixture.getByRole('button', { name: '展开人设图' }).click();
  await portraitDialog.waitFor();
  await portraitDialog.getByRole('button', { name: '关闭人设图预览' }).click();
  await portraitDialog.waitFor({ state: 'detached' });
  assert.equal(await portraitFixture.locator('[data-anchor-field="name"]').inputValue(), '预览角色');
  await cardPage.evaluate(() => { window.removePortraitFixture(); document.getElementById('portrait-fixture').remove(); });
  await cardPage.locator('#risu-card').selectOption('');
  await cardPage.reload();
  await cardPage.locator('#risu-card option[value="fixture-card"]').waitFor({ state: 'attached' });
  assert.equal(await cardPage.locator('#risu-card').inputValue(), '');
  assert.ok(await cardPage.locator('#card-form').isHidden());
  await cardPage.evaluate(() => localStorage.setItem('witch-paintbox.admin-card', 'removed-card'));
  await cardPage.reload();
  await cardPage.locator('#risu-card option[value="fixture-card"]').waitFor({ state: 'attached' });
  assert.equal(await cardPage.locator('#risu-card').inputValue(), '');
  assert.equal(await cardPage.evaluate(() => localStorage.getItem('witch-paintbox.admin-card')), null);
  await cardPage.close();
  await admin.setViewportSize({ width: 390, height: 800 });
  await admin.locator('#page-picker').selectOption('image');
  await editor.locator('[data-connection="key"]').waitFor();
  assert.ok(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await admin.locator('#page-picker').selectOption('sifang-workflow');
  const processPreference = admin.locator('[name="autoProcessReplies"]');
  const saveWorkflow = () => admin.waitForResponse(response => response.url() === service + '/v1/config' && response.request().method() === 'POST');
  const disabledProcess = saveWorkflow();
  await processPreference.uncheck();
  assert.ok((await disabledProcess).ok());
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  page.setDefaultTimeout(10_000);
  const errors = [];
  const requests = [];
  const historyReads = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().startsWith(service)) {
      const path = new URL(request.url()).pathname;
      if (path === '/v1/history/marker') historyReads.push(request.postDataJSON().latest === true);
      else requests.push(path);
    }
    if (request.url().startsWith(origin(upstream))) errors.push('Browser called the upstream directly');
  });
  await page.addInitScript(() => {
    const listeners = new Map();
    const context = { extensionSettings: {}, characterId: 0, characters: [{ name: '测试', avatar: 'fixture.png' }] };
    const raw = '她走进庭院。\n\n月光照在水面。';
    const floor = { saveId: 'fixture-save', volume: null, floor: 1999, node: 'fixture-node', role: 'assistant', name: '测试',
      raw, text: raw, paras: [], status: 'ready', busy: false, version: 1, count: 1 };
    const history = Array.from({ length: floor.floor }, (_, index) => ({
      ...floor, floor: index, node: `history-${index}`, role: index % 2 ? 'assistant' : 'user',
      raw: `历史楼层 ${index}`, text: `历史楼层 ${index}`,
    }));
    const line = [...history, floor].map(({ floor, node, role }) => ({ floor, node, role }));
    window.fixture = { floor, history, line, context, writes: 0, indexReads: 0, viewCalls: [], floorReads: [], floorReadsAfterWrite: [], markers: [], markerCalls: [], view: null, views: {}, notices: [],
      emit(name, value) { for (const callback of listeners.get(name) ?? []) callback(value); } };
    window.Sifang = {
      apiVersion: 1, capabilities: ['native-game', 'native-events', 'native-text-write', 'native-image-markers'],
      game: {
        async floor(index = floor.floor) {
          fixture.floorReads.push(index);
          if (fixture.writes) fixture.floorReadsAfterWrite.push(index);
          return { ...(index === floor.floor ? floor : history[index]) };
        },
        async floors() { fixture.indexReads++; return line; },
        async save() { return { id: floor.saveId, name: 'Fixture', volume: null }; },
        async replaceText({ saveId, node, volume, expectedRaw, raw }) {
          const target = node === floor.node ? floor : history.find(item => item.node === node);
          if (!target || target.saveId !== saveId || target.volume !== volume || expectedRaw !== target.raw) throw new Error('stale floor');
          fixture.writes++;
          target.raw = target.text = raw;
          fixture.emit('edit', { saveId, volume, node, floor: target.floor });
          return { ...target };
        },
      },
      ui: {
        async toast(text) { fixture.notices.push(text); },
        async imageMarkers({ node, markers }) {
          fixture.markerCalls.push(node); fixture.markers = markers;
          if (!markers.length) delete fixture.views[node];
        },
        async imageMarker(view) {
          fixture.viewCalls.push(view.node);
          fixture.view = fixture.views[view.node] = { ...fixture.views[view.node], ...view };
        },
      },
      on(name, callback) {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(callback);
        return () => listeners.get(name).delete(callback);
      },
    };
    window.SillyTavern = { getContext: () => context };
    window.$ = ready => ready();
    window.createImageBitmap = undefined;
  });
  await page.goto(origin(web));
  await page.getByRole('button', { name: '打开魔女画匣', exact: true }).click();
  await page.locator('.sidebar [data-page="preferences"]').click();
  assert.equal(await page.locator('.launcher, .launcher-menu, .witch-pet').count(), 0);
  assert.equal(await page.getByLabel('正文内显示图片').isChecked(), false);
  const loaded = await page.evaluate(() => performance.getEntriesByType('resource').map(item => item.name));
  assert.equal(loaded.some(url => /\/(pet\/|launcher|image-config|model-config|anchor-config|image-review|illustration-picker)/.test(new URL(url).pathname)), false);
  // Explicit opt-in retains the old inline-picture behavior for the workflow assertions below.
  await page.getByLabel('正文内显示图片').check();

  await page.getByLabel('服务地址').fill(service);
  await page.getByLabel('访问令牌').fill(token);
  await page.getByRole('button', { name: '测试并保存' }).click();
  await page.locator('[data-service-status]').filter({ hasText: '独立服务已连接' }).waitFor();
  assert.deepEqual(await page.evaluate(() => [...new Set(fixture.floorReads)].sort()), [1997, 1998, 1999]);
  assert.equal(await page.getByRole('button', { name: '接口配置' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '插件功能' }).count(), 0);
  assert.equal(await page.getByRole('link', { name: '打开服务配置页' }).getAttribute('href'), service + '/');
  const autoProcess = page.getByRole('combobox', { name: '回复后自动写 Tag' });
  assert.equal(await autoProcess.inputValue(), 'service');
  await page.getByText('跟随服务 · 当前关闭', { exact: true }).waitFor();
  await autoProcess.selectOption('enabled');
  await page.evaluate(() => fixture.emit('floor', { floor: fixture.floor.floor, node: fixture.floor.node }));

  try {
    await page.waitForFunction(() => fixture.view?.blob instanceof Blob);
  } catch (error) {
    console.error('Sifang fixture:', await page.evaluate(() => ({
      writes: fixture.writes, markers: fixture.markers, notices: fixture.notices, view: fixture.view?.status,
      messages: document.querySelector('#tavern-image-plugin')?.shadowRoot.querySelector('#witch-launcher-menu')?.textContent,
    })), requests, calls, errors);
    throw error;
  }
  assert.equal(await page.evaluate(() => fixture.writes), 1);
  assert.deepEqual(await page.evaluate(() => [...new Set(fixture.floorReadsAfterWrite)]), [1999]);
  assert.equal(await page.evaluate(() => fixture.markers.length), 1);
  assert.match(await page.evaluate(() => fixture.view.status), /已保存图片/);
  assert.deepEqual(calls, ['/v1/chat/completions', '/v1/ai/generate-image']);
  assert.deepEqual(requests, ['/v1/plan']);
  assert.deepEqual(historyReads, [true]);
  assert.equal(await page.locator('.wp-gallery').count(), 0);

  await page.getByRole('button', { name: '关闭魔女画匣', exact: true }).click();
  await page.locator('#image-plugin-panel').waitFor({ state: 'detached' });
  await page.evaluate(() => {
    const { floor, markers } = fixture;
    fixture.emit('image-marker', { action: 'open', saveId: floor.saveId, node: floor.node, marker: markers[0], raw: floor.raw });
  });
  const viewer = page.getByRole('dialog', { name: '庭院 · 图片查看器' });
  await viewer.waitFor({ state: 'visible' });
  await viewer.locator('.wp-gallery-image').evaluate(image => image.decode());
  assert.equal(await viewer.locator('.wp-gallery-image').evaluate(image => image.naturalWidth), 64);
  await viewer.getByRole('button', { name: '关闭图片查看器' }).click();
  await viewer.waitFor({ state: 'hidden' });
  assert.deepEqual(historyReads, [true, false]);
  await viewer.waitFor({ state: 'detached' });

  const drawStarted = Promise.withResolvers();
  const drawResume = Promise.withResolvers();
  pauseDraw = () => { drawStarted.resolve(); return drawResume.promise; };
  await page.evaluate(async () => {
    const { onPetEvent } = await import('/packages/plugin-sifang/dist/pet-events.js');
    fixture.imageEffects = [];
    fixture.rectReads = 0;
    window.Sifang.ui.imageMarkerRect = async () => { fixture.rectReads++; return null; };
    fixture.stopTrackingEffects = onPetEvent(event => {
      if (event.type === 'image' || (event.type === 'end' && event.task === 'image')) fixture.imageEffects.push(event.type);
    });
    const { floor, markers } = fixture;
    fixture.emit('image-marker', { action: 'generate', saveId: floor.saveId, node: floor.node, marker: markers[0], raw: floor.raw });
  });
  try {
    await drawStarted.promise;
    await page.waitForFunction(() => fixture.view?.state === 'generating');
    await admin.locator('#live-draw').getByText('执行中 1 · 等待 0').waitFor();
  } finally { drawResume.resolve(); pauseDraw = undefined; }
  await page.waitForFunction(() => fixture.view?.state === 'idle' && fixture.view?.status.includes('已保存图片'));
  assert.deepEqual(await page.evaluate(() => {
    fixture.stopTrackingEffects();
    return { effects: fixture.imageEffects, reads: fixture.rectReads, veiled: fixture.view.veiled };
  }), { effects: [], reads: 0, veiled: false });
  await admin.locator('#live-draw').getByText('执行中 0 · 等待 0').waitFor();
  assert.deepEqual(requests, ['/v1/plan', '/v1/images']);
  assert.deepEqual(calls, ['/v1/chat/completions', '/v1/ai/generate-image', '/v1/ai/generate-image']);
  assert.deepEqual(errors, []);
  await admin.locator('#page-picker').selectOption('history');
  const preview = admin.locator('.history-item img').first();
  await preview.waitFor();
  assert.equal(await preview.evaluate(async image => { await image.decode(); return image.naturalWidth; }), 64);
  // How long pictures are kept belongs with the pictures, not with 四方 automation.
  const retained = saveWorkflow();
  await editor.locator('[name="imageRetentionDays"]').selectOption('7');
  assert.ok((await retained).ok());
  assert.equal((await (await fetch(service + '/v1/admin/summary', { headers: adminHeaders })).json()).preferences.imageRetentionDays, 7);
  // The setting follows the gallery instead of pushing it down.
  assert.ok(await admin.evaluate(() => document.getElementById('service-editor').shadowRoot.getElementById('service-retention')
    .getBoundingClientRect().top > document.getElementById('history').getBoundingClientRect().top));
  await admin.locator('.history-details summary').first().click();
  await admin.locator('.history-details[open] pre').first().waitFor();
  assert.equal(await admin.locator('.history-item').first().getByRole('button', { name: '复制 Prompt', exact: true }).getAttribute('type'), 'button');
  await admin.locator('#history-scope').selectOption({ label: '测试' });
  await admin.locator('.history-item img').first().waitFor();

  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  pausePlan = () => { started.resolve(); return resume.promise; };
  const stale = page.evaluate(async () => {
    const { ChatProcessor } = await import('/packages/plugin-sifang/dist/chat-processor.js');
    return new ChatProcessor(text => { fixture.status = text; }).process();
  });
  try {
    await Promise.race([started.promise, stale.then(() => { throw new Error('Stale-floor test did not reach the provider'); })]);
    const abort = new AbortController();
    const queued = fetch(service + '/v1/plan', {
      method: 'POST', signal: abort.signal,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ original: '她走进庭院。\n\n月光照在水面。', excludedTags: [] }),
    }).catch(error => error);
    try {
      // Planning has no queue: the request reaches the model at once, alongside the one already running.
      await admin.locator('#live-prompt').getByText('进行中 2').waitFor();
      await page.evaluate(() => { fixture.floor.version++; });
    } finally { abort.abort(); }
    assert.equal((await queued).name, 'AbortError');
    await admin.locator('#live-prompt').getByText('进行中 1').waitFor();
  } finally { resume.resolve(); }
  assert.equal(await stale, false);
  assert.equal(await page.evaluate(() => fixture.writes), 1);
  assert.match(await page.evaluate(() => fixture.status), /已发生变化/);

  await admin.locator('#page-picker').selectOption('sifang-workflow');
  const disabledDrawing = saveWorkflow();
  await admin.locator('[name="autoGenerateImages"]').uncheck();
  assert.ok((await disabledDrawing).ok());
  // The plugin restores saved pictures through one batched history read right after the page mounts.
  const latestHistory = page.waitForResponse(response => response.url() === service + '/v1/history/marker'
    && response.request().method() === 'POST' && response.request().postDataJSON().latest === true);
  await page.reload();
  await page.getByRole('button', { name: '打开魔女画匣', exact: true }).click();
  assert.equal(await autoProcess.inputValue(), 'enabled');
  const callsBeforePrompt = calls.length;
  await page.evaluate(() => fixture.emit('floor', { floor: fixture.floor.floor, node: fixture.floor.node }));
  await page.waitForFunction(() => fixture.writes === 1 && fixture.markers.length === 1);
  await page.waitForFunction(() => fixture.view?.blob instanceof Blob);
  const latestResponse = await latestHistory;
  assert.ok(latestResponse.ok());
  const packetResponse = await fetch(latestResponse.url(), { method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: latestResponse.request().postData(),
  });
  assert.ok(packetResponse.ok);
  const latest = await unpack(await packetResponse.blob());
  assert.equal(latest.value.groups.length, 1);
  assert.equal(latest.value.groups[0].entries.length, 1);
  assert.equal(latest.blobs.length, 1);
  assert.deepEqual(calls.slice(callsBeforePrompt), ['/v1/chat/completions']);
  assert.deepEqual(historyReads, [true, false, true]);
  const stores = await page.evaluate(async () => (await indexedDB.databases()).map(database => database.name));
  assert.deepEqual(stores, []);

  await page.getByRole('button', { name: '关闭魔女画匣', exact: true }).click();
  await page.getByRole('button', { name: '打开魔女画匣', exact: true }).click();
  await page.locator('[data-select]').click();
  const picker = page.getByRole('dialog', { name: '指定插图' });
  const floorChoice = picker.getByLabel('配图楼层');
  const latestRaw = await page.evaluate(() => fixture.floor.raw);
  await floorChoice.selectOption({ label: '第 2 楼 · 测试' });
  await picker.getByText('历史楼层 1', { exact: true }).waitFor();
  await picker.getByRole('button', { name: 'AI 补图' }).click();
  await picker.getByRole('status').filter({ hasText: '已返回 1 张图片' }).waitFor();
  assert.deepEqual(await page.evaluate(() => [fixture.writes, fixture.floor.raw]), [2, latestRaw]);
  assert.match(await page.evaluate(() => fixture.history[1].raw), /^历史楼层 1\s*<img>/);
  assert.equal(calls.at(-1), '/v1/ai/generate-image');
  assert.equal(await page.evaluate(() => fixture.markerCalls.includes('history-1')), false);

  await floorChoice.selectOption({ label: '第 4 楼 · 测试' });
  await picker.locator('button[data-unit]').first().click();
  const oldPlanStarted = Promise.withResolvers();
  const oldPlanResume = Promise.withResolvers();
  pausePlan = () => { oldPlanStarted.resolve(); return oldPlanResume.promise; };
  await picker.getByRole('button', { name: '提交清单并生图' }).click();
  try {
    await oldPlanStarted.promise;
    await page.evaluate(() => { fixture.history[3].version++; });
  } finally { oldPlanResume.resolve(); pausePlan = undefined; }
  await picker.getByRole('status').filter({ hasText: '已发生变化' }).waitFor();
  assert.deepEqual(await page.evaluate(() => [fixture.writes, fixture.history[3].raw, fixture.floor.raw]), [2, '历史楼层 3', latestRaw]);

  await floorChoice.selectOption({ label: '第 6 楼 · 测试' });
  await picker.locator('button[data-unit]').first().click();
  await picker.getByRole('button', { name: '提交清单并生图' }).click();
  await picker.getByRole('status').filter({ hasText: '已返回 1 张图片' }).waitFor();
  assert.deepEqual(await page.evaluate(() => [fixture.writes, fixture.floor.raw]), [3, latestRaw]);
  assert.match(await page.evaluate(() => fixture.history[5].raw), /^历史楼层 5\s*<img>/);
  assert.equal(await page.evaluate(() => fixture.markerCalls.includes('history-5')), false);
  assert.deepEqual(errors, []);

  // A floor the host refuses (gone, switched, or still generating) must not block the
  // other floors' markers, must not be retried on every event, and toasts only once.
  await page.evaluate(() => {
    const broken = fixture.history[1997];
    broken.raw = broken.text = '历史楼层 1997\n<img>\n[废楼]\ngarden\n</img>';
    const busy = fixture.history[1995];
    busy.raw = busy.text = '历史楼层 1995\n<img>\n[忙楼]\ngarden\n</img>';
    busy.busy = true;
    fixture.rejectCalls = 0;
    const original = window.Sifang.ui.imageMarkers.bind(window.Sifang.ui);
    window.Sifang.ui.imageMarkers = async options => {
      if (options.node === 'history-1997') { fixture.rejectCalls++; throw new Error('这个回复不存在，已切换或还在生成。'); }
      return original(options);
    };
    fixture.emit('floor', { floor: 1997, node: 'history-1997' });
  });
  await page.waitForFunction(() => fixture.rejectCalls === 1);
  const registeredBefore = await page.evaluate(() => fixture.markerCalls.filter(node => node === 'fixture-node').length);
  await page.evaluate(() => {
    fixture.emit('floor', { floor: 1995, node: 'history-1995' });
    fixture.emit('floor', { floor: fixture.floor.floor, node: fixture.floor.node });
  });
  await page.waitForFunction(before => fixture.markerCalls.filter(node => node === 'fixture-node').length > before, registeredBefore);
  assert.equal(await page.evaluate(() => fixture.rejectCalls), 1);
  assert.equal(await page.evaluate(() => fixture.markerCalls.includes('history-1995')), false);
  assert.equal(await page.evaluate(() => fixture.notices.filter(text => text.includes('这个回复不存在')).length), 1);
  assert.deepEqual(errors, []);

  // Rewriting the latest floor: the host refuses that floor on every event of the rewrite,
  // and refuses to read it too. Neither may ask again per event, nor notice per event.
  const rewrite = await page.evaluate(async () => {
    const refusals = () => fixture.notices.filter(text => text.includes('这个回复不存在、已切换或还在生成')).length;
    const text = '这个回复不存在、已切换或还在生成';
    const originalMarkers = window.Sifang.ui.imageMarkers.bind(window.Sifang.ui);
    fixture.rejectCalls = 0;
    const noticedBefore = refusals();
    const registeredBefore = fixture.markerCalls.filter(node => node === 'fixture-node').length;
    window.Sifang.ui.imageMarkers = async options => {
      if (options.node === 'fixture-node') { fixture.rejectCalls++; throw new Error(text); }
      return originalMarkers(options);
    };
    const events = async () => {
      for (let index = 0; index < 8; index++) {
        fixture.emit('edit', { floor: fixture.floor.floor, node: fixture.floor.node });
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    };
    await events();
    const writes = { calls: fixture.rejectCalls, notices: refusals() - noticedBefore };

    const originalFloor = window.Sifang.game.floor.bind(window.Sifang.game);
    fixture.readCalls = 0;
    window.Sifang.game.floor = async index => {
      if (index === undefined || index === fixture.floor.floor) { fixture.readCalls++; throw new Error(text); }
      return originalFloor(index);
    };
    await events();
    const reads = { calls: fixture.readCalls, notices: refusals() - noticedBefore - writes.notices };
    window.Sifang.game.floor = originalFloor;
    window.Sifang.ui.imageMarkers = originalMarkers;
    fixture.emit('floor', { floor: fixture.floor.floor, node: fixture.floor.node });
    return { writes, reads, registeredBefore };
  });
  // The floor being rewritten is expected to refuse: no notice at all, and a retry on the
  // backoff rather than once per event.
  assert.equal(rewrite.writes.notices, 0);
  assert.ok(rewrite.writes.calls <= 3, `marker writes during the rewrite: ${rewrite.writes.calls}`);
  // The unreadable floor keeps its own refresh failures, but the same words are not repeated.
  assert.equal(rewrite.reads.notices, 0);
  assert.ok(rewrite.reads.calls <= 16, `floor reads during the rewrite: ${rewrite.reads.calls}`);
  // Once the rewrite is over the floor registers again, without another event.
  await page.waitForFunction(before => fixture.markerCalls.filter(node => node === 'fixture-node').length > before,
    rewrite.registeredBefore, { timeout: 15_000 });
  await picker.getByRole('button', { name: '关闭指定插图' }).click();
  await picker.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: '打开魔女画匣', exact: true }).click();
  const metadata = page.waitForResponse(response => response.url() === service + '/v1/history/marker'
    && response.request().method() === 'POST' && response.request().postDataJSON().embed === false);
  await page.getByLabel('正文内显示图片').uncheck();
  const metadataResponse = await metadata;
  assert.ok(metadataResponse.ok());
  const metadataPacket = await unpack(await (await fetch(metadataResponse.url(), { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: metadataResponse.request().postData() })).blob());
  assert.equal(metadataPacket.blobs.length, 0);
  await page.waitForFunction(() => fixture.view?.blob === null);
  await page.getByRole('button', { name: '生图回顾', exact: true }).click();
  await page.locator('[data-review-grid] img').waitFor();
  assert.equal(await page.locator('[data-review-grid] img').count(), 1);
  await page.locator('[data-review-image]').click();
  const gallery = page.locator('.wp-gallery');
  const novelaiLink = gallery.getByRole('button', { name: '复制 Prompt', exact: true });
  const pagesBeforeCopy = page.context().pages().length;
  const urlBeforeCopy = page.url();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async text => { window.copiedPrompt = text; },
    } });
  });
  await novelaiLink.click();
  await gallery.getByRole('status').filter({ hasText: '角色和服装已解析，不含画师串' }).waitFor();
  assert.equal(await page.evaluate(() => window.copiedPrompt), 'garden');
  assert.equal(page.context().pages().length, pagesBeforeCopy);
  assert.equal(page.url(), urlBeforeCopy);
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error('denied'); }; });
  await novelaiLink.dispatchEvent('click');
  await gallery.getByRole('status').filter({ hasText: '复制失败' }).waitFor();
  await gallery.getByRole('button', { name: '关闭图片查看器', exact: true }).click();
  await page.getByRole('button', { name: '服务连接', exact: true }).click();
  await page.getByLabel('正文内显示图片').check();
  await page.waitForFunction(() => fixture.view?.blob instanceof Blob);
  await page.getByRole('button', { name: '关闭魔女画匣', exact: true }).click();
  await page.locator('#image-plugin-panel').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.illustration-picker, .wp-gallery').count(), 0);
  assert.deepEqual(errors, []);

  // A normal edit of the latest floor must not fetch the entire directory or notify its neighbours.
  await page.evaluate(async () => {
    const chat = await import('/packages/plugin-sifang/dist/sifang-chat.js');
    const neighbour = fixture.history[1997];
    window.Sifang.ui.imageMarkers = async ({ node, markers }) => {
      fixture.markerCalls.push(node);
      if (!markers.length) delete fixture.views[node];
    };
    fixture.emit('edit', { floor: neighbour.floor, node: neighbour.node });
    await chat.awaitSifangChatRefresh();
  });
  await page.waitForFunction(() => fixture.views['history-1997']?.state === 'idle' && fixture.views['history-1997'].status === '', null, { timeout: 15000 });
  const localCalls = await page.evaluate(async () => {
    const chat = await import('/packages/plugin-sifang/dist/sifang-chat.js');
    const before = fixture.indexReads;
    const writes = fixture.writes;
    fixture.floorReads.length = fixture.markerCalls.length = fixture.viewCalls.length = 0;
    const snapshot = await chat.captureSifangAssistant();
    await chat.replaceSifangAssistant(snapshot, snapshot.text + '\n补充正文。');
    return { directory: fixture.indexReads - before, writes: fixture.writes - writes, floors: [...new Set(fixture.floorReads)] };
  });
  assert.deepEqual(localCalls, { directory: 0, writes: 1, floors: [1999] });
  await page.waitForFunction(() => fixture.markerCalls.includes('fixture-node'));
  assert.equal(await page.evaluate(() => [...fixture.viewCalls, ...fixture.markerCalls].some(node => node !== 'fixture-node')), false);

  // 生成角色图 takes the artist preset bound to the card, as the card's own illustrations do; an unbound card keeps the global words.
  const portraitPage = await admin.context().newPage();
  const cardApi = (path, data) => fetch(service + path, { method: 'POST', headers: adminHeaders, body: JSON.stringify(data) });
  const readCard = async () => (await cardApi('/v1/admin/risu/card', { id: 'fixture-card', withRevision: true })).json();
  const seeded = await readCard();
  seeded.entry.library.anchors.push({ id: 'portrait-artist-anchor', name: '绑定角色', aliases: [], appearance: 'bound appearance', negative: '',
    outfits: [{ id: 'travel', name: '旅行装', tags: 'jacket' }, { id: 'formal', name: '正装', tags: 'suit' }],
    selectedOutfitId: '', portrait: null, updatedAt: Date.now() });
  // A character without any outfit still shows the body shots it was drawn in.
  seeded.entry.library.anchors.push({ id: 'body-only-anchor', name: '只有裸体图', aliases: [], appearance: 'bound appearance', negative: '',
    outfits: [], selectedOutfitId: '', portrait: null, updatedAt: Date.now() });
  const bodyOnly = join(portraitArchive, 'fixture-card', 'body-only-anchor');
  await mkdir(bodyOnly, { recursive: true });
  const bodyFile = join(bodyOnly, 'genitals.jpeg');
  await writeFile(bodyFile, photo);
  await writeFile(join(bodyOnly, 'index.json'), JSON.stringify([{ shot: 'genitals', view: '下体', file: bodyFile }]));
  const archived = join(portraitArchive, 'fixture-card', 'portrait-artist-anchor');
  await mkdir(archived, { recursive: true });
  const outfitFile = join(archived, 'travel.jpeg');
  await writeFile(outfitFile, photo);
  await writeFile(join(archived, 'index.json'), JSON.stringify([
    { shot: 'outfit', view: '服装', outfitId: 'travel', file: outfitFile },
    { shot: 'outfit', view: '服装', outfitId: 'travel', file: join(archived, 'deleted.jpeg') },
    { shot: 'front', outfitId: 'formal', file: outfitFile },
    { shot: 'genitals', view: '下体', file: join(archived, 'deleted.jpeg') },
    { shot: 'side', view: '裸体侧面', file: outfitFile },
  ]));
  const unauthenticated = await fetch(service + '/v1/admin/risu/outfit-portraits', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cardId: 'fixture-card', anchorId: 'portrait-artist-anchor' }) });
  assert.equal(unauthenticated.status, 401);
  assert.ok((await cardApi('/v1/admin/risu/cards', { revision: seeded.revision, cards: [seeded.entry] })).ok);
  await portraitPage.goto(service + '/#cards');
  await portraitPage.locator('#token').fill(token);
  await portraitPage.getByRole('button', { name: '进入管理' }).click();
  await portraitPage.locator('#risu-card option[value="fixture-card"]').waitFor({ state: 'attached' });
  await portraitPage.locator('#risu-card').selectOption('fixture-card');
  await portraitPage.locator('#card-form').waitFor();
  await portraitPage.waitForFunction(() => document.getElementById('card-people-count')?.textContent === '2 人');
  const outfitResponse = await cardApi('/v1/admin/risu/outfit-portraits', { cardId: 'fixture-card', anchorId: 'portrait-artist-anchor' });
  assert.equal(outfitResponse.status, 200);
  const outfitPictures = await unpack(await outfitResponse.blob());
  assert.deepEqual(outfitPictures.value.outfitIds, ['travel']);
  // Body shots follow the outfit pictures; a picture whose file is gone is skipped.
  assert.deepEqual(outfitPictures.value.shots, [{ shot: 'front', label: '裸体正面', index: 1 }, { shot: 'side', label: '裸体侧面', index: 2 }]);
  assert.equal(outfitPictures.blobs.length, 3);
  const boundRecord = portraitPage.locator('#card-people .anchor-record', { hasText: '绑定角色' });
  await boundRecord.scrollIntoViewIfNeeded();
  const travelPreview = portraitPage.getByRole('button', { name: '展开旅行装服装图' });
  await travelPreview.click();
  const outfitDialog = portraitPage.getByRole('dialog', { name: '人设图预览' });
  await outfitDialog.waitFor();
  assert.ok(await outfitDialog.locator('img').evaluate(async image => {
    await image.decode();
    return image.naturalWidth === 64;
  }));
  await portraitPage.keyboard.press('Escape');
  for (const name of ['展开裸体正面', '展开裸体侧面']) {
    const shot = portraitPage.getByRole('button', { name });
    await shot.click();
    const shotDialog = portraitPage.getByRole('dialog', { name: '人设图预览' });
    await shotDialog.waitFor();
    assert.ok(await shotDialog.locator('img').evaluate(async image => { await image.decode(); return image.naturalWidth === 64; }));
    await portraitPage.keyboard.press('Escape');
  }
  assert.equal(await boundRecord.getByRole('button', { name: '展开下体' }).count(), 0);
  const bodyOnlyRecord = portraitPage.locator('#card-people .anchor-record', { hasText: '只有裸体图' });
  await bodyOnlyRecord.scrollIntoViewIfNeeded();
  await bodyOnlyRecord.getByRole('button', { name: '展开下体' }).waitFor();
  assert.equal(await bodyOnlyRecord.locator('[data-outfit-preview]').count(), 0);
  assert.equal(await portraitPage.getByRole('button', { name: '展开正装服装图' }).count(), 0);
  assert.equal(await portraitPage.locator('#card-people [data-anchor-field="name"]').count(), 0);
  await portraitPage.keyboard.press('Escape');
  await outfitDialog.waitFor({ state: 'detached' });
  const openBound = () => portraitPage.locator('#card-people [data-anchor-id="portrait-artist-anchor"]').first().click();
  const portraitHint = text => portraitPage.locator('#card-people .anchor-portrait-hint', { hasText: text });
  const drawPortrait = async () => {
    const before = draws.length;
    await portraitPage.locator('#card-people').getByRole('button', { name: '生成角色图' }).click();
    for (let wait = 0; draws.length === before; wait += 100) {
      if (wait >= 15_000) throw new Error('the portrait never reached the image API');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    await portraitPage.locator('#card-people [data-portrait-status]').getByText('角色图已生成').waitFor();
    await portraitPage.waitForFunction(() => [...document.getElementById('card-people').shadowRoot.querySelectorAll('[data-anchor-action="generate-portrait"]')]
      .every(button => !button.disabled));
  };
  const cardArtist = portraitPage.getByLabel('NAI 画师预设');
  await openBound();
  await portraitHint('画师词沿用全局，').waitFor();
  // The selection applies at once, before the card is saved: the editor reads the draft binding.
  await cardArtist.selectOption('ink');
  await portraitHint('画师词用本卡绑定的「水墨」').waitFor();
  await drawPortrait();
  assert.match(draws.at(-1).input, /ink wash/);
  assert.match(draws.at(-1).input, /bound appearance/);
  await cardArtist.selectOption('');
  await portraitHint('画师词沿用全局，').waitFor();
  await drawPortrait();
  assert.doesNotMatch(draws.at(-1).input, /ink wash/);
  assert.match(draws.at(-1).input, /bound appearance/);
  const orphaned = await readCard();
  orphaned.entry.artistPresetIds = { novelai: 'removed-preset' };
  assert.ok((await cardApi('/v1/admin/risu/cards', { revision: orphaned.revision, cards: [orphaned.entry] })).ok);
  await portraitPage.getByRole('button', { name: '重新读取本卡' }).click();
  await openBound();
  await portraitHint('画师词沿用全局（本卡绑定的预设已不存在）').waitFor();
  await portraitPage.close();

  // Consecutive user sends must retain both recent AI replies, including after reload.
  await page.evaluate(async () => {
    const { awaitSifangChatRefresh } = await import('/packages/plugin-sifang/dist/sifang-chat.js');
    const latest = fixture.floor;
    const line = fixture.line;
    const extra = [];
    const original = window.Sifang.game.floor;
    window.Sifang.game.floor = async index => {
      const added = index === undefined ? extra.at(-1) : extra.find(f => f.floor === index);
      if (added) { fixture.floorReads.push(added.floor); return added; }
      return original(index);
    };
    for (let i = 1; i <= 3; i++) {
      const floor = { ...latest, floor: latest.floor + i, node: 'extra-' + i, role: 'user', raw: '继续', text: '继续' };
      extra.push(floor); line.push({ floor: floor.floor, node: floor.node, role: floor.role });
      fixture.floorReads.length = 0;
      fixture.emit('floor', { floor: floor.floor, node: floor.node });
      await awaitSifangChatRefresh();
      if (fixture.floorReads.some(index => index !== floor.floor)) throw new Error('重读了未变更的旧楼正文');
      if (!fixture.views[latest.node]?.blob) throw new Error('连续用户消息移除了最近 AI 回复的图片');
    }
    if (!fixture.views['history-1997']) throw new Error('连续用户消息移除了倒数第二条 AI 回复');
    fixture.emit('save', {});
    await awaitSifangChatRefresh();
    const { readSifangFloors } = await import('/packages/plugin-sifang/dist/sifang-chat.js');
    if (!readSifangFloors().some(f => f.node === 'history-1997')) throw new Error('重新加载后未读取倒数第二条 AI 回复');
    // Release an old illustration once two newer AI replies replace it.
    for (let i = 4; i <= 5; i++) {
      const floor = { ...latest, floor: latest.floor + i, node: 'extra-' + i, role: 'assistant', raw: '新的回复', text: '新的回复' };
      extra.push(floor); line.push({ floor: floor.floor, node: floor.node, role: floor.role });
      fixture.emit('floor', { floor: floor.floor, node: floor.node });
      await awaitSifangChatRefresh();
    }
  });
  await page.waitForFunction(() => !fixture.views['fixture-node']);
  await admin.locator('#logout').click();
  await admin.locator('#auth').waitFor();
  assert.equal(await admin.evaluate(() => sessionStorage.getItem('witch-paintbox.admin-token')), null);
  console.log('Sifang browser passed: historical fill, stale historical floor protection, auto-prompt, redraw and on-demand history');
} finally {
  await browser?.close();
  if (child.exitCode === null && child.signalCode === null) {
    const stopped = once(child, 'exit'); child.kill(); await stopped;
  }
  await Promise.all([web, upstream].map(server => new Promise(resolve => server.close(resolve))));
  await rm(directory, { recursive: true, force: true });
}
