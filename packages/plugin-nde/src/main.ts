import { installGlobals } from "./host/setup";
import { makeFetchImpl } from "./host/fetch";
import { TAVERN_EVENTS } from "./host/events";
import type { NdeOrchestrator, OpenAIChat } from "./risuai";
// 引擎原样打包产物：副作用导入，在本模块体运行前完成求值（自举延迟 120ms）。
import "../vendor/nde-engine.js";

const shim = installGlobals(risuai);

/** 容器内的面板布局：隐藏边缘悬浮标，面板铺满居中。 */
const CONTAINER_CSS = `
#nde5-dock-btn { display: none !important; }
#nde5-panel-root {
  top: 12px !important;
  left: 50% !important;
  transform: translateX(-50%) !important;
  width: min(1080px, calc(100vw - 24px)) !important;
  height: calc(100vh - 24px) !important;
  max-height: calc(100vh - 24px) !important;
}
`;

async function waitForInstance(): Promise<NdeOrchestrator | null> {
  for (let i = 0; i < 100; i++) {
    const instance = window.__NDE_V5_INSTANCE__;
    if (instance?.orchestrator) return instance.orchestrator;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

async function boot(): Promise<void> {
  const orchestrator = await waitForInstance();
  if (!orchestrator) throw new Error("NDE 引擎未自举（5 秒超时）");

  // 密钥走设备级存储（不进存档），预载后重读 API 设置拿到本机密钥。
  shim.storage.attachSecretBackend(await risuai.getLocalPluginStorage());
  await shim.storage.preload();
  await shim.context.refresh();

  orchestrator.host.fetchImpl = makeFetchImpl(risuai);
  orchestrator.apiSettings = orchestrator.loadApiSettings();
  orchestrator.loadUiConfig();
  orchestrator.syncApiSettingsFromServer();
  orchestrator.ensureActiveChatSynced();

  // 面板关闭时连同宿主容器一起收起。
  const saveUiConfig = orchestrator.saveUiConfig.bind(orchestrator);
  orchestrator.saveUiConfig = (patch: Record<string, unknown>) => {
    saveUiConfig(patch);
    if (patch.panelOpen === false) void risuai.hideContainer();
  };

  const style = document.createElement("style");
  style.id = "nde-risu-container-css";
  style.textContent = CONTAINER_CSS;
  document.head.appendChild(style);

  // 主聊天请求：刷新上下文 → 通知引擎开卷/重编/重注入 → 插入台前罗盘。
  // type === 'model' 且包含最近聊天正文才算主聊天（memory/translate/emotion 等工具请求跳过）。
  await risuai.addRisuReplacer(
    "beforeRequest",
    async (messages: OpenAIChat[], type: string) => {
      if (type !== "model") return messages;
      const result = await shim.context.refresh();
      if (result.switched) await shim.events.fire(TAVERN_EVENTS.CHAT_CHANGED);
      if (!shim.context.looksLikeMainChat(messages)) return messages;
      await shim.events.fire(
        TAVERN_EVENTS.GENERATION_STARTED,
        "normal",
        {},
        false,
      );
      return shim.injector.apply(messages);
    },
  );

  // 每轮正文落库：巡场场记（引擎内部 450ms 防抖），MVU 异步跟进。
  await risuai.addRisuChatListener("output", (arg) => {
    void (async () => {
      const result = await shim.context.refresh(arg);
      if (result.switched) await shim.events.fire(TAVERN_EVENTS.CHAT_CHANGED);
      if (result.deleted) await shim.events.fire(TAVERN_EVENTS.MESSAGE_DELETED);
      void shim.mvu.update(arg);
      await shim.events.fire(TAVERN_EVENTS.MESSAGE_RECEIVED);
    })();
  });

  await risuai.registerButton(
    {
      name: "NDE",
      icon: "❄️",
      iconType: "html",
      location: "chat",
      id: "nde-open",
    },
    () => {
      void (async () => {
        await risuai.showContainer("fullscreen");
        await shim.events.fire("NDE");
      })();
    },
  );

  await shim.events.fire(TAVERN_EVENTS.APP_READY);
}

void boot().catch((error: unknown) => {
  console.error("nde-story-engine startup failed", error);
  void risuai.alert(
    "NDE 故事生态启动失败：" +
      (error instanceof Error ? error.message : String(error)),
  );
});