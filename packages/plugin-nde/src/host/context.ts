import type {
  ChatOutputListenerArg,
  RisuApi,
  RisuCharacter,
  RisuChat,
} from "../risuai";
import type { MvuBridge } from "./mvu";
import type { SyncStorage } from "./storage";
import { mapLoreEntries, type StWorldbookEntry } from "./worldbook";

/** 引擎读到的酒馆式消息。 */
export interface StMessage {
  is_user: boolean;
  is_system: boolean;
  mes: string;
  swipe_id: number;
  variables?: Record<string, unknown>;
}

/** 引擎 getSTContext() 拿到的对象（同步可读，字段由 shim 维护）。 */
export interface StContext {
  chat: StMessage[];
  chatId: string;
  getCurrentChatId(): string;
  name1: string;
  name2: string;
  characterId: number;
  characters: {
    name: string;
    description: string;
    personality: string;
    scenario: string;
  }[];
  chatMetadata: Record<string, unknown>;
  extensionSettings: Record<string, unknown>;
  saveMetadata(): void;
  saveMetadataDebounced(): void;
  saveSettings(): void;
  saveSettingsDebounced(): void;
}

const META_PREFIX = "nde-risu/meta/";
const SETTINGS_KEY = "nde-risu/extension-settings";
const CHAR_BOOK_PREFIX = "char::";
const CHAT_BOOK_PREFIX = "chat::";

export interface RefreshResult {
  switched: boolean;
  deleted: boolean;
  chatId: string;
}

/**
 * Risu → 酒馆上下文 shim。
 * 楼层 = Risu 消息数组索引（disabled/isComment 映射为 is_system，引擎收割时跳过，
 * 但索引保持对齐，MVU 楼层与检查点回滚因此不用换算）。
 */
export class ContextShim {
  readonly ctx: StContext;
  private char: RisuCharacter | null = null;
  private chat: RisuChat | null = null;
  private characterIndex = -1;
  private chatIndex = -1;
  private prevChatId = "";
  private prevMessageCount = 0;
  private metadataChatId = "";

  constructor(
    private api: RisuApi,
    private storage: SyncStorage,
    private mvu: MvuBridge,
  ) {
    const shim = this;
    this.ctx = {
      chat: [],
      chatId: "",
      getCurrentChatId: () => shim.ctx.chatId,
      name1: "Player",
      name2: "UnknownChar",
      characterId: 0,
      characters: [],
      chatMetadata: {},
      extensionSettings: this.loadJson(SETTINGS_KEY) ?? {},
      saveMetadata: () => shim.persistMetadata(),
      saveMetadataDebounced: () => shim.persistMetadata(),
      saveSettings: () => shim.persistSettings(),
      saveSettingsDebounced: () => shim.persistSettings(),
    };
  }

