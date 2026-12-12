import { createSettingsStorage } from './host-settings.js';
import { IMAGE_PROVIDERS, loadImageSettings, type ImageProvider } from './image-settings.js';
import { MODEL_THINKING_MODES, type ModelApiSettings, type ModelMessage, type ModelThinkingMode } from './model-types.js';
import { applyImageSizeMode, normalizeSizeProtocolEntries, sameSizeProtocolEntries, selectImageSizeMode, type ImageSizeSelection } from './image-size-mode.js';

export const MAX_PRESET_ENTRIES = 10_000;

export interface PromptEntry extends ModelMessage {
  id: string;
  name: string;
  enabled: boolean;
  marker?: boolean;
}

export interface ModelSettings extends ModelApiSettings {
  presetProvider: ImageProvider;
  models: string[];
  head: PromptEntry[];
  tail: PromptEntry[];
  enabledLayers: string[];
  presetName: string;
  parseImageMarkers: boolean;
  hideImageContext: boolean;
  promptOrder: string[];
  worldbookSource: 'uploads';
  worldbooks: { name: string; entries: string[] }[];
}

export type ModelPresetSettings = Pick<ModelSettings,
  'head' | 'tail' | 'enabledLayers' | 'presetName' | 'promptOrder' | 'worldbookSource' | 'worldbooks'>;
export type ModelSharedSettings = ModelApiSettings & Pick<ModelSettings, 'models' | 'parseImageMarkers' | 'hideImageContext'>;
/** The connection + reply-parameter portion of a model config; the marker switches stay preset-scoped. */
export type ModelEndpoint = Pick<ModelSharedSettings,
  'mode' | 'url' | 'key' | 'model' | 'models' | 'maxTokens' | 'temperature' | 'transport' | 'thinkingMode' | 'jsonOutput'>;
/** A named, reusable model connection the user can switch between; mirrors the image connection profiles. */
export interface ModelApiProfile extends ModelEndpoint {
  id: string;
  name: string;
}
export interface AllModelSettings {
  version: 2;
  api: ModelSharedSettings;
  apiProfiles: ModelApiProfile[];
  activeApiId: string;
  presets: Record<ImageProvider, ModelPresetSettings>;
}

const storageKey = 'witch-paintbox:model-settings:v1';
export const builtinLayerIds = ['worldbook', 'anchors'];

export function createPromptOrder(head: PromptEntry[], tail: PromptEntry[], layers: string[] = builtinLayerIds): string[] {
  return [...head.map(entry => `prompt:${entry.id}`), ...layers.map(id => `layer:${id}`), 'input', ...tail.map(entry => `prompt:${entry.id}`)];
}

export function defaultModelSettings(presetProvider: ImageProvider = 'novelai'): ModelSettings {
  return {
    presetProvider, mode: 'tavern', url: '', key: '', model: '', models: [],
    maxTokens: 2048, temperature: 1, transport: 'compatible', thinkingMode: 'default', jsonOutput: false,
    head: [], tail: [], enabledLayers: [...builtinLayerIds], presetName: '', parseImageMarkers: true,
    hideImageContext: true, promptOrder: createPromptOrder([], []), worldbookSource: 'uploads', worldbooks: [],
  };
}

function invalid(): never { throw new Error('模型配置格式无效，请检查填写内容。'); }

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max) invalid();
  return value;
}

function number(value: unknown, min: number, max: number, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max
    || (integer && !Number.isInteger(value))) invalid();
  return value;
}

function stringList(value: unknown, max: number): string[] {
  if (!Array.isArray(value) || value.length > max) invalid();
  const items = value.map(item => text(item, 512));
  if (items.some(item => !item.trim()) || new Set(items).size !== items.length) invalid();
  return items;
}

