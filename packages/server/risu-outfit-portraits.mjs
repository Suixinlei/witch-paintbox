import { readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { risuCardId } from './risu.mjs';

/** The pictures a character was drawn in besides outfits, in display order. */
const BODY_SHOTS = { front: '裸体正面', side: '裸体侧面', genitals: '下体' };

/** The newest usable archived picture of each outfit, and the newest of each body shot. Nothing is drawn here. */
export async function archivedPortraits(root, cardId, anchor, thumbnail) {
  const empty = { outfits: [], shots: [] };
  if (!root || !risuCardId(anchor.id)) return empty;
  const outfitIds = new Map(anchor.outfits.map(({ id }) => [id, id]));
  if (anchor.selectedOutfitId.startsWith('shared:')) {
    outfitIds.set('shared-' + anchor.selectedOutfitId.slice('shared:'.length), anchor.selectedOutfitId);
  }
  const archive = await realpath(root).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!archive) return empty;
  const directory = join(archive, cardId, anchor.id);
  let entries;
  try {
    if (await realpath(directory) !== directory) return empty;
    const index = join(directory, 'index.json');
    if (await realpath(index) !== index) return empty;
    entries = JSON.parse(await readFile(index, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return empty;
    throw error;
  }
  if (!Array.isArray(entries)) return empty;

  // A missing or damaged file yields nothing, so an older usable picture still can.
  async function picture(entry) {
    const type = /\.(png|jpe?g|webp)$/i.exec(entry.file)?.[1].toLowerCase();
    const candidate = resolve(root, cardId, anchor.id, entry.file);
    if (!type || !candidate.startsWith(resolve(root, cardId, anchor.id) + sep)) return;
    try {
      const file = await realpath(candidate);
      if (!file.startsWith(directory + sep)) return;
      const buffer = await readFile(file);
      return (await thumbnail(`data:image/${type === 'jpg' ? 'jpeg' : type};base64,${buffer.toString('base64')}`)).webp;
    } catch {
      // A deleted or damaged file should not hide older usable previews.
    }
  }
  const usable = entry => typeof entry.file === 'string' && (isAbsolute(entry.file) || basename(entry.file) === entry.file);

  const outfits = new Map();
  const shots = new Map();
  const newestFirst = entries.slice().reverse();
  // Prefer the most recent front view, with a side view as a fallback.
  for (const sideView of [false, true]) {
    for (const entry of newestFirst) {
      if (entry?.shot !== 'outfit' || (entry.view === '服装侧面') !== sideView) continue;
      const id = outfitIds.get(entry.outfitId);
      if (!id || outfits.has(id) || !usable(entry)) continue;
      const webp = await picture(entry);
      if (webp) outfits.set(id, webp);
    }
  }
  for (const entry of newestFirst) {
    if (!entry || !Object.hasOwn(BODY_SHOTS, entry.shot) || shots.has(entry.shot) || !usable(entry)) continue;
    const webp = await picture(entry);
    if (webp) shots.set(entry.shot, { shot: entry.shot, label: typeof entry.view === 'string' && entry.view ? entry.view : BODY_SHOTS[entry.shot], webp });
  }
  return {
    outfits: [...outfits].map(([id, webp]) => ({ id, webp })),
    shots: Object.keys(BODY_SHOTS).flatMap(shot => shots.get(shot) ?? []),
  };
}
