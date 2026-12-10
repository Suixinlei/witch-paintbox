import type { RisuLore } from "../risuai";

/** 引擎 normalizeWorldbookEntries 认得的酒馆式词条。 */
export interface StWorldbookEntry {
  uid: number;
  key: string[];
  keysecondary: string[];
  comment: string;
  content: string;
  constant: boolean;
  selective: boolean;
  enabled: boolean;
  order: number;
  position: number;
  disable: boolean;
  excludeRecursion: boolean;
  preventRecursion: boolean;
}

function splitKeys(raw: string): string[] {
  return String(raw ?? "")
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean);
}

/**
 * Risu loreBook → 酒馆词条。
 * - folder 条目跳过；constant 模式或 alwaysActive → constant
 * - useRegex 的键包成 /pattern/ 形式（引擎 matchesWorldbookKey 支持）
 * - 大小写不敏感时补 i 标志
 */
export function mapLoreEntries(entries: RisuLore[]): StWorldbookEntry[] {
  const out: StWorldbookEntry[] = [];
  let uid = 0;
  for (const entry of entries ?? []) {
    if (!entry || entry.mode === "folder") continue;
    const content = String(entry.content ?? "");
    if (!content.trim()) continue;
    const caseSensitive = entry.extentions?.risu_case_sensitive === true;
    let keys = splitKeys(entry.key);
    if (entry.useRegex) {
      keys = keys.map((key) => `/${key}/${caseSensitive ? "" : "i"}`);
    }
    out.push({
      uid: uid++,
      key: keys,
      keysecondary: splitKeys(entry.secondkey),
      comment: String(entry.comment ?? ""),
      content,
      constant: entry.mode === "constant" || entry.alwaysActive === true,
      selective: entry.selective === true,
      enabled: true,
      order: entry.insertorder ?? 100,
      position: 0,
      disable: false,
      excludeRecursion: false,
      preventRecursion: false,
    });
  }
  return out;
}