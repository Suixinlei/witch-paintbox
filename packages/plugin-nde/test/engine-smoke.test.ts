import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatOutputListenerArg,
  OpenAIChat,
  PluginStorage,
  RisuApi,
  RisuCharacter,
  RisuChat,
} from "../src/risuai";

/**
 * 引擎冒烟：真实 NDE 打包产物 + 宿主 shim + main.ts 装配在 happy-dom 里自举，
 * 用假 risuai 与假 LLM 通道跑「开卷 → 注入 → 场记核销 → 留白让戏」全链路。
 */

const VAULT_SECRET = "SECRET_VAULT_MARKER_海伦隐瞒转学真相";

const BRAIN_PROSE = `《幕后编剧手记》
1. 摸清实况：笑斌与海伦刚认识，表面客气，彼此都在试探边界。
2. 破惯性俗套：不写突兀危机，借图书馆日常小事沉淀默契。
3. 切分火候：底牌按住，台前放两条独立近景切口。

===【导演便签】===
卷名：试探与暗流
潮汐：蓄水铺垫
当前主调：表面平静的日常下，有人开始试探底线。

===【后台底牌与后手】===
${VAULT_SECRET}，将在第三幕揭开；当期聚焦海伦的旧校徽来历。

===【当期台前风向与引子】===
场域气压：日常平缓，适合轻落一枚细痕。
1. 图书馆偶遇：海伦抱着一摞书在书架间失去平衡｜适用时机：午后图书馆｜角色当下态度：表面镇定，实则观察笑斌的反应
2. 社团招新传单：一张被风吹到脚边的旧传单｜适用时机：校园步行时｜角色当下态度：顺势提起社团话题
- [微痕] 焦点：海伦的旧校徽｜意象：书包侧袋露出一枚磨损的旧校徽，边缘有刻痕｜载体：两人并肩行走且气氛平缓时
`;

function syncJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    consumed_spark_ids: [],
    engaged_spark_ids: [],
    expired_spark_ids: [],
    cold_spark_ids: [],
    intensity: "calm",
    fact_line: "笑斌与海伦在图书馆整理书架",
    improv_seed: "",
    prose_stagnant: false,
    player_shift_active: false,
    scene_shifted: false,
    wake_brain: "no",
    brief_for_brain: "",
    d0_action: "auto",
    d0_pick_id: "",
    trace_signal: "hold",
    trace_echo: "",
    ...overrides,
  });
}

interface FakeHost {
  api: RisuApi;
  replacer:
    | ((messages: OpenAIChat[], type: string) => Promise<OpenAIChat[]>)
    | null;
  output: ((arg: ChatOutputListenerArg) => void) | null;
  llmCalls: { kind: "brain" | "sync" | "other"; body: string }[];
  syncResponse: string;
  chat: RisuChat;
  char: RisuCharacter;
  storageDump: Map<string, unknown>;
  buttons: string[];
  containerShown: number;
}

