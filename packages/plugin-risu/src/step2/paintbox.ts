import {academy, readFloor, type FloorRef} from "../host/mvu";
import type { Illustration, Pair } from "../domain/types";
import type { RisuApi } from "../host/api";
import { statusBlocks } from "../shared/text";
import { SERVICE_VERSION } from "../../../plugin-sifang/src/service-protocol";

export interface PaintboxConnection {
  url: string;
  token: string;
}
export interface Portrait {
  id: string;
  name: string;
  aliases: string[];
  /** Service-relative links: the panel-sized copy, and the saved original when the service has one. */
  thumb: string;
  full?: string;
  /** Width over height of the copy. */
  ratio: number;
}

const mimeTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
const packetType = "application/vnd.witch-paintbox.v1";
const invalid = () => new Error("独立服务返回的配图数据格式无效");
/** The most illustrations the service may plan for one reply. */
const maxIllustrations = 6;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw invalid();
  return value as Record<string, unknown>;
}

async function unpack(response: Response) {
  if (response.headers.get("Content-Type")?.split(";")[0] !== packetType)
    throw invalid();
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength < 4) throw invalid();
  const length = new DataView(buffer).getUint32(0);
  if (!length || length > 16 * 1024 * 1024 || length > buffer.byteLength - 4)
    throw invalid();
  const manifest = record(
    JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, length))),
  );
  if (!Array.isArray(manifest.blobs)) throw invalid();
  let offset = 4 + length;
  const images = manifest.blobs.map((value: unknown) => {
    const { type: mime, size } = record(value);
    if (
      typeof mime !== "string" ||
      !mimeTypes.has(mime) ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > buffer.byteLength - offset
    )
      throw invalid();
    // Risu transfers image buffers across the plugin sandbox when saving assets.
    // Each image needs its own buffer so one save cannot detach the rest.
    const bytes = new Uint8Array(buffer, offset, size).slice();
    offset += size;
    return { bytes, mime };
  });
  if (offset !== buffer.byteLength) throw invalid();
  return { value: record(manifest.value), images };
}

function normalizeConnection(
  connection: PaintboxConnection,
): PaintboxConnection {
  let url: URL;
  try {
    url = new URL(connection.url.trim());
  } catch {
    throw new Error("请填写独立服务地址，例如 http://127.0.0.1:4783");
  }
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("独立服务地址须为 Risu 主机上的本机回环地址");
  const token = connection.token.trim();
  if (!/^[\x21-\x7e]{24,512}$/.test(token))
    throw new Error("请输入独立服务的 Risu 专用令牌");
  return { url: url.origin, token };
}

