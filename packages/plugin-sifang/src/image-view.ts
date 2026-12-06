import { isServiceEditor } from './service-client.js';
import { ARTIST_PREVIEW_COUNT, type ArtistPreset, type ImageSettings } from './image-settings.js';
import { NAI_MODELS, NAI_SAMPLERS, NAI_SCHEDULES, NAI_SIZE_PRESETS } from './novelai.js';
import { getHostStore } from './host-storage.js';
import { getSyncApiKeys } from './host-settings.js';

export interface ImageViewState {
  connectionName: string;
  artistName: string;
  connectionSaved: boolean;
  refreshing: boolean;
  /** Whether the 高级功能 drawer (vibe transfer) is open. */
  advancedOpen?: boolean;
}

function escape(value: string | number): string {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!);
}

function options(items: readonly { value: string; label: string }[], selected: string): string {
  return items.map(item => `<option value="${escape(item.value)}"${item.value === selected ? ' selected' : ''}>${escape(item.label)}</option>`).join('');
}

function numberField(name: string, label: string, value: number, min: number, max: number, step = 1, title = ''): string {
  return `<label class="config-field"${title ? ` title="${escape(title)}"` : ''}>
    <span>${label}</span><input type="number" data-parameter="${name}" value="${escape(value)}" min="${min}" max="${max}" step="${step}" required>
  </label>`;
}

function artistPreviews(preset: ArtistPreset, editable: boolean): string {
  const images = preset.previews ?? [];
  const label = editable ? '预览例图' : preset.name;
  return `<details class="artist-previews" data-artist-previews="${escape(preset.id)}">
    <summary>${escape(label)} · ${images.length} 张</summary>
    ${images.length ? `<div class="artist-preview-grid">${images.map((url, index) => `
      <div>
        <button class="artist-preview-tile" type="button" data-action="view-artist-preview" data-index="${index}" aria-label="放大${escape(preset.name)}第 ${index + 1} 张例图">
          <img src="${escape(url)}" loading="lazy" decoding="async" alt="${escape(preset.name)}例图 ${index + 1}">
        </button>
        ${editable ? `<button class="text-button" type="button" data-action="remove-artist-preview" data-index="${index}" aria-label="移除第 ${index + 1} 张例图">移除</button>` : ''}
      </div>`).join('')}</div>` : '<p class="config-status">此画师串暂无例图。</p>'}
    ${editable && images.length < ARTIST_PREVIEW_COUNT ? `<label class="config-field artist-preview-upload"><span>添加例图</span><input type="file" data-field="artistPreviews" accept="image/png,image/jpeg,image/webp" multiple></label>` : ''}
  </details>`;
}

