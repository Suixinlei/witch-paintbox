/**
 * RisuAI 插件宿主 API（apiV3）的最小子集声明。
 * 完整定义见 risu/src/ts/plugins/apiV3/risuai.d.ts；这里只声明本插件用到的部分。
 */

export interface OpenAIChat {
  role: "system" | "user" | "assistant" | "function";
  content: string;
  name?: string;
}

export interface RisuMessage {
  role: "user" | "char";
  data: string;
  chatId?: string;
  time?: number;
  name?: string;
  disabled?: false | true | "allBefore";
  isComment?: boolean;
}

export interface RisuLore {
  key: string;
  secondkey: string;
  insertorder: number;
  comment: string;
  content: string;
  mode: "multiple" | "constant" | "normal" | "child" | "folder";
  alwaysActive: boolean;
  selective: boolean;
  extentions?: { risu_case_sensitive: boolean };
  useRegex?: boolean;
  folder?: string;
  id?: string;
}

export interface RisuChat {
  id?: string;
  name: string;
  message: RisuMessage[];
  localLore: RisuLore[];
  scriptstate?: { [key: string]: string | number | boolean };
}

export interface RisuCharacter {
  chaId: string;
  name: string;
  desc: string;
  notes?: string;
  firstMessage: string;
  globalLore: RisuLore[];
  chats: RisuChat[];
  chatPage: number;
}

export interface ChatOutputListenerArg {
  char: RisuCharacter;
  chat: RisuChat;
  characterIndex: number;
  chatIndex: number;
  messageIndex: number;
}

export interface PluginStorage {
  getItem(key: string): Promise<unknown>;
  setItem(key: string, value: unknown): Promise<void>;
  removeItem(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

export interface NativeFetchOptions extends RequestInit {
  networkRoute?: string;
  logFetch?: boolean;
  requestTimeoutMs?: number;
  retainResult?: boolean;
}

export interface ChannelMessage {
  request: string;
  state?: Record<string, unknown>;
  settled?: boolean;
  error?: string;
}

export interface RisuApi {
  pluginStorage: PluginStorage;
  getLocalPluginStorage(): Promise<PluginStorage>;
  getCharacter(): Promise<RisuCharacter>;
  getChatFromIndex(
    characterIndex: number,
    chatIndex: number,
  ): Promise<RisuChat | null>;
  getCurrentCharacterIndex(): Promise<number>;
  getCurrentChatIndex(): Promise<number>;
  nativeFetch(url: string, options?: NativeFetchOptions): Promise<Response>;
  addRisuReplacer(
    type: "beforeRequest",
    func: (
      messages: OpenAIChat[],
      type: string,
    ) => OpenAIChat[] | Promise<OpenAIChat[]>,
  ): Promise<void>;
  addRisuChatListener(
    mode: "output",
    func: (arg: ChatOutputListenerArg) => void | Promise<void>,
  ): Promise<void>;
  registerButton(
    arg: {
      name: string;
      icon: string;
      iconType: "html" | "img" | "none";
      location?: "action" | "chat" | "hamburger";
      id?: string;
    },
    callback: () => void,
  ): Promise<{ id: string }>;
  showContainer(mode: "fullscreen"): Promise<void>;
  hideContainer(): Promise<void>;
  alert(message: string): Promise<void>;
  postPluginChannelMessage?(
    name: string,
    channel: string,
    data: unknown,
  ): Promise<void>;
  addPluginChannelListener?(
    channel: string,
    listener: (
      v: ChannelMessage,
      meta: { sender: string },
    ) => void,
  ): Promise<void>;
}

declare global {
  const risuai: RisuApi;
  interface Window {
    __NDE_V5_INSTANCE__?: {
      orchestrator: NdeOrchestrator;
      ui: unknown;
      destroy: () => void;
    };
    __NDE_V5_DISABLE_AUTOBOOT__?: boolean;
  }
}

/** 引擎编排器的可触碰面（只声明 shim 需要读写的成员）。 */
export interface NdeOrchestrator {
  host: { fetchImpl?: typeof fetch; topWindow?: Window };
  state: unknown;
  apiSettings: unknown;
  loadApiSettings(): unknown;
  loadUiConfig(): void;
  syncApiSettingsFromServer(): boolean;
  ensureActiveChatSynced(): boolean;
  saveUiConfig(patch: Record<string, unknown>): void;
  destroy(): void;
}