function entries(value: unknown): PromptEntry[] {
  if (!Array.isArray(value) || value.length > MAX_PRESET_ENTRIES) invalid();
  const items = value.map(raw => {
    const entry = record(raw);
    if (!['system', 'user', 'assistant'].includes(String(entry.role)) || typeof entry.enabled !== 'boolean') invalid();
    const id = text(entry.id, 128);
    if (!id.trim()) invalid();
    if (entry.marker !== undefined && typeof entry.marker !== 'boolean') invalid();
    if (entry.marker && entry.enabled) invalid();
    return {
      id, name: entry.name === undefined ? id : text(entry.name, 256),
      role: entry.role as ModelMessage['role'], content: text(entry.content, 65_536), enabled: entry.enabled,
      ...(entry.marker ? { marker: true } : {}),
    };
  });
  if (new Set(items.map(item => item.id)).size !== items.length) invalid();
  return items;
}

export function validateModelSettings(value: unknown): ModelSettings {
  const source = record(value);
  if (source.presetProvider !== undefined && !IMAGE_PROVIDERS.includes(source.presetProvider as ImageProvider)) invalid();
  if (source.parseImageMarkers !== undefined && typeof source.parseImageMarkers !== 'boolean') invalid();
  if (source.hideImageContext !== undefined && typeof source.hideImageContext !== 'boolean') invalid();
  const head = entries(source.head);
  const tail = entries(source.tail);
  const all = [...head, ...tail];
  if (all.length > MAX_PRESET_ENTRIES || new Set(all.map(entry => entry.id)).size !== all.length) invalid();
  const legacyLayers = stringList(source.enabledLayers, 100);
  const enabledLayers = source.promptOrder === undefined ? [...new Set([...legacyLayers, ...builtinLayerIds])] : legacyLayers;
  const promptOrder = source.promptOrder === undefined
    ? createPromptOrder(head, tail, enabledLayers)
    : stringList(source.promptOrder, MAX_PRESET_ENTRIES + 101);
  const promptKeys = new Set(all.map(entry => `prompt:${entry.id}`));
  const orderKeys = new Set(promptOrder);
  if (promptOrder.filter(key => key === 'input').length !== 1
    || [...promptKeys].some(key => !orderKeys.has(key))
    || enabledLayers.some(id => !orderKeys.has(`layer:${id}`))
    || promptOrder.some(key => key !== 'input' && !promptKeys.has(key) && !/^layer:[a-z0-9][a-z0-9._-]{0,127}$/i.test(key))) invalid();
  if (source.worldbookSource !== undefined && source.worldbookSource !== 'uploads') invalid();
  // Native Tavern selections from the previous version must never match an uploaded book by accident.
  const books = source.worldbookSource === 'uploads' ? source.worldbooks ?? [] : [];
  if (!Array.isArray(books) || books.length > 100) invalid();
  const worldbooks = books.map(raw => {
    const book = record(raw);
    const name = text(book.name, 512);
    if (!name.trim()) invalid();
    return { name, entries: stringList(book.entries, 10_000) };
  });
  if (new Set(worldbooks.map(book => book.name)).size !== worldbooks.length) invalid();
  return normalizeSizeProtocolEntries<ModelSettings>({
    presetProvider: (source.presetProvider as ImageProvider | undefined) ?? 'novelai',
    ...parseApiFields(source),
    head, tail,
    enabledLayers, promptOrder, worldbookSource: 'uploads', worldbooks,
    presetName: source.presetName === undefined ? '' : text(source.presetName, 256),
    parseImageMarkers: source.parseImageMarkers === undefined ? true : source.parseImageMarkers,
    hideImageContext: source.hideImageContext === undefined ? true : source.hideImageContext,
  });
}