export function imageSettingsView(settings: ImageSettings, state: ImageViewState): string {
  const { connection, parameters } = settings;
  const artist = settings.artists.find(item => item.id === settings.activeArtistId);
  const referenceOnly = settings.artists.filter(item => item.previewOnly);
  const serviceName = 'NAI';
  const sizePreset = NAI_SIZE_PRESETS.find(item => item.width === parameters.width && item.height === parameters.height)?.value ?? 'custom';
  return `<div class="image-settings">
    <section class="config-section" data-editor-page="image" aria-labelledby="connection-heading">
      <header class="section-heading"><span class="section-index" aria-hidden="true">01</span>
        <h2 class="section-title" id="connection-heading">密钥配置</h2><p class="section-description">选择绘图服务，保存可复用的连接。</p></header>
      <div class="connection-fields">
        <label class="config-field channel-field"><span>渠道</span>
          <select data-connection="channel">${options([{ value: 'official', label: '官方' }, { value: 'custom', label: '自定义' }], connection.channel)}</select>
        </label>
        <div data-custom-url${connection.channel === 'custom' ? '' : ' hidden'}>
          <label class="config-field"><span>服务 URL</span>
            <input type="url" data-connection="url" value="${escape(connection.url)}" placeholder="请输入 URL" maxlength="8192" autocomplete="off" spellcheck="false">
          </label>
          <div class="parameter-toggles"><label><input type="checkbox" data-connection="appendSuffix" aria-describedby="image-url-hint"${connection.appendSuffix ? ' checked' : ''}>自动拼接接口后缀</label></div>
          <p class="config-status" id="image-url-hint">开启后补齐 /ai/generate-image，已有后缀不重复添加；关闭后按填写的完整 URL 请求。</p>
        </div>
      </div>
      <div class="credential-line" data-saved="${state.connectionSaved}">
        <details class="connection-box">
          <summary>配置</summary>
          <div class="connection-drawer">
            <label class="config-field"><span>已存配置</span>
              <select data-field="connectionProfile"><option value="">新配置</option>${options(settings.connectionProfiles.map(item => ({ value: item.id, label: item.name })), settings.activeConnectionId)}</select>
            </label>
            <label class="config-field"><span>配置名称</span>
              <input type="text" data-field="connectionName" value="${escape(state.connectionName)}" maxlength="128" autocomplete="off">
            </label>
          </div>
        </details>
        <label class="key-field"><span>密钥</span><input type="password" data-connection="key" value="${escape(connection.key)}" maxlength="16384" autocomplete="off" spellcheck="false" autocapitalize="off"></label>
        <button type="button" class="text-button key-toggle" data-action="toggle-key" aria-pressed="false">显示</button>
        <button type="button" class="text-button" data-action="save-connection"${state.connectionSaved ? ' disabled' : ''}>保存</button>
      </div>
      <p class="config-status" data-connection-status role="status">${isServiceEditor() ? (state.connectionSaved ? '配置已保存。' : '点击保存后写入独立服务。') : getHostStore()
        ? `${state.connectionSaved ? '配置已保存到 TT 扩展数据。' : '点击保存后，配置会写入 TT 扩展数据。'}${getSyncApiKeys() ? '密钥参与同步。' : '密钥仅保存在本机。'}`
        : state.connectionSaved ? '已保存在当前浏览器。' : '点击保存后，密钥会保存在当前浏览器。'}</p>
    </section>

    <section class="config-section" data-editor-page="image" aria-labelledby="parameters-heading">
      <header class="section-heading"><span class="section-index" aria-hidden="true">02</span>
        <h2 class="section-title" id="parameters-heading">生图配置</h2><p class="section-description">选定模型，再调整画幅与采样。</p></header>
      <label class="config-field prominent-field"><span>生图模型</span><select data-parameter="model">${options(NAI_MODELS, parameters.model)}</select></label>
      <div class="parameter-group"><h3 class="subsection-title">画幅</h3>
        <div class="feature-tabs image-size-switch" aria-label="画幅选择方式">
          <button type="button" data-action="select-size-mode" data-size-mode="fixed" aria-pressed="true">固定画幅</button>
          <button type="button" data-action="select-size-mode" data-size-mode="ai" aria-pressed="false">AI 动态画幅</button>
        </div>
        <p class="config-status" data-size-mode-status role="status"></p>
        <div class="parameter-grid">
        <label class="config-field"><span data-size-selection-label>预设尺寸</span><select data-field="sizePreset">${options([...NAI_SIZE_PRESETS, { value: 'custom', label: '自定义' }], sizePreset)}</select></label>
        ${numberField('width', '宽度', parameters.width, 64, 4096, 64, '图片宽度，单位为像素，使用 64 的倍数。')}
        ${numberField('height', '高度', parameters.height, 64, 4096, 64, '图片高度，单位为像素，使用 64 的倍数。')}
      </div></div>
      <div class="parameter-group"><h3 class="subsection-title">采样</h3><div class="parameter-grid sampling-grid">
        ${numberField('steps', '步数', parameters.steps, 1, 50, 1, '生成时的采样步数。')}
        ${numberField('scale', '提示词引导强度', parameters.scale, 0, 100, 0.1, '控制生成结果遵循提示词的程度。')}
        <label class="config-field"><span>采样器</span><select data-parameter="sampler">${options(NAI_SAMPLERS, parameters.sampler)}</select></label>
        ${numberField('seed', '随机种子', parameters.seed, -1, 4294967295, 1, '填 -1 时每次使用新的随机种子。')}
      </div></div>
      <details class="advanced-parameters">
        <summary>更多参数</summary>
        <div class="parameter-grid">
          <label class="config-field"><span>噪声调度</span><select data-parameter="noiseSchedule">${options(NAI_SCHEDULES, parameters.noiseSchedule)}</select></label>
          ${numberField('cfgRescale', '引导重缩放', parameters.cfgRescale, 0, 1, 0.01, 'CFG Rescale，用于调整高引导强度带来的变化。')}
          <div class="parameter-toggles">
            <label><input type="checkbox" data-parameter="sm"${parameters.sm ? ' checked' : ''}>SMEA</label>
            <label><input type="checkbox" data-parameter="smDyn"${parameters.smDyn ? ' checked' : ''}>SMEA DYN</label>
          </div>
        </div>
      </details>
      <p class="config-status" data-settings-status role="status"></p>
    </section>

    <div class="advanced-features" data-editor-page="image" data-open="${Boolean(state.advancedOpen)}">
      <div class="advanced-toggle-line"><button type="button" class="advanced-toggle" data-action="toggle-advanced" aria-expanded="${Boolean(state.advancedOpen)}" aria-controls="witch-advanced-panel">
        <span>高级功能</span><span class="advanced-chevron" aria-hidden="true"></span></button></div>
      <section class="config-section advanced-panel" id="witch-advanced-panel" aria-labelledby="vibe-heading"${state.advancedOpen ? '' : ' hidden'}>
        <header class="section-heading"><span class="section-index" aria-hidden="true">✦</span>
          <h2 class="section-title" id="vibe-heading">氛围参考</h2><p class="section-description">上传参考图，让画风、色调和笔触向它靠拢（NAI Vibe Transfer）。</p></header>
        <div data-vibe-host></div>
      </section>
    </div>
    <section class="config-section" data-editor-page="artists" aria-labelledby="artist-heading">
      <header class="section-heading"><span class="section-index" aria-hidden="true">03</span>
        <h2 class="section-title" id="artist-heading">画师工坊</h2><p class="section-description">统一画风与排除内容，和每个场景的提示词一起使用。</p></header>
      <div class="artist-fields">
        <label class="config-field"><span>正面提示词</span><textarea data-field="positive" rows="3" maxlength="65536" spellcheck="false">${escape(settings.positive)}</textarea></label>
        <label class="config-field"><span>负面提示词</span><textarea data-field="negative" rows="3" maxlength="65536" spellcheck="false">${escape(settings.negative)}</textarea></label>
      </div>
      <div class="artist-presets">
        <label class="config-field"><span>画师配置</span><select data-field="artistPreset"><option value="">草稿</option>${options(settings.artists.filter(item => !item.previewOnly).map(item => ({ value: item.id, label: item.name })), settings.activeArtistId)}</select></label>
        <label class="config-field"><span>配置名称</span><input type="text" data-field="artistName" value="${escape(state.artistName)}" maxlength="128" autocomplete="off"></label>
      </div>
      <div class="artist-actions">
        <button type="button" class="text-button" data-action="save-artist">保存</button>
        <button type="button" class="text-button" data-action="update-artist"${settings.activeArtistId ? '' : ' disabled'}>更新</button>
        <button type="button" class="text-button" data-action="delete-artist"${settings.activeArtistId ? '' : ' disabled'}>删除</button>
      </div>
      ${artist ? artistPreviews(artist, true) : ''}
      ${referenceOnly.length ? `<section class="artist-references" aria-label="仅例图"><h3 class="subsection-title">仅例图</h3>${referenceOnly.map(item => artistPreviews(item, false)).join('')}</section>` : ''}
      <template data-artist-preview-template><dialog class="artist-preview-dialog" aria-label="画师串例图" data-artist-preview-dialog>
        <div class="artist-preview-dialog-actions"><button type="button" class="text-button" data-action="close-artist-preview" autofocus>关闭预览</button></div>
        <img alt="">
      </dialog></template>
      <p class="config-status" data-artist-status role="status"></p>
    </section>

    <section class="generation-area" data-editor-page="artists" aria-label="生成图片">
      <button type="button" class="generation-trigger" data-action="generate">
        <strong>点击生成图片</strong><span>使用当前配置连接 ${serviceName}</span>
      </button>
      <div data-output></div>
      <div class="generation-actions"><button type="button" class="text-button" data-action="cancel-generation" hidden>取消等待</button></div>
      <p class="config-status" data-generation-status role="status"></p>
    </section>
  </div>`;
}
