import { describe, expect, it } from "vitest";
import { mapLoreEntries } from "../src/host/worldbook";
import { createInjector } from "../src/host/inject";
import { SyncStorage } from "../src/host/storage";
import { ContextShim } from "../src/host/context";
import { MvuBridge } from "../src/host/mvu";
import type { PluginStorage, RisuApi, RisuLore } from "../src/risuai";

function memoryStorage(): PluginStorage & { dump: Map<string, unknown> } {
  const dump = new Map<string, unknown>();
  return {
    dump,
    getItem: async (key) => dump.get(key) ?? null,
    setItem: async (key, value) => {
      dump.set(key, value);
    },
    removeItem: async (key) => {
      dump.delete(key);
    },
    keys: async () => [...dump.keys()],
  };
}

function lore(partial: Partial<RisuLore>): RisuLore {
  return {
    key: "",
    secondkey: "",
    insertorder: 100,
    comment: "",
    content: "",
    mode: "normal",
    alwaysActive: false,
    selective: false,
    ...partial,
  };
}

describe("mapLoreEntries", () => {
  it("跳过 folder 与空内容，constant/alwaysActive 映射为常驻", () => {
    const entries = mapLoreEntries([
      lore({ mode: "folder", comment: "文件夹", key: "\uf000folder:x" }),
      lore({ comment: "空条目", content: "  " }),
      lore({ comment: "常驻", content: "常驻正文", mode: "constant" }),
      lore({ comment: "常开", content: "常开正文", alwaysActive: true }),
      lore({ comment: "普通", content: "普通正文", key: "海伦,转学" }),
    ]);
    expect(entries.map((e) => e.comment)).toEqual(["常驻", "常开", "普通"]);
    expect(entries[0].constant).toBe(true);
    expect(entries[1].constant).toBe(true);
    expect(entries[2].constant).toBe(false);
    expect(entries[2].key).toEqual(["海伦", "转学"]);
  });

  it("useRegex 的键包成 /pattern/，大小写不敏感补 i", () => {
    const entries = mapLoreEntries([
      lore({ comment: "正则", content: "正文", key: "海伦|helena", useRegex: true }),
      lore({
        comment: "敏感",
        content: "正文",
        key: "Helena",
        useRegex: true,
        extentions: { risu_case_sensitive: true },
      }),
    ]);
    expect(entries[0].key).toEqual(["/海伦|helena/i"]);
    expect(entries[1].key).toEqual(["/Helena/"]);
  });
});

describe("injector", () => {
  it("depth 0 插末尾，depth 1 插最后一条之前，空内容即撤下", () => {
    const injector = createInjector();
    const messages = [
      { role: "system" as const, content: "预设" },
      { role: "user" as const, content: "你好" },
    ];
    injector.injectPrompts([
      { id: "d0", position: "in_chat", depth: 0, role: "system", content: "罗盘" },
    ]);
    const out = injector.apply(messages);
    expect(out.map((m) => m.content)).toEqual(["预设", "你好", "罗盘"]);
    injector.injectPrompts([
      { id: "d1", position: "in_chat", depth: 1, role: "user", content: "深度1" },
    ]);
    const out2 = injector.apply(messages);
    expect(out2.map((m) => m.content)).toEqual(["预设", "你好", "深度1", "罗盘"]);
    injector.injectPrompts([
      { id: "d0", position: "in_chat", depth: 0, role: "system", content: "" },
    ]);
    expect(injector.apply(messages).map((m) => m.content)).toEqual([
      "预设",
      "深度1",
      "你好",
    ]);
    injector.uninjectPrompts(["d1"]);
    expect(injector.activeIds()).toEqual([]);
  });
});

describe("SyncStorage", () => {
  it("预载后可同步读，写入防抖落盘，flush 立即落", async () => {
    const backend = memoryStorage();
    backend.dump.set("k1", "v1");
    const storage = new SyncStorage(backend, 50);
    await storage.preload();
    expect(storage.getItem("k1")).toBe("v1");
    storage.setItem("k2", "v2");
    expect(storage.getItem("k2")).toBe("v2");
    expect(backend.dump.has("k2")).toBe(false);
    await storage.flush();
    expect(backend.dump.get("k2")).toBe("v2");
    storage.removeItem("k1");
    await storage.flush();
    expect(backend.dump.has("k1")).toBe(false);
  });

  it("密钥键只落设备级后端，不进随存档同步的主后端", async () => {
    const backend = memoryStorage();
    const secret = memoryStorage();
    const secretKey = "NDE_V5_LOCAL_API_SECRETS_DO_NOT_EXPORT";
    const storage = new SyncStorage(backend, 50, new Set([secretKey]));
    storage.attachSecretBackend(secret);
    secret.dump.set(secretKey, '{"brain":{"apiKey":"sk-test"}}');
    await storage.preload();
    expect(storage.getItem(secretKey)).toContain("sk-test");
    storage.setItem(secretKey, '{"brain":{"apiKey":"sk-new"}}');
    storage.setItem("normal", "v");
    await storage.flush();
    expect(secret.dump.get(secretKey)).toContain("sk-new");
    expect(backend.dump.has(secretKey)).toBe(false);
    expect(backend.dump.get("normal")).toBe("v");
  });
});

