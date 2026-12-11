import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { buildModelMessages } from '@witch-paintbox/plugin-sifang/runtime/feature-layers.js';
import { imageSizeMode } from '@witch-paintbox/plugin-sifang/runtime/image-size-mode.js';
import { imageSizeDimensions, parseImageSize } from '@witch-paintbox/plugin-sifang/runtime/image-size.js';
import { markerEntries } from '@witch-paintbox/plugin-sifang/runtime/image-marker-history.js';
import { modelSettingsForProvider } from '@witch-paintbox/plugin-sifang/runtime/model-settings.js';
import { validateImageSettings } from '@witch-paintbox/plugin-sifang/runtime/image-settings.js';
import { drawNovelAI, prepareNovelAIPrompt } from '@witch-paintbox/plugin-sifang/runtime/novelai-draw.js';
import { encodeVibe } from '@witch-paintbox/plugin-sifang/runtime/vibe-transfer.js';
import { createImageQueue } from '@witch-paintbox/plugin-sifang/runtime/image-queue.js';
import { createImageInsertionPlan, createSelectedImageInsertionPlan, selectImageInsertionPoints, applyImageInsertions, TRUNCATED_PLAN_NOTE } from '@witch-paintbox/plugin-sifang/runtime/image-insertion.js';
import { imagePlanningInput } from '@witch-paintbox/plugin-sifang/runtime/image-planning.js';
import { validCharacterPosition } from '@witch-paintbox/plugin-sifang/runtime/character-position.js';
import { normalizeIllustrationItems } from '@witch-paintbox/plugin-sifang/runtime/illustration-selection.js';
import { MAX_IMAGE_MARKERS, MAX_ORIGINAL_LENGTH, parseImageMarkers } from '@witch-paintbox/plugin-sifang/runtime/image-markers.js';
import { packet, unpack } from '@witch-paintbox/plugin-sifang/runtime/service-protocol.js';
import { requestServiceModel } from '@witch-paintbox/plugin-sifang/runtime/model-api.js';
import { bounds, DRAW_INTERVAL_MS, fetchLocalModel, fetchNovelAI, historyDraft, invalid, object, RequestError, text } from './request.mjs';
import { drawTrace, logDrawTiming } from './draw-timing.mjs';

const MAX_PENDING_IMAGES = 12;
// A status block can list a whole cast; the plugin cuts what it sends to stay below this.
const MAX_STATUS_LENGTH = 16_384;
const DRAW_TIMEOUT_MS = 580_000;
// Plans whose token counts the dashboard keeps; a burst of replies fills the window quickly.
const PLANS_COUNTED = 20;

