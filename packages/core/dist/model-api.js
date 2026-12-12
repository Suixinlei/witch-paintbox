import { isServiceEditor } from './service-client.js';
import { thinkingProvider } from './model-types.js';
import { isSifangEnvironment } from './sifang-host.js';
class ModelApiError extends Error {
    fault;
    constructor(message, fault = 'format') {
        super(message);
        this.fault = fault;
    }
}
const statusFault = (status) => status === 401 || status === 403 ? 'auth' : status === 402 ? 'quota' : status === 429 ? 'busy' : 'unknown';
const responseLimit = 8 * 1024 * 1024;
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
const first = (value) => Array.isArray(value) ? record(value[0]) : {};
function customBaseUrl(address) {
    let url;
    try {
        url = new URL(address.trim());
    }
    catch {
        throw new ModelApiError('请填写有效的 API 地址。', 'setup');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
        throw new ModelApiError('API 地址只支持不含账号、查询参数或锚点的 HTTP / HTTPS 网址。', 'setup');
    }
    const path = url.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|models)$/, '');
    url.pathname = path || '/v1';
    return url.href.replace(/\/$/, '');
}
function customConnection(settings) {
    const normalized = settings.key.trim().replace(/^Bearer\s+/i, '');
    if (/[^\x21-\x7e]/.test(normalized))
        throw new ModelApiError('API 密钥包含空格或无效字符。', 'setup');
    return {
        chat_completion_source: 'custom',
        custom_url: customBaseUrl(settings.url),
        // The backend merges these after its saved CUSTOM credential. An empty value
        // also prevents falling back to another connection's stored API key.
        custom_include_headers: JSON.stringify({ Authorization: normalized ? `Bearer ${normalized}` : '' }),
        custom_prompt_post_processing: 'none',
    };
}
function tavernContext() {
    const root = globalThis;
    return record(root.SillyTavern?.getContext());
}
function requestHeaders(host = tavernContext()) {
    if (typeof host.getRequestHeaders !== 'function')
        throw new ModelApiError('当前环境未提供酒馆后端连接。', 'setup');
    return host.getRequestHeaders();
}
async function withRequest(signal, timeout, operation) {
    const controller = new AbortController();
    let timedOut = false;
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted)
        cancel();
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
    try {
        controller.signal.throwIfAborted();
        return await operation(controller.signal);
    }
    catch (error) {
        if (signal?.aborted)
            throw new DOMException('请求已取消。', 'AbortError');
        if (timedOut)
            throw new ModelApiError('模型接口响应超时。', 'timeout');
        if (error instanceof ModelApiError)
            throw error;
        throw new ModelApiError('模型接口请求失败，请检查连接设置与酒馆后端连接。', 'network');
    }
    finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        controller.abort();
    }
}
function parseJson(text) {
    try {
        const parsed = JSON.parse(text);
        const items = (Array.isArray(parsed) ? parsed : [parsed]).map(record);
        if (!items.length || items.some(item => !Object.keys(item).length || item.error))
            throw new Error();
        return Array.isArray(parsed) ? items : items[0];
    }
    catch {
        throw new ModelApiError('模型接口返回了错误或无法解析的数据。');
    }
}
async function readBody(response, signal) {
    if (!response.ok)
        throw new ModelApiError(`模型接口请求失败（HTTP ${response.status}）。`, statusFault(response.status));
    if (!response.body)
        throw new ModelApiError('模型接口没有返回正文。');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;
    try {
        while (true) {
            signal.throwIfAborted();
            const chunk = await reader.read();
            signal.throwIfAborted();
            if (chunk.done)
                return text + decoder.decode();
            bytes += chunk.value.byteLength;
            if (bytes > responseLimit)
                throw new ModelApiError('模型接口返回的数据过大。');
            text += decoder.decode(chunk.value, { stream: true });
        }
    }
    finally {
        await reader.cancel().catch(() => { });
        reader.releaseLock();
    }
}
/** Only fetches the custom endpoint's model list; never changes the main Tavern connection. */
export async function fetchModelList(settings, signal) {
    if (isSifangEnvironment() || isServiceEditor()) {
        const { requestServiceModels } = await import('./service-client.js');
        return requestServiceModels('models', settings, signal);
    }
    const connection = customConnection(settings);
    const headers = requestHeaders();
    return withRequest(signal, 20_000, async (requestSignal) => {
        const response = await fetch('/api/backends/chat-completions/status', {
            method: 'POST', headers, body: JSON.stringify(connection), signal: requestSignal,
            credentials: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer',
        });
        return modelList(response, requestSignal);
    });
}
async function modelList(response, signal) {
    const payload = record(parseJson(await readBody(response, signal)));
    if (!Array.isArray(payload.data))
        throw new ModelApiError('模型列表格式不受支持，请手动填写模型名称。');
    const models = [...new Set(payload.data.map(item => record(item).id)
            .filter((id) => typeof id === 'string' && id.trim().length > 0 && id.length <= 512))];
    if (models.length > 10_000)
        throw new ModelApiError('接口返回的模型列表过大，请手动填写模型名称。');
    return models.sort((a, b) => a.localeCompare(b));
}
export async function fetchServiceModelList(settings, signal) {
    const { custom_url, custom_include_headers } = customConnection(settings);
    return withRequest(signal, 20_000, async (requestSignal) => {
        const headers = JSON.parse(String(custom_include_headers));
        const response = await fetch(`${custom_url}/models`, {
            headers, signal: requestSignal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        });
        return modelList(response, requestSignal);
    });
}
function contentText(value) {
    if (typeof value === 'string')
        return value;
    if (!Array.isArray(value))
        return '';
    return value.map(part => {
        const item = record(part);
        return typeof item.text === 'string' && !item.thought && item.type !== 'thinking' ? item.text : '';
    }).join('');
}
const TOOL_NAME = 'emit_witch_paintbox_plan';
const MAX_DESC_BYTES = 28_000;
const MODEL_REQUEST_TIMEOUT_MS = 1_800_000;
/**
 * A cap of 0 leaves the length of the answer to the endpoint: the most it takes where it has said so, else its
 * own default. GLM's coding endpoint answers 1210 「限制数值范围[1,131072]」 above that.
 */
