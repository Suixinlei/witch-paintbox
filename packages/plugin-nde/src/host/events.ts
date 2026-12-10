/** 酒馆事件名常量（引擎按这些名字接线）。 */
export const TAVERN_EVENTS = {
  APP_READY: "app_ready",
  SETTINGS_UPDATED: "settings_updated",
  CHAT_CHANGED: "chat_id_changed",
  CHAT_CREATED: "chat_created",
  GENERATION_STARTED: "generation_started",
  MESSAGE_RECEIVED: "message_received",
  MESSAGE_SWIPED: "message_swiped",
  MESSAGE_DELETED: "message_deleted",
} as const;

type Handler = (...args: unknown[]) => unknown;

export interface EventBus {
  on(name: string, fn: Handler): void;
  off(name: string, fn: Handler): void;
  fire(name: string, ...args: unknown[]): Promise<void>;
}

export function createEventBus(): EventBus {
  const handlers = new Map<string, Set<Handler>>();
  return {
    on(name, fn) {
      let set = handlers.get(name);
      if (!set) {
        set = new Set();
        handlers.set(name, set);
      }
      set.add(fn);
    },
    off(name, fn) {
      handlers.get(name)?.delete(fn);
    },
    async fire(name, ...args) {
      const set = handlers.get(name);
      if (!set) return;
      for (const fn of [...set]) {
        try {
          await fn(...args);
        } catch (error) {
          console.error(`[nde] event ${name} handler failed`, error);
        }
      }
    },
  };
}