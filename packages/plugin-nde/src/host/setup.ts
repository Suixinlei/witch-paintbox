import type { RisuApi } from "../risuai";
import { ContextShim } from "./context";
import { createEventBus, TAVERN_EVENTS, type EventBus } from "./events";
import { createInjector, type Injector } from "./inject";
import { MvuBridge } from "./mvu";
import { SyncStorage, shadowLocalStorage } from "./storage";

export interface HostShim {
  storage: SyncStorage;
  events: EventBus;
  injector: Injector;
  context: ContextShim;
  mvu: MvuBridge;
}

/**
 * 在引擎自举之前把酒馆助手宿主 API 的全局替身装好。
 * 引擎 bootstrap 按 `typeof injectPrompts === "function" ? … : topW.…` 取宿主，
 * 这些 window 全局就是它认到的“酒馆助手”。
 */
export function installGlobals(api: RisuApi): HostShim {
  const storage = new SyncStorage(
    api.pluginStorage,
    400,
    new Set(["NDE_V5_LOCAL_API_SECRETS_DO_NOT_EXPORT"]),
  );
  const events = createEventBus();
  const injector = createInjector();
  const mvu = new MvuBridge(api);
  const context = new ContextShim(api, storage, mvu);

  shadowLocalStorage(storage);

  const globals: Record<string, unknown> = {
    SillyTavern: { getContext: () => context.ctx },
    injectPrompts: (prompts: unknown) =>
      injector.injectPrompts(prompts as never),
    uninjectPrompts: (ids: unknown) => injector.uninjectPrompts(ids as never),
    eventOn: (name: string, fn: (...args: unknown[]) => unknown) =>
      events.on(name, fn),
    eventOff: (name: string, fn: (...args: unknown[]) => unknown) =>
      events.off(name, fn),
    tavern_events: TAVERN_EVENTS,
    getButtonEvent: (label: string) => label,
    getCharWorldbookNames: () => context.charBookName(),
    getChatWorldbookName: () => context.chatBookName(),
    getGlobalWorldbookNames: () => [],
    getWorldbook: (name: string) => context.getWorldbook(name),
    // generateRaw（酒馆主连接兜底）与 EjsTemplate 不提供：
    // st_fallback 通道会明确报错，EJS 走引擎内置回退渲染器。
  };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(window, key, {
      value,
      configurable: true,
      writable: true,
    });
  }

  return { storage, events, injector, context, mvu };
}