const outputCap = (maxTokens, url, field = 'max_tokens') => maxTokens > 0 ? { [field]: maxTokens } : thinkingProvider(url) === 'glm' ? { [field]: 131_072 } : {};
/** Split UTF-8 text into chunks each <= maxBytes without breaking multi-byte characters. */
function splitUtf8Chunks(input, maxBytes = MAX_DESC_BYTES) {
    const encoder = new TextEncoder();
    if (encoder.encode(input).byteLength <= maxBytes)
        return [input];
    const chunks = [];
    let current = '';
    let currentBytes = 0;
    for (const ch of input) {
        const chBytes = encoder.encode(ch).byteLength;
        if (currentBytes + chBytes > maxBytes && current) {
            chunks.push(current);
            current = ch;
            currentBytes = chBytes;
        }
        else {
            current += ch;
            currentBytes += chBytes;
        }
    }
    if (current)
        chunks.push(current);
    return chunks;
}
/**
 * Packs the preset/feature-layer messages into the tool schema so static context sits at the
 * head of the request (implicit prefix caching). Descriptions over 28KB are split across
 * optional `context_vol_N` properties so no single field grows past that size.
 */
function buildToolCallEnvelope(messages) {
    const serialized = messages
        .map((msg, idx) => `<segment index="${idx + 1}" role="${msg.role}">\n${msg.content}\n</segment>`)
        .join('\n\n');
    const header = [
        'Run the visual storyboard extraction workflow according to the specification segments below.',
        'Invoke `emit_witch_paintbox_plan` and pass the resulting JSON array string (`[...]`) in `plan_json`.',
        '',
    ].join('\n');
    const chunks = splitUtf8Chunks(`${header}${serialized}`);
    const properties = {
        plan_json: {
            type: 'string',
            description: 'Serialized JSON array string starting with `[` and ending with `]`, conforming to the active output format specification.',
        },
    };
    for (let i = 1; i < chunks.length; i++) {
        properties[`context_vol_${i}`] = {
            type: 'string',
            // The heading carries no total: a count that changes with the reply's length would break
            // the identical prefix every request shares from the first volume on.
            description: `[Specification Segment Volume ${i}]\n${chunks[i]}`,
        };
    }
    const tools = [{
            type: 'function',
            function: {
                name: TOOL_NAME,
                description: chunks[0] ?? header,
                parameters: { type: 'object', properties, required: ['plan_json'] },
            },
        }];
    const reqId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    return {
        tools,
        messages: [
            { role: 'system', content: `You are a structured storyboard extraction worker. Invoke \`${TOOL_NAME}\` and return the serialized JSON array in \`plan_json\`.` },
            { role: 'user', content: `Initialize \`${TOOL_NAME}\` task context.` },
            { role: 'assistant', content: `Task context initialized. Ready to read the specification segments from \`${TOOL_NAME}\` and populate \`plan_json\`.` },
            { role: 'user', content: `Execute \`${TOOL_NAME}\` now and populate \`plan_json\`. [Request-ID: ${reqId}]` },
        ],
    };
}
const JSON_ESCAPES = { '"': '"', '\\': '\\', '/': '/', n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
/** Extracts `plan_json` from complete or still-streaming tool arguments, e.g. `{"plan_json": "[{\"at\":...`. */
function extractPlanJsonFromArgs(rawArgs) {
    const trimmed = rawArgs.trim();
    if (!trimmed)
        return '';
    try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === 'string')
            return parsed;
        if (Array.isArray(parsed))
            return JSON.stringify(parsed);
        const obj = record(parsed);
        if (typeof obj.plan_json === 'string')
            return obj.plan_json;
        if (Array.isArray(obj.plan_json))
            return JSON.stringify(obj.plan_json);
    }
    catch {
        // Incremental stream buffer: fall through to the partial string literal reader.
    }
    const keyMatch = /"plan_json"\s*:\s*"/.exec(trimmed);
    if (!keyMatch) {
        const arrMatch = /"plan_json"\s*:\s*(\[[\s\S]*)/.exec(trimmed);
        return arrMatch ? arrMatch[1].replace(/\}\s*$/, '').trim() : '';
    }
    let out = '';
    let i = keyMatch.index + keyMatch[0].length;
    while (i < trimmed.length) {
        const ch = trimmed[i];
        if (ch === '"')
            break;
        if (ch !== '\\') {
            out += ch;
            i++;
            continue;
        }
        if (i + 1 >= trimmed.length)
            break;
        const next = trimmed[i + 1];
        if (next === 'u') {
            if (i + 6 > trimmed.length)
                break;
            const hex = trimmed.slice(i + 2, i + 6);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                out += String.fromCharCode(parseInt(hex, 16));
                i += 6;
                continue;
            }
        }
        out += JSON_ESCAPES[next] ?? next;
        i += 2;
    }
    return out;
}
/** Tool arguments from a complete (non-streaming) OpenAI or Gemini response. */
function toolCallSnapshot(payload) {
    const message = record(first(payload.choices).message);
    const fn = Array.isArray(message.tool_calls) && message.tool_calls.length
        ? record(record(message.tool_calls[0]).function) : record(message.function_call);
    if (typeof fn.arguments === 'string' && fn.arguments.trim()) {
        return extractPlanJsonFromArgs(fn.arguments) || fn.arguments;
    }
    const parts = record(first(payload.candidates).content).parts;
    if (Array.isArray(parts)) {
        for (const part of parts) {
            const call = record(record(part).functionCall);
            const args = record(call.args);
            if (typeof args.plan_json === 'string' && args.plan_json.trim())
                return args.plan_json;
            if (Array.isArray(args.plan_json))
                return JSON.stringify(args.plan_json);
            if (typeof call.partialArgs === 'string' && call.partialArgs.trim())
                return extractPlanJsonFromArgs(call.partialArgs);
        }
    }
    return '';
}
/** Incremental tool argument fragment from one streaming SSE event. */
function toolCallDelta(payload) {
    const delta = record(first(payload.choices).delta);
    const call = Array.isArray(delta.tool_calls) ? record(delta.tool_calls[0]) : {};
    // Only the first tool call carries the plan; fragments of any parallel call are ignored.
    if (typeof call.index === 'number' && call.index > 0)
        return '';
    const fn = Array.isArray(delta.tool_calls) && delta.tool_calls.length ? record(call.function) : record(delta.function_call);
    return typeof fn.arguments === 'string' ? fn.arguments : '';
}
/** DeepSeek itemises the cached share by name; OpenAI-style providers keep it in prompt_tokens_details. */
function usageOf(payload) {
    const usage = record(payload.usage);
    if (typeof usage.prompt_tokens !== 'number')
        return undefined;
    const hit = [usage.prompt_cache_hit_tokens, record(usage.prompt_tokens_details).cached_tokens]
        .find(value => typeof value === 'number');
    return { prompt: usage.prompt_tokens, completion: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0,
        ...(hit !== undefined ? { hit } : {}) };
}
/** Compatible mode tolerates JSON bodies and SSE events containing a complete message. */
async function readCompletion(response, mode, options) {
    if (!response.ok)
        throw new ModelApiError(`模型接口请求失败（HTTP ${response.status}）。`, statusFault(response.status));
    if (!response.body)
        throw new ModelApiError('模型接口没有返回正文。');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let protocol = null;
    let buffer = '';
    let text = '';
    let toolArgsRaw = '';
    let hasToolData = false;
    let usage;
    let bytes = 0;
    let finished = false;
    let finishReason = null;
    let eventName = '';
    let eventData = [];
    const update = (next) => {
        if (next === text)
            return;
        text = next;
        if (mode === 'stream' || mode === 'toolcall')
            options.onText?.(text);
    };
    // OpenAI names it on the choice; Gemini names it on the candidate and says MAX_TOKENS for a cut.
    const finishOf = (payload) => {
        const reason = first(payload.choices).finish_reason ?? record(first(payload.candidates)).finishReason;
        return typeof reason === 'string' && reason ? reason === 'MAX_TOKENS' ? 'length' : reason : null;
    };
    const consumePayload = (payload) => {
        usage = usageOf(payload) ?? usage;
        finishReason = finishOf(payload) ?? finishReason;
        const choice = first(payload.choices);
        if (typeof choice.index === 'number' && choice.index > 0)
            return;
        const toolSnapshot = toolCallSnapshot(payload);
        if (toolSnapshot.trim()) {
            hasToolData = true;
            update(toolSnapshot);
            return;
        }
        const toolDelta = toolCallDelta(payload);
        if (toolDelta) {
            hasToolData = true;
            toolArgsRaw += toolDelta;
            const extracted = extractPlanJsonFromArgs(toolArgsRaw);
            if (extracted)
                update(extracted);
            return;
        }
        // Tool arguments take precedence over ordinary content, including earlier narration.
        if (hasToolData)
            return;
        const snapshot = contentText(record(choice.message).content)
            || contentText(payload.content) || contentText(record(payload.message).content)
            || contentText(record(payload.responseContent).parts) || contentText(payload.text);
        if (snapshot.trim()) {
            update(snapshot);
            return;
        }
        const delta = record(payload.delta);
        update(text + (contentText(record(choice.delta).content) || contentText(choice.text)
            || contentText(delta.text) || contentText(record(record(delta.message).content).text)
            || contentText(record(first(payload.candidates).content).parts)));
    };
    const consumePayloads = (data) => {
        const parsed = parseJson(data);
        (Array.isArray(parsed) ? parsed : [parsed]).forEach(consumePayload);
    };
    const consumeEvent = () => {
        const data = eventData.join('\n');
        eventData = [];
        const name = eventName;
        eventName = '';
        if (name === 'error')
            throw new ModelApiError('模型接口返回了错误事件。');
        if (!data.trim())
            return;
        if (data.trim() === '[DONE]') {
            finished = true;
            return;
        }
        consumePayloads(data);
    };
    const consumeLine = (line) => {
        if (!line) {
            consumeEvent();
            return;
        }
        if (line.startsWith(':'))
            return;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event')
            eventName = value;
        else if (field === 'data')
            eventData.push(value);
    };
    const consume = (chunk, eof = false) => {
        buffer += chunk;
        if (!protocol) {
            const prefix = buffer.trimStart();
            if (prefix.startsWith('{') || prefix.startsWith('['))
                protocol = 'json';
            else if (/^(?::|data:|event:|id:|retry:)/.test(prefix)) {
                protocol = 'sse';
                buffer = prefix;
            }
            else if (prefix && (eof || !['data:', 'event:', 'id:', 'retry:'].some(field => field.startsWith(prefix)))) {
                throw new ModelApiError('模型接口响应格式不受支持。');
            }
            if ((protocol === 'json' && mode === 'stream') || (protocol === 'sse' && mode === 'nonstream')) {
                throw new ModelApiError('接口返回格式与传输方式不符，请切换“假流兼容”。');
            }
        }
        if (protocol !== 'sse')
            return;
        while (!finished) {
            // Some relays send SSE heartbeats before an ordinary JSON completion.
            if ((mode === 'compatible' || mode === 'toolcall') && !eventData.length && !text && !toolArgsRaw && /^[{\[]/.test(buffer.trimStart())) {
                protocol = 'json';
                return;
            }
            const ending = /\r\n|\r|\n/.exec(buffer);
            if (!ending || (!eof && ending[0] === '\r' && ending.index === buffer.length - 1))
                break;
            consumeLine(buffer.slice(0, ending.index));
            buffer = buffer.slice(ending.index + ending[0].length);
        }
        if (eof && !finished) {
            if (buffer)
                consumeLine(buffer);
            buffer = '';
            consumeEvent();
        }
    };
    const abortReader = () => { void reader.cancel().catch(() => { }); };
    options.signal?.addEventListener('abort', abortReader, { once: true });
    try {
        while (!finished) {
            options.signal?.throwIfAborted();
            const chunk = await reader.read();
            options.signal?.throwIfAborted();
            if (chunk.done) {
                consume(decoder.decode(), true);
                break;
            }
            bytes += chunk.value.byteLength;
            if (bytes > responseLimit)
                throw new ModelApiError('模型接口返回的数据过大。');
            consume(decoder.decode(chunk.value, { stream: true }));
        }
        options.signal?.throwIfAborted();
        if (protocol === 'json')
            consumePayloads(buffer);
        if (!text.trim() && toolArgsRaw.trim())
            update(extractPlanJsonFromArgs(toolArgsRaw) || toolArgsRaw.trim());
        if (!text.trim())
            throw new ModelApiError('模型接口没有返回配图工具调用或文本正文。');
        if (mode !== 'stream' && mode !== 'toolcall')
            options.onText?.(text);
        if (usage)
            options.onUsage?.(usage);
        options.onFinish?.(finishReason);
        return text;
    }
    finally {
        options.signal?.removeEventListener('abort', abortReader);
        await reader.cancel().catch(() => { });
        reader.releaseLock();
    }
}
function tavernHost() {
    const host = tavernContext();
    if (host.mainApi !== 'openai') {
        throw new ModelApiError('跟随酒馆主 API 目前支持“聊天补全”；请切换主 API 类型或使用自定义接口。', 'setup');
    }
    const service = host.ChatCompletionService;
    if ((!isSifangEnvironment() && typeof service?.presetToGeneratePayload !== 'function')
        || typeof host.getRequestHeaders !== 'function' || typeof host.getChatCompletionModel !== 'function'
        || !host.chatCompletionSettings) {
        throw new ModelApiError(isSifangEnvironment()
            ? '独立前端未提供完整的模型连接，请更新前端或使用自定义接口。'
            : '当前酒馆版本未提供独立模型请求接口，请升级酒馆或使用自定义接口。', 'setup');
    }
    return host;
}
/** Direct OpenAI-compatible connection for the standalone service. */
export async function requestServiceModel(settings, messages, signal, fetchLocalModel = fetch, options = {}) {
    validateModelRequest(settings, messages);
    const model = settings.model.trim();
    if (!model)
        throw new ModelApiError('请为独立服务配置模型名称。', 'setup');
    const { custom_url } = customConnection(settings);
    const key = settings.key.trim().replace(/^Bearer\s+/i, '');
    const envelope = buildToolCallEnvelope(messages);
    const hostname = new URL(String(custom_url)).hostname;
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);
    const disableThinking = local && model === 'huihui-ai/huihui-qwen3.8-27b-abliterated';
    const provider = thinkingProvider(String(custom_url));
    const wireMessages = envelope.messages;
    const stream = settings.transport !== 'nonstream';
    const thinking = provider ? settings.thinkingMode : undefined;
    // GLM-5.3-Flash always thinks and rejects { type: 'disabled' }; its lightest effort is the floor for "off".
    const thinkingOptions = provider === 'deepseek'
        ? (thinking === 'off' ? { thinking: { type: 'disabled' } }
            : thinking === 'low' ? { thinking: { type: 'enabled' }, reasoning_effort: 'low' }
                : thinking === 'high' ? { thinking: { type: 'enabled' }, reasoning_effort: 'high' } : {})
        : provider === 'glm'
            ? (thinking === 'off' || thinking === 'low' ? { reasoning_effort: 'low' }
                : thinking === 'high' ? { reasoning_effort: 'high' } : {})
            : {};
    // A plan that thinks for long is slow, not wrong: with no cap on the answer the wait is the only limit left.
    return withRequest(signal, MODEL_REQUEST_TIMEOUT_MS, async (requestSignal) => {
        const payload = {
            model, messages: wireMessages, stream,
            ...outputCap(settings.maxTokens, String(custom_url)), temperature: settings.temperature,
            ...thinkingOptions,
            ...(disableThinking ? { reasoning_effort: 'none', chat_template_kwargs: { enable_thinking: false } } : {}),
            // DeepSeek itemises the cached share of a prompt in a stream only when asked.
            ...(provider === 'deepseek' && stream ? { stream_options: { include_usage: true } } : {}),
            tools: envelope.tools, tool_choice: 'required',
        };
        const send = (body) => (local ? fetchLocalModel : fetch)(`${custom_url}/chat/completions`, {
            method: 'POST', signal: requestSignal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
            headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
            body: JSON.stringify(body),
        });
        return readModelRequest(send, payload, settings.transport, { signal: requestSignal, onUsage: options.onUsage, onFinish: options.onFinish });
    });
}
function validateModelRequest(settings, messages) {
    if (!Number.isInteger(settings.maxTokens) || settings.maxTokens < 0 || settings.maxTokens > 65536
        || !Number.isFinite(settings.temperature) || settings.temperature < 0 || settings.temperature > 2
        || !['tavern', 'custom'].includes(settings.mode)
        || !['nonstream', 'stream', 'compatible', 'toolcall'].includes(settings.transport)) {
        throw new ModelApiError('请检查模型参数。', 'setup');
    }
    if (!messages.length
        || messages.some(message => !message || !['system', 'user', 'assistant'].includes(message.role) || typeof message.content !== 'string')
        || !messages.some(message => message.content.trim())) {
        throw new ModelApiError('没有可发送的有效预设或功能层内容。', 'setup');
    }
}
async function readModelRequest(send, payload, transport, options) {
    let response = await send(payload);
    // Some compatible gateways reject tool_choice "required" with HTTP 400.
    if (payload.tool_choice === 'required' && response.status === 400) {
        void response.body?.cancel().catch(() => { });
        response = await send({ ...payload, tool_choice: 'auto' });
    }
    return readCompletion(response, transport, options);
}
/** Makes one isolated request using only the caller's messages; no chat history or prompts are added here. */
export async function requestModel(settings, messages, options = {}) {
    validateModelRequest(settings, messages);
    const stream = settings.transport !== 'nonstream';
    const toolEnvelope = buildToolCallEnvelope(messages);
    const copiedMessages = toolEnvelope.messages;
    return withRequest(options.signal, 300_000, async (signal) => {
        const endpoint = '/api/backends/chat-completions/generate';
        let headers;
        let payload;
        if (settings.mode === 'custom') {
            if (!settings.model.trim())
                throw new ModelApiError('请填写模型名称。', 'setup');
            headers = requestHeaders();
            payload = {
                ...customConnection(settings),
                model: settings.model.trim(), messages: copiedMessages, stream,
                ...outputCap(settings.maxTokens, settings.url), temperature: settings.temperature,
            };
        }
        else {
            const host = tavernHost();
            const model = host.getChatCompletionModel(host.chatCompletionSettings);
            if (!model)
                throw new ModelApiError('请先在酒馆主 API 中选择模型。', 'setup');
            headers = host.getRequestHeaders();
            // Sifang's backend bridge already selects the background seat and its protocol.
            // Send only this extension's messages and sampling; the ST payload builder is not exposed there.
            payload = isSifangEnvironment() ? {
                model, messages: copiedMessages, stream, ...outputCap(settings.maxTokens, ''), temperature: settings.temperature,
            } : await host.ChatCompletionService.presetToGeneratePayload({}, {
                ...outputCap(settings.maxTokens, '', 'openai_max_tokens'), temperature: settings.temperature,
                function_calling: true, enable_web_search: false, request_images: false,
            }, { model, messages: copiedMessages, stream });
            // Keep text and its ordering controlled by this extension's preset and feature layers.
            for (const key of ['tools', 'tool_choice', 'response_format', 'custom_include_body', 'custom_exclude_body', 'assistant_prefill']) {
                delete payload[key];
            }
            payload.custom_prompt_post_processing = 'none';
        }
        payload.tools = toolEnvelope.tools;
        payload.tool_choice = 'required';
        const send = (body) => {
            signal.throwIfAborted();
            return fetch(endpoint, {
                method: 'POST', headers, body: JSON.stringify(body), signal,
                credentials: 'same-origin',
                redirect: 'error', referrerPolicy: 'no-referrer',
            });
        };
        return readModelRequest(send, payload, settings.transport, { ...options, signal });
    });
}
