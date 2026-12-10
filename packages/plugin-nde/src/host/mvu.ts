import type { ChannelMessage, RisuApi } from "../risuai";

export interface FloorRef {
  chatId: string;
  characterIndex: number;
  chatIndex: number;
  index: number;
  messageId: string;
}

export interface MvuSnapshot {
  /** Risu 消息索引（与映射后的楼层一致，因为映射保留全部楼层）。 */
  floor: number;
  state: Record<string, unknown>;
}

type ChannelApi = Pick<
  RisuApi,
  "postPluginChannelMessage" | "addPluginChannelListener"
>;

/**
 * MVU 变量桥：经 variable_panel 插件通道读指定楼层的结算状态。
 * 与 plugin-risu 的 mvu.readFloor 同一协议；读不到时引擎按无 MVU 处理。
 */
export class MvuBridge {
  private latest: MvuSnapshot | null = null;
  private pending = new Map<string, (value: ChannelMessage) => void>();
  private ready: Promise<void> | undefined;
  private updating = false;

  constructor(private api: ChannelApi) {}

  snapshot(): MvuSnapshot | null {
    return this.latest;
  }

  private async ensureReady(): Promise<void> {
    if (!this.api.addPluginChannelListener || !this.api.postPluginChannelMessage)
      throw new Error("宿主不支持变量插件通信");
    this.ready ??= this.api
      .addPluginChannelListener("mvu.floorResult", (v, meta) => {
        if (meta.sender === "variable_panel")
          this.pending.get(v.request)?.(v);
      })
      .then(() => undefined);
    await this.ready;
  }

  private async readFloor(
    cardId: string,
    floor: FloorRef,
    raw: string,
  ): Promise<Record<string, unknown>> {
    await this.ensureReady();
    const request = crypto.randomUUID();
    const at = raw.lastIndexOf("<UpdateVariable>");
    const patch =
      at < 0
        ? null
        : (raw
            .slice(at)
            .match(
              /^<UpdateVariable>\s*<Analysis>[\s\S]*?<\/Analysis>\s*<JSONPatch>([\s\S]*?)<\/JSONPatch>\s*<\/UpdateVariable>/,
            )?.[1] ?? null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = new Promise<ChannelMessage>((resolve, reject) => {
        this.pending.set(request, resolve);
        timer = setTimeout(
          () => reject(new Error("变量插件未返回目标楼状态")),
          15000,
        );
      });
      await this.api.postPluginChannelMessage!(
        "variable_panel",
        "mvu.readFloor",
        { ...floor, cardId, patch, request },
      );
      const v = await result;
      if (v.error || !v.state) throw new Error(v.error || "缺少楼层状态");
      return v.state;
    } finally {
      clearTimeout(timer);
      this.pending.delete(request);
    }
  }

  /** 输出事件后异步刷新最新楼层的 MVU 状态；失败保留旧快照。 */
  async update(arg: {
    char: { chaId: string };
    chat: { id?: string; message: { data: string; chatId?: string }[] };
    characterIndex: number;
    chatIndex: number;
    messageIndex: number;
  }): Promise<void> {
    if (this.updating) return;
    const index = arg.messageIndex;
    const message = arg.chat.message[index];
    if (!message || index < 0) return;
    if (!this.api.postPluginChannelMessage) return;
    this.updating = true;
    try {
      const state = await this.readFloor(
        arg.char.chaId,
        {
          chatId: arg.chat.id ?? "",
          characterIndex: arg.characterIndex,
          chatIndex: arg.chatIndex,
          index,
          messageId: message.chatId ?? "",
        },
        message.data,
      );
      this.latest = { floor: index, state };
    } catch {
      // 变量插件未启用或超时：保留旧快照，引擎会标注落后。
    } finally {
      this.updating = false;
    }
  }
}