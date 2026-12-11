import { academy } from "../host/mvu";
import type { Runtime } from "../shared/events";
import type {
  GenerationJob,
  GenerationState,
  Source,
  OutputEvent,
  CapturedReply,
  ImageRequest,
} from "../domain/types";
import type { Attachments } from "./attachments";
import type { HostContext } from "../host/context";
import { sourceFor, latestTurn, statusBefore } from "../host/context";
import { errorText, id } from "../shared/text";
import { digestHex } from "../shared/webcrypto";
import type { Paintbox } from "./paintbox";
import { AutomaticJobsStorageError } from "./jobStorage";
/** How long a reply's own planning waits before it is asked again after a failed answer; then it is left as failed. */
const PLAN_RETRY_DELAYS = [3_000, 20_000];
export function createWorker(deps: {
  runtime: Runtime;
  state: GenerationState;
  paintbox: Paintbox;
  attachments: Attachments;
  context: HostContext;
  markAuto: (
    job: GenerationJob,
    patch: Partial<GenerationJob>,
  ) => Promise<void>;
  persistAutomaticJobs: () => Promise<void>;
  publishMessageImageStatus: (job: GenerationJob) => Promise<void>;
}) {
  const {
    runtime,
    state,
    markAuto,
    persistAutomaticJobs,
    publishMessageImageStatus,
  } = deps;
  const { attachAutomaticImages } = deps.attachments;
  const autoPaint = () => runtime.notify(false);
  const remoteSource = (job: GenerationJob) => ({
    scope: "risu:" + job.source.characterId,
    chatId: job.source.chatId,
    sourceName: "Risu · " + job.source.character,
  });
  function serviceImagePatch(
    image: Awaited<ReturnType<Paintbox["draw"]>>,
  ): Partial<GenerationJob> {
    const extension = image.mime === "image/jpeg" ? "jpg" : image.mime.slice(6);
    return {
      serviceImageId: image.id,
      files: [
        { filename: "paintbox." + extension, subfolder: "", type: "output" },
      ],
      state: "complete",
      error: "",
      completedAt: Date.now(),
    };
  }

  let attachmentWrites = Promise.resolve();
  async function drawWithService(job: GenerationJob) {
    const illustration = job.illustration!;
    const { scope, chatId, sourceName } = remoteSource(job);
    await markAuto(job, {
      state: "submitting",
      drawProtocol: job.drawProtocol ?? "inbox",
    });
    if (runtime.disposed) return;
    const image =
      job.drawProtocol === "legacy-result"
        ? { ...(await deps.paintbox.image(job.id)), id: job.id }
        : await deps.paintbox.draw(
            { scene: illustration.prompt, size: illustration.size },
            {
              id: job.id,
              markerKey: JSON.stringify([scope, chatId, job.id]),
              title: illustration.summary,
              scenePrompt: illustration.prompt,
              sourceName,
            },
            !!job.drawAccepted,
            () => markAuto(job, { drawAccepted: true }),
          );
    if (runtime.disposed) return;
    // Commit results one at a time so sibling pictures cannot race the same reply update.
    const commit = attachmentWrites.then(async () => {
      if (runtime.disposed) return;
      await markAuto(job, serviceImagePatch(image));
      await attachAutomaticImages(job, image.bytes);
    });
    attachmentWrites = commit.catch(() => {});
    await commit;
  }

  async function composeWithService(job: GenerationJob) {
    if (job.modelRequestState === "started")
      throw Error("上次服务请求结果未保存，本任务不会自动重发");
    await markAuto(job, {
      state: "preparing",
      modelRequestState: "started",
      modelCallCount: 1,
    });
    if (runtime.disposed) return;
    const pictures = await deps.paintbox.plan(
      job.pair,
      { cardId: job.source.characterId, automatic: !job.manual },
      job.statusBefore,
      {...job.source,index:job.messageIndex,messageId:job.messageId},
    );
    if (runtime.disposed) return;
    if (!pictures.length) {
      if (job.planOnly) throw Error("本次没有选出配图，原规划已保留");
      await markAuto(job, {
        state: "complete",
        modelRequestState: "complete",
        noIllustrations: true,
        completedAt: Date.now(),
      });
      return;
    }
    // Read the drawing preference after planning, before enqueuing the pictures.
    const awaitingClick =
      job.planOnly === true ||
      (!job.manual &&
        !(await deps.paintbox
          .preferences()
          .then((prefs) => prefs.enabled && prefs.autoDraw)
          .catch(() => false)));
    if (runtime.disposed) return;
    const siblings = pictures.map(
      (illustration, order): GenerationJob => ({
        ...job,
        id: order ? id() : job.id,
        createdAt: job.createdAt + order,
        illustrationBatch: job.id,
        illustrationOrder: order,
        illustration,
        awaitingClick,
        autoDraw: !job.manual && !awaitingClick,
        summaryAttached: false,
        state: "ready",
        files: [],
        modelRequestState: "complete",
        modelCallCount: order ? 0 : 1,
      }),
    );
    Object.assign(job, siblings[0]);
    state.jobs.splice(state.jobs.indexOf(job) + 1, 0, ...siblings.slice(1));
    await persistAutomaticJobs();
    await deps.attachments.attachPlannedSummaries([job, ...siblings.slice(1)]);
    await publishMessageImageStatus(job);
  }

  const isActive = (job: GenerationJob) =>
    (!job.awaitingClick &&
      ["pending", "preparing", "ready", "submitting"].includes(job.state)) ||
    (!!job.replaceReplyImages &&
      state.inlineWorking.has(job.illustrationBatch ?? job.id)) ||
    state.inlineWorking.has(job.id);
  const needsCompose = (job: GenerationJob) =>
    !job.supersededBy &&
    (job.state === "pending" || job.state === "preparing") &&
    (job.planNotBefore ?? 0) <= Date.now() &&
    (state.enabled || job.manual);
  const needsPaint = (job: GenerationJob) =>
    !job.supersededBy &&
    job.state === "ready" &&
    !job.awaitingClick &&
    !!job.illustration &&
    (state.enabled || job.manual);
  function syncWorking() {
    state.working = state.composing || state.painting;
  }
  // Every reply that needs planning asks the service at once; the service queues drawing requests.
  const composing = new Map<GenerationJob, Promise<void>>();
  let wake: (() => void) | undefined;
  async function drainComposer() {
    if (runtime.disposed) return;
    // A reply enqueued while the loop waits for results starts now, not after one of them returns.
    if (state.composing) {
      wake?.();
      return;
    }
    state.composing = true;
    syncWorking();
    let storageFailed = false;
    try {
      while (!runtime.disposed && !storageFailed) {
        const job = state.jobs.find(
          (candidate) => !composing.has(candidate) && needsCompose(candidate),
        );
        if (!job) {
          if (!composing.size) break;
          await Promise.race([
            ...composing.values(),
            new Promise<void>((resolve) => {
              wake = resolve;
            }),
          ]);
          wake = undefined;
          continue;
        }
        runtime.status =
          "自动生图：" + job.source.character + " · " + job.source.chat;
        autoPaint();
        const task: Promise<void> = composeWithService(job)
          .catch(async (e) => {
            if (e instanceof AutomaticJobsStorageError) storageFailed = true;
            else if (
              !job.manual &&
              (job.planAttempts ?? 0) < PLAN_RETRY_DELAYS.length
            ) {
              // A plan made for a reply on its own draws nothing, so a failed answer is only the model's time to ask again.
              const attempts = (job.planAttempts ?? 0) + 1;
              const delay = PLAN_RETRY_DELAYS[attempts - 1];
              await markAuto(job, {
                state: "pending",
                modelRequestState: undefined,
                error: "",
                planAttempts: attempts,
                planNotBefore: Date.now() + delay,
              });
              setTimeout(() => {
                if (!runtime.disposed) drainComposer();
              }, delay);
            } else await markAuto(job, { state: "error", error: errorText(e) });
          })
          .finally(() => {
            composing.delete(job);
            autoPaint();
          });
        composing.set(job, task);
        // A task only rejects when the error itself could not be saved.
        task.catch(() => {});
        void task.then(() => drainPainter());
      }
    } catch (e) {
      runtime.status = "本地自动任务保存失败：" + errorText(e);
      autoPaint();
    } finally {
      state.composing = false;
      syncWorking();
    }
  }
  const painting = new Set<GenerationJob>();
  function drainPainter() {
    if (runtime.disposed) return;
    for (const job of state.jobs) {
      if (painting.has(job) || !needsPaint(job)) continue;
      painting.add(job);
      state.painting = true;
      syncWorking();
      void drawWithService(job)
        .catch(async (error: unknown) => {
          if (runtime.disposed) return;
          if (error instanceof AutomaticJobsStorageError) throw error;
          await markAuto(job, { state: "error", error: errorText(error) });
        })
        .then(() => {
          runtime.status = job.error || "任务已记录";
        })
        .catch((error: unknown) => {
          runtime.status = "本地自动任务保存失败：" + errorText(error);
        })
        .finally(() => {
          painting.delete(job);
          state.painting = painting.size > 0;
          syncWorking();
          autoPaint();
        });
    }
  }
  function drainAutomatic() {
    if (!state.paintboxConnection) return;
    void drainComposer();
    void drainPainter();
  }
  function eventFingerprint(
    source: Source,
    index: number,
    message: { chatId?: string },
    pair: GenerationJob["pair"],
  ) {
    return digestHex(
      JSON.stringify([
        source.characterId,
        source.chatId,
        index,
        message.chatId || "",
        pair,
      ]),
    );
  }
  function onAssistantOutput(event: OutputEvent) {
    if (runtime.disposed || event.messageIndex < 0 || !state.paintboxConnection)
      return;
    const m = event.chat?.message?.[event.messageIndex];
    if (!m || m.role !== "char" || m.disabled || m.isComment) return;
    let captured: CapturedReply;
    try {
      captured = {
        source: sourceFor(
          event.char,
          event.chat,
          event.characterIndex,
          event.chatIndex,
        ),
        pair: latestTurn(event.chat, event.messageIndex),
        statusBefore: event.char.chaId===academy?undefined:statusBefore(event.chat, event.messageIndex),
        index: event.messageIndex,
        messageId: m.chatId || "",
      };
    } catch (e) {
      runtime.status = "自动生图未入队：" + errorText(e);
      autoPaint();
      return;
    }
    void deps.paintbox
      .preferences()
      .then(({ enabled }) => {
        state.enabled = enabled;
        if (enabled && !runtime.disposed)
          void enqueueAutomatic(captured, false);
      })
      .catch((error) => {
        runtime.status = errorText(error);
        autoPaint();
      });
    // Do not return the worker promise: the host waits for output listeners.
  }
  function enqueueAutomatic(captured: CapturedReply, manual: boolean) {
    const task = state.enqueueWrites
      .catch(() => {})
      .then(async () => {
        if (runtime.disposed) return { accepted: false, reason: "插件已停用" };
        if (!state.paintboxConnection)
          return { accepted: false, reason: "请先连接魔女画匣独立服务" };
        const eventKey = await eventFingerprint(
          captured.source,
          captured.index,
          { chatId: captured.messageId },
          captured.pair,
        );
        const sameReply = (job: GenerationJob) =>
          job.messageId === captured.messageId &&
          job.source?.characterId === captured.source.characterId &&
          job.pair?.userMessage === captured.pair.userMessage &&
          job.pair?.assistantMessage === captured.pair.assistantMessage &&
          (job.pair?.rawAssistantMessage ?? job.pair?.assistantMessage) ===
            (captured.pair.rawAssistantMessage ??
              captured.pair.assistantMessage);
        const sameTurn = state.jobs.filter(
          (job) =>
            job.eventKey === eventKey ||
            (captured.messageId &&
              job.source?.chatId === captured.source.chatId &&
              sameReply(job)),
        );
        const matchingImage = captured.imageId
          ? sameTurn.find(
              (job) =>
                captured.imageId === job.id + ":0" &&
                job.illustration &&
                !job.supersededBy,
            )
          : undefined;
        if (captured.imageId && !matchingImage)
          return { accepted: false, reason: "这张图没有可复用的配图记录" };
        const active = sameTurn.filter(
          (job) => !job.supersededBy && isActive(job),
        );
        if (matchingImage) {
          const duplicate = active.find(
            (job) => job.replacesImageId === captured.imageId,
          );
          if (duplicate) {
            await publishMessageImageStatus(duplicate);
            return { accepted: true, jobId: duplicate.id };
          }
          if (active.some((job) => !job.replacesImageId))
            return { accepted: false, reason: "这条回复正在处理整楼配图" };
        } else if (manual && active.some((job) => job.replacesImageId)) {
          return { accepted: false, reason: "这条回复还有单张配图任务" };
        }
        if (manual && captured.mode === "replace") {
          // The reply's button draws the plan waiting on it, each picture from its saved prompt.
          const pendingReplacements = new Set(
            sameTurn.filter(isActive).map((job) => job.retryOf),
          );
          const planned = sameTurn.filter(
            (job) =>
              job.illustration &&
              job.awaitingClick &&
              !job.supersededBy &&
              !pendingReplacements.has(job.id),
          );
          if (planned.length) {
            for (const job of planned)
              Object.assign(job, { awaitingClick: false, manual: true });
            await markAuto(planned[0], {});
            drainAutomatic();
            return { accepted: true, jobId: planned[0].id };
          }
        }
        if (matchingImage) {
          const replacement: GenerationJob = {
            ...matchingImage,
            id: id(),
            createdAt: Date.now(),
            state: "ready",
            manual: true,
            awaitingClick: false,
            summaryAttached: false,
            retryOf: matchingImage.id,
            drawAccepted: undefined,
            drawProtocol: undefined,
            replacesImageId: captured.imageId,
            replaceReplyImages: undefined,
            files: [],
            imageAssets: undefined,
            serviceImageId: undefined,
            attachmentState: undefined,
            attachmentError: undefined,
            attachedAt: undefined,
            completedAt: undefined,
            error: undefined,
            replacementCleanupError: undefined,
            modelCallCount: 0,
          };
          state.jobs.push(replacement);
          await persistAutomaticJobs();
          await publishMessageImageStatus(replacement);
          drainAutomatic();
          return { accepted: true, jobId: replacement.id };
        }
        const previous = active[0] ?? sameTurn.at(-1);
        if (previous && (!manual || isActive(previous))) {
          await publishMessageImageStatus(previous);
          return { accepted: true, jobId: previous.id };
        }
        if (manual && captured.mode === "fill") {
          const saved = sameTurn.filter(
            (job) => job.illustration && !job.supersededBy,
          );
          if (saved.length) {
            for (const job of saved) {
              if (job.awaitingClick) {
                await deps.attachments.attachPlannedSummaries([job]);
                continue;
              }
              if (
                job.state === "complete" &&
                job.attachmentState !== "attached"
              )
                await attachAutomaticImages(job);
              else if (job.state === "error" || job.state === "uncertain")
                await markAuto(job, {
                  state: "ready",
                  manual: true,
                  error: "",
                });
            }
            drainAutomatic();
            return { accepted: true, jobId: saved[0].id };
          }
        }
        const job: GenerationJob = {
          id: id(),
          eventKey,
          manual,
          planOnly: captured.mode === "replan" || undefined,
          retryOf: manual ? previous?.id : undefined,
          replacesImageId: captured.imageId,
          replaceReplyImages: captured.mode === "replace" || undefined,
          createdAt: Date.now(),
          state: "pending",
          source: captured.source,
          pair: captured.pair,
          statusBefore: captured.statusBefore,
          messageIndex: captured.index,
          messageId: captured.messageId,
          files: [],
        };
        if (runtime.disposed) return { accepted: false, reason: "插件已停用" };
        state.jobs.push(job);
        await persistAutomaticJobs();
        await publishMessageImageStatus(job);
        void drainAutomatic();
        return { accepted: true, jobId: job.id };
      });
    state.enqueueWrites = task.catch((e) => {
      runtime.status = "自动生图入队失败：" + errorText(e);
      autoPaint();
    });
    return task;
  }
  async function onMessageImageRequest(request: ImageRequest) {
    try {
      if (!state.paintboxConnection) throw Error("请先连接魔女画匣独立服务");
      const pair = { ...request.pair };
      let earlierStatus: string | undefined;
      if (!pair.rawAssistantMessage) {
        const stored = await deps.context.storedReply(
          request.source,
          request.messageIndex,
          request.messageId,
          pair.assistantMessage,
        );
        pair.rawAssistantMessage = stored.rawAssistantMessage;
        earlierStatus = stored.statusBefore;
      }
      return await enqueueAutomatic(
        {
          source: request.source,
          pair,
          statusBefore: earlierStatus,
          index: request.messageIndex,
          messageId: request.messageId,
          mode: request.mode,
          imageId: request.mode === "regenerate" ? request.imageId : undefined,
        },
        true,
      );
    } catch (e) {
      return { accepted: false, reason: errorText(e) };
    }
  }
  return {
    drainAutomatic,
    onAssistantOutput,
    enqueueAutomatic,
    onMessageImageRequest,
  };
}
export type Worker = ReturnType<typeof createWorker>;