// Blocks that never carry an illustration: the reply's reasoning, the status bar, and the
// planning, side-scene and review panels some presets emit around the story.
const excluded =
  /<(think|thoughts|thinking|analysis|build|statusData|parallel_world|critique|image_prompt|UpdateVariable|script|style|pre|code)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|(?![\s\S]))|<!--[^]*?(?:-->|(?![\s\S]))|^ {0,3}(`{3,}|~{3,})[^\r\n]*\r?\n[^]*?(?:^ {0,3}\2[ \t]*(?=\r?$)|(?![\s\S]))/gim;

/** End offsets of the prose lines that may carry an illustration. */
function illustrationPoints(raw: string) {
  const hidden = [...raw.matchAll(excluded)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
  const points = new Set<number>();
  let region = 0;
  for (const match of raw.matchAll(/[^\r\n]+/g)) {
    const line = match[0];
    const end = match.index + line.length;
    while (hidden[region]?.end <= match.index) region++;
    if (
      hidden[region]?.start < end ||
      /<[^>]*>|^ {4}|^\t/.test(line) ||
      !line.trim()
    )
      continue;
    points.add(end);
  }
  return points;
}

/** Preserve the raw UTF-16 positions used by the Risu message-image API. */
function sourceForPlan(pair: Pair) {
  const raw = pair.rawAssistantMessage ?? pair.assistantMessage;
  const ends = illustrationPoints(raw);
  const last = [...ends].at(-1) ?? 0;
  const source = raw
    .replace(/[^\r\n]+/g, (line: string, index: number) =>
      ends.has(index + line.length) ? line : " ".repeat(line.length),
    )
    .slice(0, last);
  if (source.length > 256 * 1024)
    throw new Error("正文超过独立服务配图长度上限");
  return source;
}

export function createPaintbox(
  api: Pick<RisuApi, "nativeFetch"|"postPluginChannelMessage"|"addPluginChannelListener">,
  connection: () => PaintboxConnection | undefined,
  disposed = () => false,
) {
  /**
   * The host keeps each retained request, finished or not, in a table of 64 for ten minutes after it
   * returns, so that a lost answer never submits the work twice. Only work that must not run twice is
   * retained; a read that may be repeated leaves the table to drawing and planning.
   */
  async function request(
    path: string,
    body: object | null,
    timeout: number,
    override = connection(),
    retained = true,
  ) {
    if (!override) throw new Error("请先连接魔女画匣独立服务");
    const target = normalizeConnection(override);
    const response = await api
      .nativeFetch(`${target.url}/v1/${path}`, {
        method: body === null ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${target.token}`,
          ...(body === null ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
        networkRoute: "local_network",
        retainResult: body !== null && retained,
        logFetch: false,
        requestTimeoutMs: timeout,
      })
      .catch((error: unknown) => {
        // The host's own time limit ends a request with a bare "Aborted".
        if ((error as { name?: string } | null)?.name === "AbortError")
          throw new Error(`独立服务 ${timeout / 1000} 秒内没有应答`);
        throw error;
      });
    if (!response.ok) {
      const payload: unknown = await response.json().catch(() => null);
      const message =
        payload &&
        typeof payload === "object" &&
        "error" in payload &&
        typeof payload.error === "string"
          ? payload.error
          : null;
      throw Object.assign(
        new Error(message || `独立服务请求失败（HTTP ${response.status}）`),
        { status: response.status },
      );
    }
    return response;
  }

  async function connect(entered: PaintboxConnection) {
    const checked = normalizeConnection(entered);
    const health = record(
      await (await request("health", null, 8000, checked)).json(),
    );
    if (health.version !== SERVICE_VERSION || !health.revision)
      throw new Error("独立服务版本不匹配或尚未迁入配置");
    return checked;
  }

  /** Asks the service where the reply carries illustrations and what each shows. */
  async function plan(
    pair: Pair,
    risu: { cardId: string; automatic: boolean },
    statusBefore?: string,
    floor?:FloorRef,
  ): Promise<Illustration[]> {
    const original = sourceForPlan(pair);
    if (!original.trim()) return [];
    // The status blocks stay out of the story: they dress its people instead of carrying pictures.
    const reply = statusBlocks(pair.rawAssistantMessage ?? "");
    if(risu.cardId===academy&&!floor)throw Error("缺少目标楼标识");
    const mvu=risu.cardId===academy&&floor?await readFloor(api,risu.cardId,floor,pair.rawAssistantMessage??pair.assistantMessage):undefined;
    const status = {
      ...(reply ? { reply } : {}),
      ...(statusBefore ? { before: statusBefore } : {}),
    };
    const { value, images } = await unpack(
      await request(
        "plan",
        {
          original,
          excludedTags: [],
          risu,
          ...(mvu?{mvu}:reply || statusBefore ? { status } : {}),
        },
        // The service lets the model think for up to 30 minutes; the answer must still arrive after that.
        1_860_000,
      ),
    );
    if (
      !Array.isArray(value.added) ||
      value.added.length > maxIllustrations ||
      value.pictures !== undefined ||
      images.length !== 0
    )
      throw invalid();
    const starts = new Set<number>();
    return value.added.map((item: unknown): Illustration => {
      const { start, sourceOffset, summary, prompt, size } = record(item);
      if (
        typeof start !== "number" ||
        !Number.isSafeInteger(start) ||
        starts.has(start) ||
        typeof sourceOffset !== "number" ||
        !Number.isSafeInteger(sourceOffset) ||
        sourceOffset < 1 ||
        sourceOffset > original.length ||
        typeof summary !== "string" ||
        !summary ||
        typeof prompt !== "string" ||
        !prompt
      )
        throw invalid();
      starts.add(start);
      const offset =
        sourceOffset -
        (/\r\n$|[\r\n]$/.exec(
          original.slice(Math.max(0, sourceOffset - 2), sourceOffset),
        )?.[0].length ?? 0);
      return {
        at: String(offset),
        offset,
        summary,
        prompt,
        ...(typeof size === "string" ? { size } : {}),
      };
    });
  }

  type DrawHistory = {
    id: string;
    markerKey: string;
    title: string;
    scenePrompt: string;
    sourceName: string;
  };
  type DrawResult = Awaited<ReturnType<typeof image>> & { id: string };
  type Pending = {
    input: object;
    history: DrawHistory;
    accepted: boolean;
    onAccepted: () => Promise<void>;
    resolve: (result: DrawResult) => void;
    reject: (error: unknown) => void;
  };
  const pending = new Map<string, Pending>();
  let polling = false;
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 1500));
  function permanent(error: unknown) {
    const status = (error as { status?: number })?.status;
    return (
      status !== undefined &&
      status >= 400 &&
      status < 500 &&
      ![408, 429].includes(status)
    );
  }
  async function submit(job: Pending) {
    try {
      const response = await request(
        "risu/draws",
        { input: job.input, history: job.history },
        15000,
        undefined,
        false,
      );
      if ((await response.json()).id !== job.history.id) throw invalid();
    } catch (error) {
      if (permanent(error)) {
        pending.delete(job.history.id);
        job.reject(error);
      }
      return;
    }
    if (disposed()) return;
    job.accepted = true;
    try {
      await job.onAccepted();
    } catch (error) {
      pending.delete(job.history.id);
      job.reject(error);
    }
  }
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      while (pending.size && !disposed()) {
        const unsent = [...pending.values()].filter((job) => !job.accepted);
        for (let i = 0; i < unsent.length && !disposed(); i += 8)
          await Promise.all(unsent.slice(i, i + 8).map(submit));
        const acceptedIds = [...pending.values()]
          .filter((job) => job.accepted)
          .map((job) => job.history.id);
        for (let i = 0; i < acceptedIds.length && !disposed(); i += 8192) {
          const ids = acceptedIds.slice(i, i + 8192);
          try {
            const response = await request(
              "risu/completed",
              { ids },
              15000,
              undefined,
              false,
            );
            const { results } = await response.json();
            for (const item of results) {
              const job = pending.get(item.id);
              if (!job || disposed()) continue;
              if (item.state === "done") {
                try {
                  const bytes = await image(item.id);
                  job.resolve({ ...bytes, id: item.id });
                } catch (error) {
                  if (
                    !permanent(error) &&
                    !(
                      error instanceof Error &&
                      error.message === "独立服务中找不到这张原图"
                    )
                  )
                    continue;
                  job.reject(error);
                }
              } else
                job.reject(
                  Error(item.error || "无法确认已接收任务的结果，未重新绘制"),
                );
              pending.delete(item.id);
            }
          } catch (error) {
            if (permanent(error))
              for (const id of ids) {
                pending.get(id)?.reject(error);
                pending.delete(id);
              }
          }
        }
        if (pending.size) await pause();
      }
    } finally {
      polling = false;
    }
  }
  function draw(
    input: object,
    history: DrawHistory,
    accepted: boolean,
    onAccepted: () => Promise<void>,
  ): Promise<DrawResult> {
    return new Promise((resolve, reject) => {
      pending.set(history.id, {
        input,
        history,
        accepted,
        onAccepted,
        resolve,
        reject,
      });
      setTimeout(() => {
        void poll();
      }, 0);
    });
  }

  /**
   * The stored original, read again when a picture attaches without its bytes at hand, as after a
   * reload. A batch asks in turn, so the wait is longer than a planning answer needs.
   */
  async function image(id: string) {
    const { value, images } = await unpack(
      await request("history/image", { id }, 120_000, undefined, false),
    );
    if (
      !Array.isArray(value.entries) ||
      images.length !== 1 ||
      value.entries.length !== 1 ||
      record(value.entries[0]).id !== id
    )
      throw new Error("独立服务中找不到这张原图");
    return images[0];
  }

  async function preferences() {
    const data = record(
      await (await request("risu/preferences", null, 5000)).json(),
    );
    if (typeof data.enabled !== "boolean") throw invalid();
    return { enabled: data.enabled, autoDraw: data.autoDraw === true };
  }

  /** Portraits of one card as links the page loads itself; the service answers without them while `revision` is current. */
  async function portraits(cardId: string, revision?: string) {
    const data = record(
      await (
        await request(
          "risu/portraits",
          { cardId, links: true, ...(revision ? { revision } : {}) },
          8000,
          undefined,
          false,
        )
      ).json(),
    );
    if (data.unchanged === true) {
      if (data.revision !== revision) throw invalid();
      return { revision, unchanged: true as const };
    }
    if (
      (data.revision !== null &&
        (typeof data.revision !== "string" || !data.revision)) ||
      !Array.isArray(data.portraits)
    )
      throw invalid();
    // The links go into CSS verbatim, so nothing outside this exact shape is accepted.
    const copy = /^\/v1\/risu\/portrait\/[\w-]{1,128}\/[a-f0-9]{32}\.webp$/;
    const original =
      /^\/v1\/risu\/portrait\/[\w-]{1,128}\/[a-f0-9]{32}\.full\.(png|jpeg|webp)$/;
    const size = (value: unknown): value is number =>
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value > 0 &&
      value <= 16384;
    const loaded = data.portraits.map((item: unknown): Portrait => {
      const { id, name, aliases, thumb, full, width, height } = record(item);
      if (
        typeof id !== "string" ||
        !id ||
        typeof name !== "string" ||
        !Array.isArray(aliases) ||
        aliases.some((alias) => typeof alias !== "string") ||
        typeof thumb !== "string" ||
        !copy.test(thumb) ||
        !size(width) ||
        !size(height) ||
        (full !== undefined &&
          (typeof full !== "string" ||
            !original.test(full) ||
            !full.startsWith(thumb.slice(0, -5) + ".full.")))
      )
        throw invalid();
      return {
        id,
        name,
        aliases,
        thumb,
        ...(full === undefined ? {} : { full }),
        ratio: width / height,
      };
    });
    return {
      revision: data.revision as string | null,
      unchanged: false as const,
      portraits: loaded,
    };
  }

  return { connect, plan, draw, image, preferences, portraits };
}

export type Paintbox = ReturnType<typeof createPaintbox>;
