import { academy } from "../host/mvu";
import type { GenerationJob } from "../domain/types";
import type { Storage } from "../shared/storage";
import { digestHex } from "../shared/webcrypto";

type JobContext = Pick<GenerationJob, "pair" | "statusBefore">;
/** Snapshots written before 2.6.0 also carry the plugin's local settings of that time. */
type StoredContext = JobContext & { settings?: unknown };
type StoredJob = Omit<GenerationJob, keyof JobContext> & { contextRef: string };
export interface JobIndex {
  version: 2;
  jobs: StoredJob[];
}

export class AutomaticJobsStorageError extends Error {
  constructor(cause: unknown) {
    super(
      "魔女画匣任务保存失败，请确认 Risu 页面与本机服务连接正常后重试。任务已保留在当前页面，未继续提交绘图。",
      { cause },
    );
    this.name = "AutomaticJobsStorageError";
  }
}

/**
 * Arrays from before 2.5.2 remain readable; the local settings they repeated in
 * every record are dropped. V2 commits contexts before the small index.
 */
export function expandJobIndex(
  value: GenerationJob[] | JobIndex,
  context: (ref: string) => JobContext,
): GenerationJob[] {
  if (Array.isArray(value))
    return value.map((job) => {
      const record = job as GenerationJob & { settings?: unknown };
      delete record.settings;
      return record;
    });
  if (value.version !== 2 || !Array.isArray(value.jobs))
    throw new Error("魔女画匣任务文件版本无法读取，原文件已保留");
  return value.jobs.map(({ contextRef, ...job }) => ({
    ...job,
    ...structuredClone(context(contextRef)),
  }));
}

const stores = new WeakMap<Storage, ReturnType<typeof createJobStorage>>();
export function jobStorage(storage: Storage) {
  let store = stores.get(storage);
  if (!store) {
    store = createJobStorage(storage);
    stores.set(storage, store);
  }
  return store;
}

function createJobStorage(storage: Storage) {
  const contexts = new Map<string, JobContext>();
  const references = new Map<string, string>();
  const committed = new Set<string>();
  const filename = (ref: string) => "automatic-context-" + ref;
  async function retry<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch {
      // Saving the same immutable context/index is idempotent, unlike drawing.
      await new Promise((resolve) => setTimeout(resolve, 250));
      return action();
    }
  }
  return {
    async read(): Promise<GenerationJob[]> {
      const value = await retry(() =>
        storage.read<GenerationJob[] | JobIndex>("automatic-jobs"),
      );
      if (!value) return [];
      if (!Array.isArray(value) && value.version === 2) {
        const refs = [...new Set(value.jobs.map((job) => job.contextRef))];
        // Bound parallel reads so a large restored queue does not flood Risu.
        for (let offset = 0; offset < refs.length; offset += 8) {
          await Promise.all(
            refs.slice(offset, offset + 8).map(async (ref) => {
              const stored = await retry(() =>
                storage.read<StoredContext>(filename(ref)),
              );
              if (!stored)
                throw new Error("魔女画匣任务的正文快照缺失，原任务文件已保留");
              // Only the reply and the status before it are read. A snapshot that also holds
              // settings stays in use under its own name, so nothing is rewritten or orphaned.
              contexts.set(ref, {
                pair: stored.pair,
                ...(stored.statusBefore === undefined
                  ? {}
                  : { statusBefore: stored.statusBefore }),
              });
              references.set(JSON.stringify(contexts.get(ref)), ref);
              committed.add(ref);
            }),
          );
        }
      }
      const jobs=expandJobIndex(value, (ref) => contexts.get(ref)!);
      for(const job of jobs){
        if(job.source?.characterId!==academy||!job.pair?.rawAssistantMessage)continue;
        const raw=job.pair.rawAssistantMessage,close="</UpdateVariable>",at=raw.lastIndexOf(close),cut=at<0?0:at+close.length;
        job.pair.rawAssistantMessage=raw.slice(0,cut)+raw.slice(cut).replace(/<statusData>[uc]\|[^<>]*?<\/statusData>/g,"");
        delete job.statusBefore;
      }
      return jobs;
    },
    async write(jobs: GenerationJob[]) {
      try {
        const rows: StoredJob[] = [];
        for (const { pair, statusBefore, ...job } of jobs) {
          const context: JobContext =
            statusBefore === undefined ? { pair } : { pair, statusBefore };
          const serialized = JSON.stringify(context);
          let ref = references.get(serialized);
          if (!ref) {
            ref = await digestHex(serialized);
            references.set(serialized, ref);
          }
          if (!committed.has(ref)) {
            await retry(() => storage.write(filename(ref), context));
            committed.add(ref);
          }
          rows.push({ ...job, contextRef: ref });
        }
        await retry(() =>
          storage.write("automatic-jobs", {
            version: 2,
            jobs: rows,
          } satisfies JobIndex),
        );
      } catch (error) {
        throw new AutomaticJobsStorageError(error);
      }
    },
  };
}