/** Validate the connection + reply-parameter fields shared by a full model config and a saved profile. */
function parseApiFields(source: Record<string, unknown>): ModelEndpoint {
  if (source.mode !== 'tavern' && source.mode !== 'custom') invalid();
  if (source.transport !== 'nonstream' && source.transport !== 'stream' && source.transport !== 'compatible' && source.transport !== 'toolcall') invalid();
  if (source.thinkingMode !== undefined && !MODEL_THINKING_MODES.includes(source.thinkingMode as ModelThinkingMode)) invalid();
  if (source.jsonOutput !== undefined && typeof source.jsonOutput !== 'boolean') invalid();
  return {
    mode: source.mode, url: text(source.url, 8192), key: text(source.key, 16_384),
    model: text(source.model, 512), models: stringList(source.models, 10_000),
    // 0 leaves the length of the answer to the provider.
    maxTokens: number(source.maxTokens, 0, 65_536, true), temperature: number(source.temperature, 0, 2),
    transport: source.transport,
    thinkingMode: (source.thinkingMode as ModelThinkingMode | undefined) ?? 'default',
    jsonOutput: source.jsonOutput === true,
  };
}

function validateModelApiProfile(value: unknown): ModelApiProfile {
  const source = record(value);
  const id = text(source.id, 128);
  if (!id.trim()) invalid();
  const name = text(source.name, 256);
  return { id, name, ...parseApiFields(source) };
}

function apiProfileList(value: unknown): ModelApiProfile[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 200) invalid();
  const items = value.map(validateModelApiProfile);
  if (new Set(items.map(item => item.id)).size !== items.length) invalid();
  return items;
}

function selectedApiId(value: unknown, items: ModelApiProfile[]): string {
  if (value === undefined) return '';
  const id = text(value, 128);
  if (id && !items.some(item => item.id === id)) invalid();
  return id;
}

function sameModelEndpoint(a: ModelEndpoint, b: ModelEndpoint): boolean {
  return a.mode === b.mode && a.url === b.url && a.model === b.model;
}

/** Project a full shared config down to the reusable connection profile fields. */
export function modelEndpointOf(shared: ModelSharedSettings): ModelEndpoint {
  const { mode, url, key, model, models, maxTokens, temperature, transport } = shared;
  return structuredClone({ mode, url, key, model, models, maxTokens, temperature, transport,
    thinkingMode: shared.thinkingMode ?? 'default', jsonOutput: shared.jsonOutput ?? false });
}

export function modelPresetSettings(settings: ModelSettings): ModelPresetSettings {
  const { head, tail, enabledLayers, presetName, promptOrder, worldbookSource, worldbooks } = settings;
  return structuredClone({ head, tail, enabledLayers, presetName, promptOrder, worldbookSource, worldbooks });
}

export function modelSharedSettings(settings: ModelSettings): ModelSharedSettings {
  const { mode, url, key, model, models, maxTokens, temperature, transport, parseImageMarkers, hideImageContext } = settings;
  const { thinkingMode, jsonOutput } = settings;
  return structuredClone({ mode, url, key, model, models, maxTokens, temperature, transport,
    thinkingMode: thinkingMode ?? 'default', jsonOutput: jsonOutput ?? false, parseImageMarkers, hideImageContext });
}

function defaultAllModelSettings(): AllModelSettings {
  return {
    version: 2,
    api: modelSharedSettings(defaultModelSettings()),
    apiProfiles: [],
    activeApiId: '',
    presets: Object.fromEntries(IMAGE_PROVIDERS.map(provider => [provider, modelPresetSettings(defaultModelSettings(provider))])) as Record<ImageProvider, ModelPresetSettings>,
  };
}

export function validateAllModelSettings(value: unknown): AllModelSettings {
  const source = record(value);
  if (source.version === undefined) {
    // Every pre-provider record belongs to the original NovelAI preset.
    const legacy = validateModelSettings(source);
    return { ...defaultAllModelSettings(), api: modelSharedSettings(legacy), presets: {
      ...defaultAllModelSettings().presets, novelai: modelPresetSettings(legacy),
    } };
  }
  if (source.version !== 2) invalid();
  const api = record(source.api), presets = record(source.presets);
  const parsed = {} as Record<ImageProvider, ModelPresetSettings>;
  let shared: ModelSharedSettings | null = null;
  for (const provider of IMAGE_PROVIDERS) {
    const value = validateModelSettings({ ...record(presets[provider]), ...api, presetProvider: provider });
    parsed[provider] = modelPresetSettings(value);
    shared ??= modelSharedSettings(value);
  }
  const apiProfiles = apiProfileList(source.apiProfiles);
  return { version: 2, api: shared!, apiProfiles, activeApiId: selectedApiId(source.activeApiId, apiProfiles), presets: parsed };
}

