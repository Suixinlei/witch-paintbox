import type { PluginStorage } from "../risuai";

/**
 * 同步 localStorage 适配器。
 * NDE 引擎按酒馆习惯同步读写 localStorage；Risu 的 pluginStorage 是异步 RPC。
 * 启动时预载全部键到内存，写入走内存 + 防抖落盘（write-behind）。
 */
export class SyncStorage {
  private cache = new Map<string, string>();
  private pending = new Map<string, string | null>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flushing: Promise<void> = Promise.resolve();
  private secretBackend: PluginStorage | null = null;

  constructor(
    private backend: PluginStorage,
    private debounceMs = 400,
    /** 这些键只落设备级存储，不进随存档同步的 pluginStorage（API 密钥）。 */
    private secretKeys: Set<string> = new Set(),
  ) {}

  attachSecretBackend(backend: PluginStorage): void {
    this.secretBackend = backend;
  }

  private backendFor(key: string): PluginStorage {
    return this.secretKeys.has(key) && this.secretBackend
      ? this.secretBackend
      : this.backend;
  }

  async preload(): Promise<void> {
    const keys = await this.backend.keys();
    for (const key of keys) {
      const value = await this.backend.getItem(key);
      if (typeof value === "string") this.cache.set(key, value);
      else if (value !== null && value !== undefined)
        this.cache.set(key, JSON.stringify(value));
    }
    if (this.secretBackend) {
      for (const key of await this.secretBackend.keys()) {
        const value = await this.secretBackend.getItem(key);
        if (typeof value === "string") this.cache.set(key, value);
        else if (value !== null && value !== undefined)
          this.cache.set(key, JSON.stringify(value));
      }
    }
  }

  getItem(key: string): string | null {
    return this.cache.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.cache.set(key, String(value));
    this.pending.set(key, String(value));
    this.schedule();
  }

  removeItem(key: string): void {
    this.cache.delete(key);
    this.pending.set(key, null);
    this.schedule();
  }

  get length(): number {
    return this.cache.size;
  }

  key(index: number): string | null {
    return [...this.cache.keys()][index] ?? null;
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.debounceMs);
  }

  /** 立即把挂起的写入落盘（关页/切聊天前调用）。 */
  flush(): Promise<void> {
    const batch = [...this.pending.entries()];
    this.pending.clear();
    this.flushing = this.flushing.then(async () => {
      for (const [key, value] of batch) {
        const backend = this.backendFor(key);
        if (value === null) await backend.removeItem(key);
        else await backend.setItem(key, value);
      }
    });
    return this.flushing;
  }
}

/** 把适配器伪装成 window.localStorage（沙箱 iframe 里原生 localStorage 不可用）。 */
export function shadowLocalStorage(storage: SyncStorage): void {
  try {
    Object.defineProperty(window, "localStorage", {
      value: storage,
      configurable: true,
      writable: false,
    });
  } catch {
    // 影子失败时引擎会退回 extensionSettings 副本，功能不受影响。
  }
}