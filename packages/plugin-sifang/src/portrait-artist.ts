import type { ArtistPreset, ImageSettings } from './image-settings.js';

/**
 * The artist words a character portrait takes. The service illustrates a Risu card with the preset bound to that card
 * and falls back to the global words when the card is unbound or the preset is gone; 生成角色图 follows the same rule.
 */
export function portraitArtist(settings: ImageSettings, presetId: string | undefined): ArtistPreset | null {
  return presetId ? settings.artists.find(item => item.id === presetId) ?? null : null;
}

/** The line under 生成角色图 that says which words the next portrait uses. */
export function portraitArtistHint(settings: ImageSettings, presetId: string | undefined): string {
  const artist = portraitArtist(settings, presetId);
  const words = artist ? `画师词用本卡绑定的「${artist.name}」`
    : presetId ? '画师词沿用全局（本卡绑定的预设已不存在）' : '画师词沿用全局';
  return `生图参数沿用生图 API 的设置，${words}，生成后点击“保存角色”保留。`;
}
