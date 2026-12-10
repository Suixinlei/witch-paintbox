# plugin-nde 开发约定

NDE V5.2.0「故事生态引擎」的 Risu 独立插件移植。引擎本体（`vendor/nde-engine.js`）是酒馆助手脚本的原样打包产物，**不改一行**；Risu 适配全部集中在 `src/host/` 的宿主 shim 与 `src/main.ts` 的装配层。升级 NDE 时直接替换 vendor 文件并重跑测试。

## 结构

- `vendor/nde-engine.js`：NDE 引擎原样产物（状态机/提示词/双模型通道/面板 UI）。
- `src/host/`：酒馆助手 API → Risu apiV3 的替身。
  - `setup.ts` 在引擎自举前装好 window 全局（SillyTavern.getContext / injectPrompts / eventOn / tavern_events / getWorldbook 等），引擎按它原有的宿主解析逻辑认到这些替身。
  - `context.ts` 把 Risu 聊天映射成酒馆式 ctx（楼层 = 消息索引，disabled/isComment → is_system）；chatMetadata 与 extensionSettings 按聊天/全局分别落在 pluginStorage。
  - `storage.ts` 同步 localStorage 适配器（预载 + write-behind），影子到 window.localStorage。
  - `inject.ts` injectPrompts → beforeRequest 末端插入（depth 0 = 末尾）。
  - `worldbook.ts` Risu loreBook → 酒馆词条（folder 跳过、constant/alwaysActive → 常驻、useRegex 包 /pattern/）。
  - `mvu.ts` 经 variable_panel 插件通道读楼层结算状态（与 plugin-risu 同协议），读不到引擎按无 MVU 处理。
  - `fetch.ts` 引擎 fetchImpl → nativeFetch；POST 走 retainResult（刷新不丢、重试不重提）。
- `src/main.ts`：装配。beforeRequest 只在 `type === 'model'` 且 messages 含最近聊天正文尾部时触发引擎（memory/translate/emotion 等工具请求跳过）；output listener 触发场记；registerButton「NDE」开 fullscreen 容器，面板关闭连带 hideContainer。

## 已知边界（第一期）

- 酒馆主连接兜底（st_fallback）与 EjsTemplate 不提供：前者在设置里选了会明确报错，后者走引擎内置回退渲染器。
- swipe 事件没有酒馆式对应物：回退/删消息靠楼层快照与 generation_started 的回滚检查兜底。
- 外部记忆桥（柏宝书/ACU/MemoGraph）在 Risu 侧无对应物，引擎自动得空；MVU 走变量插件通道。
- 面板在插件 fullscreen 容器内渲染（CSS 覆盖居中铺满、隐藏边缘悬浮标），不是聊天页悬浮球。

## 命令

```bash
pnpm check        # tsc --noEmit
pnpm test         # vitest（happy-dom）：shim 单测 + 真实引擎冒烟全链路
pnpm build        # 检查 + Vite IIFE 产物 dist/plugin.js
pnpm deploy       # 检查 + 测试 + 复制分发到 risu/plugins/nde-story-engine
node --experimental-strip-types scripts/install-local.ts --risu-root /mnt/d/Projects/risu            # 只读预览
node --experimental-strip-types scripts/install-local.ts --risu-root /mnt/d/Projects/risu --apply --page-closed   # 备份并写入存档
node --experimental-strip-types scripts/install-local.ts --risu-root /mnt/d/Projects/risu --rollback '<backup目录>' --page-closed
```

安装脚本与 plugin-risu 的 update-local.ts 同一套块校验：非目标块逐字节比对、其余插件逐字不动、写前备份（`risu/.local/plugin-updates/<时间戳>/`）、写后复读。新装按宿主 importPlugin 的条目结构新增（enabled: true、allowedIPC 从 banner 解析）；回滚新装 = 移除条目。

## 规则

- 引擎产物不手改；适配层改动必须过 `pnpm check && pnpm test`。
- 冒烟测试用假 risuai + 假 LLM 通道跑真实引擎：开卷、注入无底牌、场记核销、keep_blank 让戏。改 shim 后必须全绿。
- 写入真实存档前按 risu-plugin-update 的关页规则：预览随时可做，--apply 前确认页面已关；用户说「写入/关了」即刻执行，不重复检查。
- 不修改真实 save、模型配置、密钥来验证重构；验收不发送聊天、不调用模型。