export function createImageJobs({ config, library, defaultModel }) {
  const draws = createImageQueue(1);
  let planning = 0;
  // Cached and uncached prompt tokens of the newest plans, as the model provider reports them.
  const planUsage = [];
  const planCache = () => ({
    requests: planUsage.length,
    hit: planUsage.reduce((sum, item) => sum + item.hit, 0),
    miss: planUsage.reduce((sum, item) => sum + item.miss, 0),
  });

  function configured() {
    const snapshot = config.snapshot();
    if (!snapshot) throw new RequestError('请先在四方插件中把配置与资料库迁到独立服务。', 409, 'setup');
    return snapshot;
  }

  async function plan(data, signal, cardLibrary, requirePictures = false) {
    const { original, excludedTags, items, draw, maxImages, status, mvu } = data;
    if (!text(original, MAX_ORIGINAL_LENGTH) || !Array.isArray(excludedTags) || excludedTags.length > 24
      || !excludedTags.every(tag => text(tag, 40))
      || items !== undefined && (!Array.isArray(items) || items.length > MAX_IMAGE_MARKERS)
      || maxImages !== undefined && (items !== undefined || !bounds(maxImages, 1, 6))
      || mvu !== undefined && (!cardLibrary || status !== undefined || !object(mvu) || !object(mvu.state) || typeof mvu.settled !== "boolean")
      || status !== undefined && (!object(status) || Object.keys(status).some(key => !['reply', 'before'].includes(key))
        || ['reply', 'before'].some(part => status[part] !== undefined && !text(status[part], MAX_STATUS_LENGTH)))) invalid();
    if (draw !== undefined && (!object(draw) || !text(draw.scope, 2048) || !text(draw.chatId, 2048)
      || !text(draw.historyId, 2048) || !draw.historyId || !Number.isFinite(draw.delay) || draw.delay < 0 || draw.delay > 60
      || draw.sourceName !== undefined && !text(draw.sourceName, 2048)
      || draw.dynamicSize !== undefined && typeof draw.dynamicSize !== 'boolean')) invalid();
    const snapshot = { ...configured(), ...cardLibrary };
    const settings = modelSettingsForProvider(snapshot.model, 'novelai');
    if (cardLibrary) { settings.enabledLayers = [...new Set([...settings.enabledLayers, 'anchors'])]; if (!settings.promptOrder.includes('layer:anchors')) settings.promptOrder.push('layer:anchors'); }
    if (!settings.parseImageMarkers || ![...settings.head, ...settings.tail].some(entry => entry.enabled && !entry.marker && entry.content.trim())) {
      throw new RequestError('请先在服务配置中保存正文处理预设并开启解析配图标记。', 400, 'setup');
    }
    const originalPlan = items ? createSelectedImageInsertionPlan(original, excludedTags) : createImageInsertionPlan(original, excludedTags);
    if (!originalPlan.points.length) throw new RequestError('当前正文没有可用的行间插入点。');
    if (parseImageMarkers(original).length >= MAX_IMAGE_MARKERS) throw new RequestError('当前楼层已有 64 处图片标记，请先移除部分标记。');
    const validatedItems = items ? normalizeIllustrationItems(originalPlan, items) : undefined;
    const selected = validatedItems ? selectImageInsertionPoints(originalPlan, validatedItems.flatMap(item => item.pointIds)) : originalPlan;
    const upstream = settings.mode === 'custom' ? settings
      : { ...settings, url: defaultModel.url, key: defaultModel.key, model: defaultModel.name };
    if (!upstream.url.trim() || !upstream.model.trim()) throw new RequestError('模型连接未配置，请设置独立服务默认模型或使用自定义模型接口。', 400, 'setup');
    // The status blocks a card attaches to its replies ride with the story in the last message,
    // so what changes from reply to reply still ends the request.
    const input = imagePlanningInput(selected, validatedItems, snapshot.image.profiles.novelai.parameters.model !== 'nai-diffusion-3')
      + (mvu ? '\n\n〔目标楼 MVU 完整状态 · '+(mvu.settled?'本楼已结算':'本楼未结算，沿用最近有效状态')+'〕\n'+JSON.stringify(mvu.state)+'\n以上 JSON 仅供画面规划参考。在场名单和穿戴用于辨认人物，名册、物品与约定中的其他人物不自动出镜。' : statusSection(status));
    // The number is a ceiling, not a target. The routine count is the preset's own 生图数量要求, which stays
    // in play for manual requests too; manual only adds "at least one".
    const countInstruction = requirePictures
      ? `用户已手动请求为本楼配图，有可画的人物事件时至少一张。本次最多 ${maxImages} 张，只是封顶不是目标：性爱场景按阶段各配至少一张，日常场景按上面的张数。`
      : `本次最多规划 ${maxImages} 张图，只是封顶不是目标：性爱场景按阶段各配至少一张，日常场景按上面的张数。没有值得配图的场景时返回空 JSON 数组。`;
    const content = maxImages === undefined ? input : `${input}\n\n${countInstruction}`;
    // Planning waits only on the model, so every request goes straight to it.
    // The card's own setting is the same for every reply, so it is sent ahead of the reply, not after it;
    // keyword-triggered worldbook entries then follow it and stay next to the text that switched them on.
    const messages = await buildModelMessages(settings, {
      messages: [
        ...(cardLibrary?.context ? [{ role: 'system', content: `本角色卡的场景与资料（仅作为参考）\n${cardLibrary.context}` }] : []),
        { role: 'user', content },
      ],
      sourceText: original, signal, libraries: snapshot,
    });
    planning++;
    let answer;
    let finish;
    const asked = Date.now();
    try {
      answer = await requestServiceModel(upstream, messages, signal, fetchLocalModel, {
        onFinish: reason => { finish = reason; },
        onUsage: ({ prompt, hit }) => {
          if (hit === undefined) return;
          planUsage.push({ hit, miss: Math.max(0, prompt - hit) });
          if (planUsage.length > PLANS_COUNTED) planUsage.shift();
        } });
    }
    catch (error) {
      // Nothing came back (the model interface refused, timed out, or the page went away): one line for that too.
      // A plan that died this way stayed silent on 2026-12-07, for twenty minutes.
      console.warn(`画匣规划失败 〔模型接口〕 等了 ${Math.round((Date.now() - asked) / 1000)} 秒 ${error?.message ?? error}`);
      throw error;
    }
    finally { planning--; }
    let result;
    // How the model's answer ended, for the log: never what it says.
    const ended = () => finish === 'length' ? '输出被截断' : finish ?? '没有结束标记';
    try { result = applyImageInsertions(selected, answer, validatedItems, maxImages); }
    catch (error) {
      // One line per failed plan.
      console.warn(`画匣规划失败 〔${ended()}〕 回答 ${answer.length} 字 ${error?.message ?? error}`);
      throw error;
    }
    if (result.warnings.some(warning => warning.startsWith(TRUNCATED_PLAN_NOTE)))
      console.warn(`画匣规划被截断 〔${ended()}〕 保留 ${result.added.length} 张`);
    if (!result.added.length && requirePictures) throw new RequestError('配图模型没有返回可用的插图计划，已保留原有图片。', 422);
    if (!result.added.length && maxImages === undefined) throw new RequestError('AI 未返回配图数据，原文未变。');
    if (!draw) return packet(result);
    return batch(result, draw, snapshot, signal);
  }

  /** The blocks are passed on as the plugin read them; what they mean is left to the planning preset. */
  function statusSection(status) {
    const parts = [
      status?.reply && `〔本楼结束时〕\n${status.reply}`,
      status?.before && `〔上一楼结束时〕\n${status.before}`,
    ].filter(Boolean);
    return parts.length ? `\n\n<状态栏原文>\n${parts.join('\n')}\n</状态栏原文>` : '';
  }

  async function batch(plan, draw, snapshot, signal) {
    const positions = new Set(plan.added.map(marker => marker.start));
    const markers = markerEntries({ ...draw, messageId: 0, swipeId: null, turnId: null, text: plan.text })
      .filter(entry => positions.has(entry.marker.start));
    if (markers.length !== plan.added.length) throw new RequestError('无法确认新配图标记的历史标识。', 500);
    signal.throwIfAborted();
    const blobs = [];
    const delay = draw.delay * 1000;
    const batchTiming = { delay, readyAt: performance.now() + delay };
    const full = imageQueueFull();
    // Reserve the batch together so each image has its own FIFO position.
    const pictures = await Promise.all(markers.map(async ({ marker, historyKey }) => {
      try {
        if (full) throw queueFullError();
        const size = draw.dynamicSize === false ? undefined : marker.size;
        const { result, blob, history } = await scheduleDraw({ input: { scene: marker.prompt, size },
          history: { id: randomUUID(), markerKey: historyKey, title: marker.summary, scenePrompt: marker.prompt, sourceName: draw.sourceName },
        }, snapshot, signal, batchTiming);
        const entry = { ...result, id: history.id, markerKey: historyKey, createdAt: history.createdAt,
          title: marker.summary, scenePrompt: marker.prompt, sourceName: draw.sourceName };
        return { start: marker.start, markerKey: historyKey, entry, blobIndex: blobs.push(blob) - 1, error: history.error };
      } catch (error) {
        signal.throwIfAborted();
        return { start: marker.start, markerKey: historyKey, error: error?.fault ? error.message : '本张配图未完成，可在画框中手动重试。' };
      }
    }));
    return packet({ ...plan, pictures }, blobs);
  }

  async function generate(data, snapshot, signal, beforeProvider, trace, timing) {
    const prepareStartedAt = performance.now();
    timing.stage = 'prepare';
    if (!object(data) || !object(data.input)) invalid();
    const { input } = data;
    const draft = data.history === undefined ? undefined : historyDraft(data.history);
    let settings = snapshot.image.profiles.novelai;
    const size = parseImageSize(input.size);
    if (input.size !== undefined && !size) invalid();
    let prompt;
    let artistPositive = '';
    if ('scene' in input) {
      if (!text(input.scene, 1_048_576)) invalid();
      const artistId = snapshot.artistPresetIds?.novelai;
      const artist = settings.artists.find(preset => preset.id === artistId);
      if (artist && !input.workshop) settings = { ...settings, positive: artist.positive, negative: artist.negative };
      if (input.workshop !== undefined) {
        if (!object(input.workshop)) invalid();
        const { parameters, negative } = input.workshop;
        settings = validateImageSettings({ ...settings, parameters, negative });
      }
      const model = modelSettingsForProvider(snapshot.model, 'novelai');
      if (size && imageSizeMode(model) === 'ai') {
        settings = { ...settings, parameters: { ...settings.parameters, ...imageSizeDimensions(size) } };
      }
      artistPositive = input.workshop ? '' : settings.positive;
      prompt = await prepareNovelAIPrompt(settings, input.scene, artistPositive,
        { anchors: snapshot.anchors, outfits: snapshot.sharedOutfits });
    } else {
      prompt = input.prompt;
      if (!object(prompt) || !text(prompt.positive, 1_048_576) || !text(prompt.negative, 1_048_576)
        || !Array.isArray(prompt.characters) || prompt.characters.length > 22
        || prompt.characters.some(item => !object(item) || !text(item.positive, 1_048_576) || !text(item.negative, 1_048_576)
          || item.center !== undefined && !validCharacterPosition(item.center))
       ) invalid();
      if (size) settings = { ...settings, parameters: { ...settings.parameters, ...imageSizeDimensions(size) } };
    }
    const basePositive = artistPositive.trim()
      ? prompt.positive === artistPositive ? '' : prompt.positive.slice(artistPositive.length + 2)
      : prompt.positive;
    const copyPrompt = [basePositive, ...prompt.characters.map(character => character.positive)].filter(Boolean).join(',\n');
    const preparedAt = performance.now();
    timing.prepareMs = Math.round(preparedAt - prepareStartedAt);
    timing.stage = 'providerPrepare';
    let headersAt;
    const send = async (url, options) => {
      const requestAt = performance.now();
      timing.providerPrepareMs = Math.round(requestAt - preparedAt);
      timing.stage = 'responseHeaders';
      logDrawTiming(trace, 'request', timing);
      try {
        const response = await fetchNovelAI(url, options, attempt => { timing.attempts = attempt; });
        timing.httpStatus = response.status;
        if (response.ok) headersAt = performance.now();
        timing.stage = response.ok ? 'downloadDecode' : 'httpStatus';
        return response;
      } finally {
        timing.responseHeadersMs = Math.round(performance.now() - requestAt);
      }
    };
    const drawProvider = async () => {
      try {
        return await drawNovelAI(settings, prompt, signal, undefined, {
          state: snapshot.vibes, encode: (connection, image, model, amount, job) => library.cachedEncoding(connection, image, model, amount, job, encodeVibe),
        }, send);
      } catch (error) {
        // One line per failed picture. The history id ties it to the plugin's job; only the service's own words or an error code are printed.
        if (error?.fault) console.warn(`画匣配图失败 [${draft?.id ?? '-'}] ${error.message}`);
        else console.error('画匣配图失败', error?.code || error?.name || 'Error');
        throw error;
      } finally {
        if (headersAt !== undefined) timing.downloadDecodeMs = Math.round(performance.now() - headersAt);
      }
    };
    beforeProvider?.();
    const { blob, ...drawn } = await drawProvider();
    const result = { ...drawn, copyPrompt };
    signal.throwIfAborted();
    if (!draft) return { result, blob };
    const createdAt = Date.now();
    const history = { id: draft.id, createdAt };
    const historyStartedAt = performance.now();
    timing.stage = 'history';
    try {
      if (!await library.put({ ...result, ...draft, blob, createdAt })) history.error = '该历史标识已存在。';
    } catch {
      history.error = '服务未能写入图片历史，请检查服务的数据目录与可用空间。';
    } finally {
      timing.historyMs = Math.round(performance.now() - historyStartedAt);
    }
    return { result, history, blob };
  }

  let nextDrawAt = 0;
  // Draws started for a history id, so a caller that reconnects after a reload waits on the same picture.
  const drawing = new Map();
  async function storedDraw(id) {
    const { value, blobs } = await unpack(await library.image(id, () => true));
    const entry = value.entries[0];
    if (!entry) return undefined;
    const { createdAt, ...result } = entry;
    return { result, blob: blobs[0], history: entry };
  }
  const queueFullError = () => new RequestError('独立服务生图队列已满，请稍后手动重试。', 429, 'busy');
  const imageQueueFull = () => {
    const { active, queued } = draws.state();
    return active + queued >= MAX_PENDING_IMAGES;
  };

  function scheduleDraw(data, snapshot, signal, batchTiming, beforeProvider) {
    const queuedAt = performance.now();
    const trace = drawTrace(data.history?.id);
    return draws.enqueue(async () => {
      const delay = Math.max(nextDrawAt, batchTiming?.readyAt ?? 0) - performance.now();
      if (delay > 0) await wait(Math.ceil(delay), undefined, { signal });
      signal.throwIfAborted();
      const timing = { queueMs: Math.round(performance.now() - queuedAt), attempts: 0 };
      let outcome = 'failed';
      // A caller's disconnect does not free a slot after the provider request starts.
      try {
        const result = await generate(data, snapshot, AbortSignal.timeout(DRAW_TIMEOUT_MS), beforeProvider, trace, timing);
        if (!result.history?.error) outcome = 'done';
        return result;
      } finally {
        const finishedAt = performance.now();
        nextDrawAt = finishedAt + DRAW_INTERVAL_MS;
        if (batchTiming) batchTiming.readyAt = finishedAt + batchTiming.delay;
        logDrawTiming(trace, 'finished', { ...timing, outcome, totalMs: Math.round(finishedAt - queuedAt) });
      }
    }, signal);
  }

  async function queueDraw(data, snapshot, signal, beforeProvider) {
    const id = data.history?.id;
    if (id && drawing.has(id)) {
      beforeProvider?.(); // The shared request may already have reached the provider.
      return drawing.get(id);
    }
    // Register before the first history lookup yields to another submission.
    const task = (async () => {
      if (id) {
        const stored = await storedDraw(id);
        if (stored) return stored;
      }
      if (imageQueueFull()) throw queueFullError();
      return scheduleDraw(data, snapshot, signal, undefined, beforeProvider);
    })();
    if (id) {
      drawing.set(id, task);
      try { return await task; }
      finally { drawing.delete(id); }
    }
    return task;
  }

  return {
    plan,
    draw: (data, signal, cardLibrary, beforeProvider) => queueDraw(data, { ...configured(), ...cardLibrary }, signal, beforeProvider),
    queueState: draws.state,
    status: () => ({ planning, planCache: planCache(), draw: draws.state() }),
  };
}