function makeFakeHost(): FakeHost {
  const storageDump = new Map<string, unknown>();
  const pluginStorage: PluginStorage = {
    getItem: async (key) => storageDump.get(key) ?? null,
    setItem: async (key, value) => {
      storageDump.set(key, value);
    },
    removeItem: async (key) => {
      storageDump.delete(key);
    },
    keys: async () => [...storageDump.keys()],
  };

  const char: RisuCharacter = {
    chaId: "c699b607-test",
    name: "学园重生",
    desc: "海伦：转学生，表面冷淡。笑斌：主角。",
    firstMessage: "开学日的教室，阳光斜照。",
    globalLore: [
      {
        key: "",
        secondkey: "",
        insertorder: 100,
        comment: "世界观",
        content: "学园是一座与世隔绝的岛。",
        mode: "constant",
        alwaysActive: true,
        selective: false,
      },
      {
        key: "海伦",
        secondkey: "",
        insertorder: 100,
        comment: "海伦（helena）",
        content: "海伦是转学生，来历成谜。",
        mode: "normal",
        alwaysActive: false,
        selective: false,
      },
    ],
    chats: [],
    chatPage: 0,
  };
  const chat: RisuChat = {
    id: "chat-smoke",
    name: "冒烟聊天",
    localLore: [],
    message: [
      { role: "char", data: "开学日的教室，阳光斜照。" },
      { role: "user", data: "你好，我是笑斌。", name: "笑斌" },
      {
        role: "char",
        data: "海伦抬眼看了你一下，又低下头继续看书。窗外的蝉鸣一阵接一阵。",
      },
    ],
  };

  const llmCalls: FakeHost["llmCalls"] = [];
  const host: FakeHost = {
    api: null as unknown as RisuApi,
    replacer: null,
    output: null,
    llmCalls,
    syncResponse: syncJson(),
    chat,
    char,
    storageDump,
    buttons: [],
    containerShown: 0,
  };

  const api: RisuApi = {
    pluginStorage,
    getLocalPluginStorage: async () => ({
      getItem: async () => null,
      setItem: async () => undefined,
      removeItem: async () => undefined,
      keys: async () => [],
    }),
    getCharacter: async () => char,
    getChatFromIndex: async () => chat,
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    nativeFetch: async (_url, options) => {
      const body = String(options?.body ?? "");
      const isBrain = body.includes("幕后总编剧");
      const isSync = body.includes("场记搭档");
      llmCalls.push({
        kind: isBrain ? "brain" : isSync ? "sync" : "other",
        body,
      });
      if (isBrain) {
        // 走 tool_armor 工具壳返回
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  tool_calls: [
                    {
                      function: {
                        name: "nde_deliver_result",
                        arguments: JSON.stringify({
                          analysis: "推演手记略",
                          result: BRAIN_PROSE,
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 1000, completion_tokens: 500 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (isSync) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: { content: host.syncResponse },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 800, completion_tokens: 200 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "{}" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
    addRisuReplacer: async (_type, func) => {
      host.replacer = func as FakeHost["replacer"];
    },
    addRisuChatListener: async (_mode, func) => {
      host.output = func as FakeHost["output"];
    },
    registerButton: async (arg) => {
      host.buttons.push(arg.name);
      return { id: arg.id ?? arg.name };
    },
    showContainer: async () => {
      host.containerShown++;
    },
    hideContainer: async () => undefined,
    alert: async () => undefined,
  };
  host.api = api;
  return host;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(
  predicate: () => boolean,
  timeoutMs = 15000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("until() 超时");
    await sleep(60);
  }
}

interface EngineState {
  enabled: boolean;
  macro: {
    initialized: boolean;
    backstageVault: string;
    sparks: { id: string; status: string; onstage_spark: string }[];
    arcWave: { volumeTitle: string; tidalPhase: string };
  };
  micro: {
    lastSyncedFloor: number;
    nextD0Action: string;
    recentFacts: { fact: string }[];
  };
}

function engineState(): EngineState {
  const instance = window.__NDE_V5_INSTANCE__;
  if (!instance) throw new Error("引擎未自举");
  return instance.orchestrator.state as unknown as EngineState;
}

describe("NDE 引擎 × Risu shim 冒烟", () => {
  let host: FakeHost;

  beforeEach(async () => {
    vi.resetModules();
    host = makeFakeHost();
    (globalThis as Record<string, unknown>).risuai = host.api;
    // main.ts 副作用装配：installGlobals → 引擎自举 → boot() 注册钩子。
    await import("../src/main");
    // happy-dom 的 readyState 可能停在 loading：手动补一个 DOMContentLoaded。
    if (!window.__NDE_V5_INSTANCE__) {
      document.dispatchEvent(new Event("DOMContentLoaded"));
    }
    await until(() => Boolean(host.replacer && host.output));
    // 假通道也要过引擎的凭据校验
    const settings = window.__NDE_V5_INSTANCE__!.orchestrator
      .apiSettings as {
      brain: { apiKey: string; model: string };
      sync: { apiKey: string; model: string };
    };
    settings.brain.apiKey = "test-key";
    settings.brain.model = "test-brain-model";
    settings.sync.apiKey = "test-key";
    settings.sync.model = "test-sync-model";
  });

  afterEach(() => {
    window.__NDE_V5_INSTANCE__?.destroy();
    delete window.__NDE_V5_INSTANCE__;
  });

  it("开卷 → 台前注入不含底牌 → 场记核销 → keep_blank 让戏", async () => {
    expect(host.buttons).toContain("NDE");

    // 第一轮正文落定 → 自动开卷
    host.output!({
      char: host.char,
      chat: host.chat,
      characterIndex: 0,
      chatIndex: 0,
      messageIndex: 2,
    });
    await until(() => engineState().macro.initialized).catch((error) => {
      const orch = window.__NDE_V5_INSTANCE__!.orchestrator as unknown as {
        statusBanner: string;
        state: { debugLogs: { error?: string; kind: string }[] };
      };
      console.log("BANNER:", orch.statusBanner);
      console.log(
        "LOGS:",
        JSON.stringify(
          orch.state.debugLogs.map((l) => ({ kind: l.kind, error: l.error })),
        ),
      );
      throw error;
    });
    const state = engineState();
    expect(state.macro.arcWave.volumeTitle).toBe("试探与暗流");
    expect(state.macro.backstageVault).toContain(VAULT_SECRET);
    expect(state.macro.sparks.length).toBeGreaterThanOrEqual(2);
    expect(host.llmCalls.some((call) => call.kind === "brain")).toBe(true);
    // 主编剧入参里应带角色卡与激活世界书
    const brainCall = host.llmCalls.find((call) => call.kind === "brain")!;
    expect(brainCall.body).toContain("海伦是转学生");

    // 用户发新消息 → 主聊天请求注入台前罗盘
    host.chat.message.push({
      role: "user",
      data: "一起去图书馆吧。",
      name: "笑斌",
    });
    const formated: OpenAIChat[] = [
      { role: "system", content: "预设正文" },
      { role: "user", content: "你好，我是笑斌。" },
      {
        role: "assistant",
        content: "海伦抬眼看了你一下，又低下头继续看书。窗外的蝉鸣一阵接一阵。",
      },
      { role: "user", content: "一起去图书馆吧。" },
    ];
    const injected = await host.replacer!(formated, "model");
    const compass = injected.find((m) =>
      m.content.includes("<director_guidance"),
    );
    expect(compass).toBeTruthy();
    expect(compass!.content).toContain("图书馆偶遇");
    expect(compass!.content).not.toContain(VAULT_SECRET);
    expect(compass!.content).toContain("试探与暗流");
    // 工具请求不注入
    const utility = await host.replacer!(
      [{ role: "user", content: "请总结" }],
      "memory",
    );
    expect(
      utility.some((m) => m.content.includes("director_guidance")),
    ).toBe(false);

    // 第二轮正文 → 场记核销第一条引子
    host.syncResponse = syncJson({
      consumed_spark_ids: [state.macro.sparks[0].id],
      fact_line: "两人去了图书馆",
    });
    host.chat.message.push({
      role: "char",
      data: "图书馆里，海伦把书放在桌上，轻轻拍了拍旁边的座位。",
    });
    host.output!({
      char: host.char,
      chat: host.chat,
      characterIndex: 0,
      chatIndex: 0,
      messageIndex: 4,
    });
    await until(() => engineState().micro.lastSyncedFloor === 4);
    const afterSync = engineState();
    expect(
      afterSync.macro.sparks.find(
        (spark) => spark.id === state.macro.sparks[0].id,
      )?.status,
    ).toBe("consumed");
    expect(
      afterSync.micro.recentFacts.some((f) => f.fact.includes("图书馆")),
    ).toBe(true);

    // 第三轮：场记判 keep_blank → 注入清空让戏
    host.syncResponse = syncJson({ d0_action: "keep_blank" });
    host.chat.message.push({
      role: "user",
      data: "（安静地看书）",
      name: "笑斌",
    });
    host.chat.message.push({
      role: "char",
      data: "两人之间只剩下翻书声，气氛安静而微妙。",
    });
    host.output!({
      char: host.char,
      chat: host.chat,
      characterIndex: 0,
      chatIndex: 0,
      messageIndex: 6,
    });
    await until(() => engineState().micro.lastSyncedFloor === 6);
    expect(engineState().micro.nextD0Action).toBe("keep_blank");
    const blank = await host.replacer!(
      [
        ...formated,
        {
          role: "assistant",
          content: "两人之间只剩下翻书声，气氛安静而微妙。",
        },
        { role: "user", content: "（安静地看书）" },
      ],
      "model",
    );
    expect(blank.some((m) => m.content.includes("director_guidance"))).toBe(
      false,
    );
  }, 30000);
});