describe("ContextShim", () => {
  function makeShim() {
    const backend = memoryStorage();
    const storage = new SyncStorage(backend, 10);
    const api = {
      pluginStorage: backend,
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
    } as unknown as RisuApi;
    const mvu = new MvuBridge(api);
    const shim = new ContextShim(api, storage, mvu);
    return { shim, storage, backend };
  }

  const char = {
    chaId: "cha-1",
    name: "学园重生",
    desc: "角色设定正文",
    firstMessage: "开场白",
    globalLore: [lore({ comment: "世界观", content: "世界正文", alwaysActive: true })],
    chats: [],
    chatPage: 0,
  };
  const chat = {
    id: "chat-1",
    name: "聊天",
    localLore: [],
    message: [
      { role: "char" as const, data: "开场白" },
      { role: "user" as const, data: "你好", name: "笑斌" },
      { role: "char" as const, data: "回复正文" },
      { role: "char" as const, data: "被禁用的消息", disabled: true },
    ],
  };

  it("映射消息：disabled → is_system，玩家名取最近用户消息", async () => {
    const { shim } = makeShim();
    const result = await shim.refresh({
      char,
      chat,
      characterIndex: 0,
      chatIndex: 0,
      messageIndex: 2,
    });
    expect(result.switched).toBe(true);
    expect(shim.ctx.chatId).toBe("chat-1");
    expect(shim.ctx.name1).toBe("笑斌");
    expect(shim.ctx.name2).toBe("学园重生");
    expect(shim.ctx.chat[3].is_system).toBe(true);
    expect(shim.ctx.chat[1].is_user).toBe(true);
    expect(shim.ctx.characters[0].description).toBe("角色设定正文");
  });

  it("世界书按 char::/chat:: 书名取，metadata 随聊天切换", async () => {
    const { shim, storage } = makeShim();
    await shim.refresh({ char, chat, characterIndex: 0, chatIndex: 0, messageIndex: 2 });
    const book = shim.charBookName();
    expect(book?.primary).toBe("char::cha-1");
    const entries = await shim.getWorldbook(book!.primary);
    expect(entries[0].comment).toBe("世界观");
    expect(entries[0].constant).toBe(true);

    shim.ctx.chatMetadata["nde_v5_story_ecology"] = { marker: 1 };
    shim.ctx.saveMetadata();
    await storage.flush();
    const chat2 = { ...chat, id: "chat-2" };
    const result = await shim.refresh({
      char,
      chat: chat2,
      characterIndex: 0,
      chatIndex: 1,
      messageIndex: 2,
    });
    expect(result.switched).toBe(true);
    expect(shim.ctx.chatMetadata).toEqual({});
    const back = await shim.refresh({ char, chat, characterIndex: 0, chatIndex: 0, messageIndex: 2 });
    expect(back.switched).toBe(true);
    expect(shim.ctx.chatMetadata["nde_v5_story_ecology"]).toEqual({ marker: 1 });
  });

  it("extensionSettings 落盘前脱敏密钥，内存对象保留", async () => {
    const { shim, storage, backend } = makeShim();
    await shim.refresh({ char, chat, characterIndex: 0, chatIndex: 0, messageIndex: 2 });
    shim.ctx.extensionSettings["nde_v5_ecology"] = {
      apiSettings: {
        brain: { apiKey: "sk-secret", customHeaders: "Authorization: Bearer x", model: "m" },
        sync: { apiKey: "sk-secret2", model: "m2" },
      },
    };
    shim.ctx.saveSettings();
    await storage.flush();
    const persisted = String(backend.dump.get("nde-risu/extension-settings"));
    expect(persisted).not.toContain("sk-secret");
    expect(persisted).not.toContain("Bearer");
    expect(persisted).toContain("m2");
    expect(
      (shim.ctx.extensionSettings["nde_v5_ecology"] as {
        apiSettings: { brain: { apiKey: string } };
      }).apiSettings.brain.apiKey,
    ).toBe("sk-secret");
  });

  it("looksLikeMainChat：包含最近正文尾部才算主聊天", async () => {
    const { shim } = makeShim();
    await shim.refresh({ char, chat, characterIndex: 0, chatIndex: 0, messageIndex: 2 });
    const longTail = "回复正文".padEnd(40, "字");
    const chatLong = {
      ...chat,
      message: [
        ...chat.message.slice(0, 2),
        { role: "char" as const, data: longTail },
      ],
    };
    await shim.refresh({ char, chat: chatLong, characterIndex: 0, chatIndex: 0, messageIndex: 2 });
    expect(
      shim.looksLikeMainChat([{ content: "预设" }, { content: `…${longTail}` }]),
    ).toBe(true);
    expect(shim.looksLikeMainChat([{ content: "请总结以下内容" }])).toBe(false);
  });
});