  private loadJson(key: string): Record<string, unknown> | null {
    const raw = this.storage.getItem(key);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === "object"
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  private persistMetadata(): void {
    if (!this.metadataChatId) return;
    this.storage.setItem(
      META_PREFIX + this.metadataChatId,
      JSON.stringify(this.ctx.chatMetadata),
    );
  }

  private persistSettings(): void {
    // 服务端备份副本脱敏：API 密钥与自定义鉴权头只留设备级存储，不进存档。
    const clone = JSON.parse(JSON.stringify(this.ctx.extensionSettings)) as {
      nde_v5_ecology?: {
        apiSettings?: {
          brain?: Record<string, unknown>;
          sync?: Record<string, unknown>;
        };
      };
    };
    const apiSettings = clone.nde_v5_ecology?.apiSettings;
    if (apiSettings) {
      for (const channel of [apiSettings.brain, apiSettings.sync]) {
        if (channel) {
          channel.apiKey = "";
          channel.customHeaders = "";
        }
      }
    }
    this.storage.setItem(SETTINGS_KEY, JSON.stringify(clone));
  }

  /** 切聊天时换 metadata 对象（引擎把生态板全量写在 chatMetadata 里）。 */
  private switchMetadata(chatId: string): void {
    if (this.metadataChatId === chatId) return;
    this.persistMetadata();
    this.metadataChatId = chatId;
    this.ctx.chatMetadata = this.loadJson(META_PREFIX + chatId) ?? {};
  }

  /** 用事件快照或现拉的数据刷新上下文；返回是否切了聊天/删了消息。 */
  async refresh(snapshot?: ChatOutputListenerArg): Promise<RefreshResult> {
    let char: RisuCharacter | null;
    let chat: RisuChat | null;
    let characterIndex: number;
    let chatIndex: number;
    if (snapshot) {
      char = snapshot.char;
      chat = snapshot.chat;
      characterIndex = snapshot.characterIndex;
      chatIndex = snapshot.chatIndex;
    } else {
      characterIndex = await this.api.getCurrentCharacterIndex();
      chatIndex = await this.api.getCurrentChatIndex();
      char = await this.api.getCharacter();
      chat = await this.api.getChatFromIndex(characterIndex, chatIndex);
    }
    if (!char || !chat) {
      return { switched: false, deleted: false, chatId: this.ctx.chatId };
    }
    const chatId =
      chat.id && chat.id.trim()
        ? chat.id
        : `chat-${characterIndex}-${chatIndex}`;
    const switched = chatId !== this.prevChatId;
    const deleted =
      !switched &&
      this.prevMessageCount > 0 &&
      chat.message.length < this.prevMessageCount;
    this.char = char;
    this.chat = chat;
    this.characterIndex = characterIndex;
    this.chatIndex = chatIndex;
    this.prevChatId = chatId;
    this.prevMessageCount = chat.message.length;

    this.switchMetadata(chatId);
    this.ctx.chatId = chatId;
    this.ctx.name2 = char.name || "UnknownChar";
    this.ctx.name1 = this.latestUserName(chat);
    this.ctx.characters = [
      {
        name: char.name,
        description: char.desc ?? "",
        personality: "",
        scenario: "",
      },
    ];
    this.ctx.chat = this.mapMessages(chat);
    return { switched, deleted, chatId };
  }

  private latestUserName(chat: RisuChat): string {
    for (let i = chat.message.length - 1; i >= 0; i--) {
      const message = chat.message[i];
      if (message?.role === "user" && message.name?.trim())
        return message.name.trim();
    }
    return "Player";
  }

  private mapMessages(chat: RisuChat): StMessage[] {
    const mvu = this.mvu.snapshot();
    return chat.message.map((message, index) => {
      const mapped: StMessage = {
        is_user: message.role === "user",
        is_system:
          message.disabled === true ||
          message.disabled === "allBefore" ||
          message.isComment === true,
        mes: message.data ?? "",
        swipe_id: 0,
      };
      if (mvu && mvu.floor === index) mapped.variables = mvu.state;
      return mapped;
    });
  }

  charBookName(): { primary: string; additional: string[] } | null {
    if (!this.char?.globalLore?.length) return null;
    return { primary: CHAR_BOOK_PREFIX + this.char.chaId, additional: [] };
  }

  chatBookName(): string {
    if (!this.chat?.localLore?.length || !this.ctx.chatId) return "";
    return CHAT_BOOK_PREFIX + this.ctx.chatId;
  }

  async getWorldbook(name: string): Promise<StWorldbookEntry[]> {
    const clean = String(name ?? "").trim();
    if (clean.startsWith(CHAR_BOOK_PREFIX) && this.char)
      return mapLoreEntries(this.char.globalLore ?? []);
    if (clean.startsWith(CHAT_BOOK_PREFIX) && this.chat)
      return mapLoreEntries(this.chat.localLore ?? []);
    return [];
  }

  indices(): { characterIndex: number; chatIndex: number } {
    return {
      characterIndex: this.characterIndex,
      chatIndex: this.chatIndex,
    };
  }

  /** 主聊天请求判定：最终 messages 里能找到最近一条用户/助手消息的尾部。 */
  looksLikeMainChat(messages: { content: string }[]): boolean {
    if (!this.chat) return false;
    const recent = this.chat.message
      .filter((m) => !m.disabled && !m.isComment && (m.data ?? "").trim())
      .slice(-2);
    if (recent.length === 0) return false;
    return recent.some((message) => {
      const tail = (message.data ?? "").trim().slice(-120);
      return (
        tail.length >= 24 &&
        messages.some((m) => (m.content ?? "").includes(tail))
      );
    });
  }
}