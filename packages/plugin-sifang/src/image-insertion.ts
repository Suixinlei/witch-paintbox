import { MAX_IMAGE_MARKERS, MAX_MARKER_TEXT_LENGTH, MAX_ORIGINAL_LENGTH, parseImageMarkers, type ImageMarker } from './image-markers.js';
import { imageTextRegions, textLines, type TextRegion } from './image-text-regions.js';
import { imageSizeMetadata, parseImageSize, type ImageSize } from './image-size.js';
import { withFault } from './pet-events.js';
import type { IllustrationItem } from './illustration-selection.js';

export interface ImageInsertionPoint { readonly id: string; readonly offset: number }
export interface ImageInsertionPlan {
  readonly original: string;
  readonly text: string;
  readonly points: readonly ImageInsertionPoint[];
}

function newline(text: string): string { return /\r\n|\r|\n/.exec(text)?.[0] ?? '\n'; }

interface NarrativeSpan { start: number; end: number }

export interface ImageSentenceSpan {
  readonly start: number;
  readonly end: number;
  readonly terminated: boolean;
  readonly hasProse: boolean;
}

/** Source offsets, not rendered lines. Opaque code, image blocks and HTML tokens stay whole. */
export function imageSentenceSpans(text: string, regions: readonly TextRegion[] = imageTextRegions(text)): ImageSentenceSpan[] {
  const spans: ImageSentenceSpan[] = [];
  const narrativeEdges = new Set(narrativeSpans(text, regions).flatMap(span => [span.start, span.end]));
  let start = 0;
  let at = 0;
  let regionIndex = 0;
  let hasProse = false;
  const append = (end: number, terminated: boolean) => {
    if (end > start) spans.push({ start, end, terminated, hasProse });
    start = end;
    hasProse = false;
  };
  while (at < text.length) {
    if (narrativeEdges.has(at) && at > start) append(at, false);
    while (regionIndex < regions.length && regions[regionIndex].end <= at) regionIndex++;
    const region = regions[regionIndex];
    if (region && region.start === at) { at = region.end; continue; }
    const character = text[at];
    if (/\r|\n/.test(character)) {
      at += character === '\r' && text[at + 1] === '\n' ? 2 : 1;
      append(at, false);
      continue;
    }
    // Periods within decimals, words and URLs are not sentence boundaries.
    const internalPeriod = character === '.' && /[a-z\d]/i.test(text[at - 1] ?? '')
      && /[a-z\d]/i.test(text[at + 1] ?? '');
    if (/[。！？.!?]/.test(character) && !internalPeriod) {
      let end = at + 1;
      while (end < text.length && /[。！？.!?]/.test(text[end])) end++;
      while (end < text.length && /["'”’」』》〉）)\]】]/.test(text[end])) end++;
      append(end, true);
      at = end;
      continue;
    }
    if (/\S/.test(character)) hasProse = true;
    at++;
  }
  append(text.length, false);
  return spans;
}

/** Locate <now_plot> / <gametxt> narrative bodies outside code and image regions. */
export function narrativeSpans(text: string, regions: readonly TextRegion[] = imageTextRegions(text)): NarrativeSpan[] {
  // HTML comments/scripts and code samples are opaque regions. Only standalone
  // tag regions can open/close a narrative body, including nested wrappers.
  const spans: NarrativeSpan[] = [];
  const stack: Array<{ tag: string; start: number }> = [];
  for (const region of regions) {
    if (region.kind !== 'html' || !region.closed) continue;
    const token = text.slice(region.start, region.end);
    const open = /^<(now_plot|gametxt)(?:\s[^<>]*)?>$/i.exec(token);
    if (open) { stack.push({ tag: open[1].toLowerCase(), start: region.end }); continue; }
    const close = /^<\/(now_plot|gametxt)\s*>$/i.exec(token);
    if (!close || !stack.length) continue;
    const current = stack.at(-1)!;
    if (current.tag !== close[1].toLowerCase()) { stack.length = 0; continue; }
    stack.pop();
    if (!stack.length && text.slice(current.start, region.start).trim()) {
      spans.push({ start: current.start, end: region.start });
    }
  }
  return spans;
}

export function createImageInsertionPlan(original: string, excludedTags: readonly string[] = []): ImageInsertionPlan {
  return insertionPlan(original, false, excludedTags);
}

/** Fine-grained positions are reserved for the manual picker; automatic placement stays line based. */
export function createSelectedImageInsertionPlan(original: string, excludedTags: readonly string[] = []): ImageInsertionPlan {
  return insertionPlan(original, true, excludedTags);
}

function insertionPlan(original: string, includeSentences: boolean, excludedTags: readonly string[]): ImageInsertionPlan {
  if (typeof original !== 'string' || original.length > MAX_ORIGINAL_LENGTH) throw withFault(new Error('正文过长或格式无效，无法建立插入位置。'), 'format');
  const regions = imageTextRegions(original, excludedTags);
  const spans = narrativeSpans(original, regions);
  const bounds: NarrativeSpan[] = spans.length ? spans : [{ start: 0, end: original.length }];
  const offsets = new Set<number>();
  let regionIndex = 0;
  for (const span of bounds) {
    for (const line of textLines(original.slice(span.start, span.end))) {
      if (!original.slice(span.start + line.start, span.start + line.contentEnd).trim()) continue;
      const offset = span.start + line.end;
      while (regionIndex < regions.length && (regions[regionIndex].end < offset
        || (regions[regionIndex].end === offset && regions[regionIndex].closed))) regionIndex++;
      const region = regions[regionIndex];
      if (region && region.start < offset && (offset < region.end || !region.closed)) continue;
      offsets.add(offset);
    }
  }
  if (includeSentences) {
    let boundIndex = 0;
    for (const sentence of imageSentenceSpans(original, regions)) {
      if (!sentence.terminated || !sentence.hasProse) continue;
      while (boundIndex < bounds.length && bounds[boundIndex].end < sentence.end) boundIndex++;
      const bound = bounds[boundIndex];
      if (bound && sentence.end > bound.start && sentence.end <= bound.end) offsets.add(sentence.end);
    }
  }
  const usedIds = new Set(Array.from(original.matchAll(/【插入点 (P\d+)】/g), match => match[1]));
  let nextId = 1;
  const points = [...offsets].sort((left, right) => left - right).map(offset => {
    let id: string;
    do { id = `P${String(nextId++).padStart(3, '0')}`; } while (usedIds.has(id));
    return Object.freeze({ id, offset });
  });
  return annotateInsertionPoints(original, points);
}

function annotateInsertionPoints(original: string, points: readonly ImageInsertionPoint[]): ImageInsertionPlan {
  const eol = newline(original);
  const pieces: string[] = [];
  let cursor = 0;
  let length = original.length;
  for (const point of points) {
    const separator = point.offset > 0 && /[\r\n]/.test(original[point.offset - 1]) ? '' : eol;
    const annotation = `${separator}【插入点 ${point.id}】${eol}`;
    length += annotation.length;
    if (length > MAX_MARKER_TEXT_LENGTH) throw withFault(new Error('正文可插入位置过多，标注后超过长度限制。'), 'format');
    pieces.push(original.slice(cursor, point.offset), annotation);
    cursor = point.offset;
  }
  pieces.push(original.slice(cursor));
  return Object.freeze({ original, text: pieces.join(''), points: Object.freeze(points) });
}

/** Keep the full source, annotating only the positions explicitly selected by the user. */
export function selectImageInsertionPoints(plan: ImageInsertionPlan, pointIds: readonly string[]): ImageInsertionPlan {
  const selected = new Set(pointIds);
  if (!selected.size) throw withFault(new Error('请至少选择一处插图位置。'), 'format');
  if (selected.size !== pointIds.length) throw withFault(new Error('同一个插图位置不能重复选择。'), 'format');
  const points = plan.points.filter(point => selected.has(point.id));
  if (points.length !== selected.size) throw withFault(new Error('所选插图位置已失效，请重新打开指定插图。'), 'format');
  return annotateInsertionPoints(plan.original, points);
}

interface Insertion { offset: number; content: string; markers: ImageMarker[] }

export interface InsertedImageMarker extends ImageMarker {
  /** Insertion offset in plan.original, before any new markers were added. */
  sourceOffset: number;
}

export interface ImageInsertionResult {
  text: string;
  added: InsertedImageMarker[];
  warnings: string[];
}

/** How a warnings entry begins when the plan was cut off and only the rows written whole are used. */
export const TRUNCATED_PLAN_NOTE = 'AI 的配图 JSON 没有写完（输出被截断），只用了写完整的前';

/** The rows a JSON array holds before it is cut off; undefined when the array closes or no row is whole. */
export function completeJsonRows(source: string): unknown[] | undefined {
  const start = source.indexOf('[');
  if (start < 0) return undefined;
  const rows: unknown[] = [];
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let opened = -1;
  for (let at = start; at < source.length; at++) {
    const character = source[at];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quoted = false;
      continue;
    }
    if (character === '"') { quoted = true; continue; }
    if (character === '[' || character === '{') {
      if (depth === 1 && opened < 0) opened = at;
      depth++;
      continue;
    }
    if (character !== ']' && character !== '}') continue;
    // The array closes: the fault is in what the model wrote, not in where it stopped.
    if (--depth === 0) return undefined;
    if (depth === 1 && opened >= 0) {
      try { rows.push(JSON.parse(source.slice(opened, at + 1))); }
      catch { return undefined; }
      opened = -1;
    }
  }
  return rows.length ? rows : undefined;
}

export function applyImageInsertions(plan: ImageInsertionPlan, response: string, requiredItems?: readonly IllustrationItem[], maxImages?: number): ImageInsertionResult {
  if (typeof response !== 'string' || response.length > MAX_MARKER_TEXT_LENGTH) throw withFault(new Error('AI 返回内容过长或格式无效。'), 'format');
  let source = response.trim();
  // Reasoning blocks are metadata, not part of the illustration JSON.
  while (/^<(think|thoughts|thinking|analysis)\b/i.test(source)) {
    const thought = /^<(think|thoughts|thinking|analysis)\b[^>]*>[\s\S]*?<\/\1\s*>/i.exec(source);
    if (!thought) break;
    source = source.slice(thought[0].length).trimStart();
  }
  const fence = /^```(?:json)?[ \t]*(?:\r\n|\r|\n)([\s\S]*?)(?:\r\n|\r|\n)```$/i.exec(source);
  if (fence) source = fence[1];
  let decoded: unknown;
  let truncated = false;
  try { decoded = JSON.parse(source); }
  catch {
    // Reasoning that runs into an output limit cuts the plan off; the rows written whole still place.
    decoded = completeJsonRows(source);
    if (!decoded) throw withFault(new Error('AI 未返回有效的配图 JSON，原文未修改。'), 'format');
    truncated = true;
  }
  if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)
    && Object.hasOwn(decoded, 'images')) decoded = (decoded as { images: unknown }).images;
  if (!Array.isArray(decoded)) throw withFault(new Error('配图 JSON 须为数组，或含 images 数组的对象。原文未修改。'), 'format');
  const warnings: string[] = [];
  if (truncated) warnings.push(`${TRUNCATED_PLAN_NOTE} ${decoded.length} 项。`);
  const existing = parseImageMarkers(plan.original);
  const limit = Math.min(maxImages ?? MAX_IMAGE_MARKERS, MAX_IMAGE_MARKERS - existing.length);
  let retained = 0;
  const positions = new Map(plan.points.map(point => [point.id, point.offset]));
  const groups = new Map<number, { summary: string; prompt: string; size?: ImageSize }[]>();
  const itemByPoint = new Map<string, number>();
  requiredItems?.forEach((item, index) => {
    if (!item.pointIds.length) throw withFault(new Error('指定插图清单存在空项，原文未修改。'), 'format');
    for (const id of item.pointIds) {
      if (!positions.has(id) || itemByPoint.has(id)) throw withFault(new Error('指定插图清单的位置无效或重叠，原文未修改。'), 'format');
      itemByPoint.set(id, index);
    }
  });
  const returnedItems = new Set<number>();
  for (const [index, row] of decoded.entries()) {
    if (retained >= limit) {
      warnings.push(`AI 返回的配图超过本次容量，已保留前 ${limit} 张有效配图。`);
      break;
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)
      || typeof row.at !== 'string' || typeof row.prompt !== 'string') {
      warnings.push(`第 ${index + 1} 项缺少插入位置或提示词，已跳过。`);
      continue;
    }
    const at = row.at.trim();
    const offset = positions.get(at);
    const itemIndex = itemByPoint.get(at);
    if (offset === undefined || (requiredItems && itemIndex === undefined)) {
      warnings.push(`第 ${index + 1} 项的插入点无效或未选择，已跳过。`);
      continue;
    }
    if (itemIndex !== undefined && returnedItems.has(itemIndex)) {
      warnings.push(`AI 为配图 ${itemIndex + 1} 返回了多条数据，已保留第一张有效配图。`);
      continue;
    }
    if (!row.prompt.trim() || /<\s*\/?\s*img\b/i.test(row.prompt)) {
      warnings.push(`第 ${index + 1} 项的提示词为空或嵌入图片标记，已跳过。`);
      continue;
    }
    const summary = (typeof row.summary === 'string' ? row.summary.replace(/[\[\]<>\r\n]+/g, ' ').trim() : '') || `配图 ${index + 1}`;
    const size = parseImageSize(row.size);
    if (Object.hasOwn(row, 'size') && !size) {
      warnings.push(`${row.at} 的画幅不在支持的七种尺寸中，将使用设置中的画幅。`);
    }
    const group = groups.get(offset) ?? [];
    if (group.some(item => item.prompt.trim() === row.prompt.trim())) {
      warnings.push(`${at} 的重复配图已跳过。`);
      continue;
    }
    group.push({ summary, prompt: row.prompt, ...(size ? { size } : {}) });
    groups.set(offset, group);
    retained++;
    if (itemIndex !== undefined) returnedItems.add(itemIndex);
  }
  if (requiredItems && returnedItems.size !== requiredItems.length) {
    const missing = requiredItems.flatMap((_, index) => returnedItems.has(index) ? [] : [index + 1]);
    warnings.push(`AI 遗漏了清单中的配图 ${missing.join('、')}，其余有效配图继续处理。`);
  }
  if (decoded.length && !retained) throw withFault(new Error(`AI 未返回可用的配图计划：${warnings.join(' ')}`), 'format');
  const eol = newline(plan.original);
  const insertions: Insertion[] = [];
  let totalLength = plan.original.length;
  for (const [offset, group] of groups) {
    const previousIsNewline = offset > 0 && /[\r\n]/.test(plan.original[offset - 1]);
    let content = previousIsNewline ? eol : eol + eol;
    const markers: ImageMarker[] = [];
    for (const item of group) {
      const metadata = item.size ? imageSizeMetadata(item.size) + eol : '';
      const raw = `<img>${eol}[${item.summary}]${eol}${metadata}${item.prompt}${eol}</img>`;
      markers.push({ start: content.length, end: content.length + raw.length, raw, summary: item.summary.trim(),
        prompt: item.prompt.trim(), ...(item.size ? { size: item.size } : {}) });
      content += raw + eol + eol;
    }
    totalLength += content.length;
    if (totalLength > MAX_MARKER_TEXT_LENGTH) throw withFault(new Error('插入后的正文超过长度限制，原文未修改。'), 'format');
    insertions.push({ offset, content, markers });
  }
  // Validate every row before constructing the new text; original slices are never rewritten.
  insertions.sort((a, b) => b.offset - a.offset);
  let text = plan.original;
  for (const insertion of insertions) text = text.slice(0, insertion.offset) + insertion.content + text.slice(insertion.offset);
  let shift = 0;
  const added: InsertedImageMarker[] = [];
  for (const insertion of [...insertions].reverse()) {
    for (const marker of insertion.markers) {
      added.push({
        ...marker, start: marker.start + insertion.offset + shift, end: marker.end + insertion.offset + shift,
        sourceOffset: insertion.offset,
      });
    }
    shift += insertion.content.length;
  }
  const parsed = new Map(parseImageMarkers(text).map(marker => [marker.start, marker]));
  if (added.some(marker => parsed.get(marker.start)?.raw !== marker.raw)) throw withFault(new Error('配图未能形成独立的完整标记，原文未修改。'), 'format');
  return { text, added, warnings };
}