const settingsStorage = createSettingsStorage<AllModelSettings>({
  localKey: storageKey, hostKey: 'model-settings-v1', label: '模型配置',
  defaults: defaultAllModelSettings, validate: validateAllModelSettings,
  stripKeys(value) { value.api.key = ''; value.apiProfiles.forEach(profile => { profile.key = ''; }); return value; },
  restoreKeys(value, local) {
    value.api.key = value.api.mode === local.api.mode && value.api.url === local.api.url ? local.api.key : '';
    for (const profile of value.apiProfiles) {
      const saved = local.apiProfiles.find(item => item.id === profile.id && sameModelEndpoint(item, profile));
      profile.key = saved?.key ?? '';
    }
    return value;
  },
  changed() { window.dispatchEvent(new Event('witch-paintbox:model-settings-changed')); },
});

export function loadAllModelSettings(): AllModelSettings { return settingsStorage.load(); }
export function saveAllModelSettings(value: unknown): Promise<void> { return settingsStorage.save(validateAllModelSettings(value)); }
export function loadModelSettings(provider: ImageProvider = loadImageSettings().provider): ModelSettings {
  return modelSettingsForProvider(loadAllModelSettings(), provider);
}

export function modelSettingsForProvider(value: AllModelSettings, provider: ImageProvider): ModelSettings {
  return validateModelSettings({ ...value.api, ...value.presets[provider], presetProvider: provider });
}
export function hasSavedModelSettings(): boolean { return settingsStorage.hasSaved(); }

/** A deleted book must disappear from the saved preset. */
export async function detachStoredWorldbook(name: string): Promise<void> {
  if (!hasSavedModelSettings()) return;
  await settingsStorage.update(settings => {
    for (const provider of IMAGE_PROVIDERS) {
      settings.presets[provider].worldbooks = settings.presets[provider].worldbooks.filter(book => book.name !== name);
    }
    return settings;
  });
}

export function saveModelSettings(settings: ModelSettings, profiles?: { apiProfiles: ModelApiProfile[]; activeApiId: string }): Promise<void> {
  const value = validateModelSettings(settings);
  return settingsStorage.update(current => ({
    ...current,
    version: 2,
    api: modelSharedSettings(value),
    presets: { ...current.presets, [value.presetProvider]: modelPresetSettings(value) },
    ...(profiles ? { apiProfiles: profiles.apiProfiles, activeApiId: profiles.activeApiId } : {}),
  }));
}

let pendingImageSizeModeSaves = 0;

export function isImageSizeModeSaving(): boolean { return pendingImageSizeModeSaves > 0; }

/** Persist only protocol enablement, so changing image size mode never saves unrelated drafts. */
export async function saveImageSizeMode(provider: ImageProvider, mode: ImageSizeSelection, expected?: Pick<ModelSettings, 'head' | 'tail'>): Promise<void> {
  const snapshot = expected ? structuredClone(expected) : undefined;
  pendingImageSizeModeSaves++;
  window.dispatchEvent(new Event('witch-paintbox:image-size-mode-saving'));
  try {
    await settingsStorage.update(current => {
      const preset = current.presets[provider];
      if (snapshot && !sameSizeProtocolEntries(preset, snapshot)) {
        throw new Error('画幅协议有未保存或已变更的内容，请先保存预设配置。');
      }
      return {
        ...current,
        presets: { ...current.presets, [provider]: mode === null ? applyImageSizeMode(preset, null) : selectImageSizeMode(preset, mode) },
      };
    });
    window.dispatchEvent(new CustomEvent('witch-paintbox:image-size-mode-changed', { detail: { provider, mode } }));
  } finally {
    pendingImageSizeModeSaves--;
    window.dispatchEvent(new Event('witch-paintbox:image-size-mode-saving'));
  }
}
