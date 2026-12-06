import { expect, test, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import type { GenerationJob } from "../src/domain/types";

const fakeToken = "fixture-consumer-token-0000";
const line = "A red paper boat floats across a lake under a sunrise.";
const reply = `${line}\r\n\r\n<think>\r\nHIDDEN\r\n</think>\r\n\r\nThe pines reflect in the water.`;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5ywAAAAASUVORK5CYII=",
  "base64",
);
const contentType = "application/vnd.witch-paintbox.v1";

function packet(value: object, blobs: Buffer[] = []) {
  const manifest = Buffer.from(
    JSON.stringify({
      value,
      blobs: blobs.map(({ length }) => ({ size: length, type: "image/png" })),
    }),
  );
  const header = Buffer.alloc(4);
  header.writeUInt32BE(manifest.length);
  return Buffer.concat([header, manifest, ...blobs]);
}

const snapshot = (page: Page) => page.evaluate(() => window.harness.snapshot());
const jobs = async (page: Page): Promise<GenerationJob[]> =>
  JSON.parse((await snapshot(page)).files["automatic-jobs"] ?? "[]");
/** Request bodies the plugin sent to one service endpoint. */
const requests = async (page: Page, path: string) =>
  (await snapshot(page)).calls
    .filter(
      (call) =>
        call.kind === "paintbox" &&
        (call.payload as { path: string }).path === path,
    )
    .map(
      (call) =>
        (call.payload as { body: Record<string, unknown> }).body as {
          original?: string;
          risu?: { cardId: string; automatic: boolean };
          status?: { reply?: string; before?: string };
          input?: { scene?: string };
        },
    );

/** The stored pictures the plugin read back from the service's history. */
const readBacks = async (page: Page) =>
  (await snapshot(page)).calls
    .filter(
      (call) =>
        call.kind === "paintbox" &&
        (call.payload as { path: string }).path === "/v1/history/image",
    )
    .map((call) => {
      const request = call.payload as {
        retainResult: boolean;
        body: { id: string };
      };
      return { id: request.body.id, retained: request.retainResult };
    });

/** Where the mock plans its two pictures, as offsets into the raw reply. */
const boatPlan: [number, number] = [line.length + 2, reply.length];

async function mockService(page: Page, planned = boatPlan) {
  await page.route("**/e2e-paintbox/v1/**", async (route) => {
    const endpoint = new URL(route.request().url()).pathname.split("/").at(-1);
    if (endpoint === "health")
      return route.fulfill({ json: { version: 3, revision: "configured" } });
    if (endpoint === "preferences")
      return route.fulfill({ json: { enabled: true } });
    // A picture that attaches without the asset kept at drawing time is read back from the history.
    if (endpoint === "image") {
      const { id } = route.request().postDataJSON();
      return route.fulfill({
        contentType,
        body: packet({ entries: [{ id }] }, [png]),
      });
    }
    const body = route.request().postDataJSON();
    if (endpoint === "plan") {
      expect(body.original).not.toContain("HIDDEN");
      expect(body.risu.cardId).toBe("char-A");
      expect(body.maxImages).toBeUndefined();
      expect(body.draw).toBeUndefined();
      return route.fulfill({
        contentType,
        body: packet({
          added: [
            {
              start: planned[0],
              sourceOffset: planned[0],
              summary: "Paper boat",
              prompt: "red paper boat, lake",
            },
            {
              start: planned[1] + 60,
              sourceOffset: planned[1],
              summary: "Pine reflections",
              prompt: "pine tree reflections, lake",
            },
          ],
        }),
      });
    }
    expect(endpoint).toBe("images");
    expect(["red paper boat, lake", "pine tree reflections, lake"]).toContain(
      body.input.scene,
    );
    return route.fulfill({
      contentType,
      body: packet({ history: { id: body.history.id } }, [png]),
    });
  });
}

async function installFixture(page: Page) {
  await page.goto("/e2e/fixture/");
  await page.getByLabel("Risu 专用服务令牌").fill(fakeToken);
  await page.getByRole("button", { name: "测试并保存服务连接" }).click();
  await expect(
    page.getByText("已连接魔女画匣独立服务", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("navigation").getByRole("button")).toHaveText([
    "服务连接",
    "配图",
  ]);
}

const attached = (page: Page) =>
  jobs(page).then((list) =>
    list.filter((job) => job.attachmentState === "attached"),
  );

test("Risu automatically draws every planned image once and attaches them after the reply", async ({
  page,
}) => {
  await mockService(page);
  await installFixture(page);
  await page.evaluate((text) => {
    window.harness.emitRaw(text);
    window.harness.emitRaw(text);
  }, reply);
  await expect.poll(async () => (await attached(page)).length).toBe(2);
  const [original, second] = await jobs(page);
  expect(original).toMatchObject({
    awaitingClick: false,
    summaryAttached: true,
    state: "complete",
  });
  expect(second).toMatchObject({ awaitingClick: false, state: "complete" });
  const state = await snapshot(page);
  // Only work that must not run twice stays in the host's small table of kept requests.
  const repeatable = new Set(["/v1/history/image", "/v1/risu/portraits"]);
  for (const call of state.calls.filter(({ kind }) => kind === "paintbox")) {
    const request = call.payload as {
      path: string;
      method: string;
      retainResult: boolean;
    };
    expect(request.retainResult).toBe(
      request.method === "POST" && !repeatable.has(request.path),
    );
  }
  expect(state.attachments[0]).toMatchObject({
    expectedRawMessageText: reply,
    images: [
      { alt: "Paper boat", offset: line.length, planned: true, path: "" },
      {
        alt: "Pine reflections",
        offset: reply.length,
        planned: true,
        path: "",
      },
    ],
  });
  for (const job of [original, second])
    expect(state.attachments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          replaceImageIds: expect.arrayContaining([job.id + ":0"]),
        }),
      ]),
    );
  await page.reload();
  await expect(
    page.getByRole("button", { name: "服务连接", exact: true }),
  ).toBeVisible();
  await page.evaluate((text) => window.harness.emitRaw(text), reply);
  await expect.poll(async () => (await jobs(page)).length).toBe(2);
  const finished = await snapshot(page);
  const plans = await requests(page, "/v1/plan");
  expect(plans).toHaveLength(1);
  expect(plans[0].risu).toEqual({ cardId: "char-A", automatic: true });
  expect(await requests(page, "/v1/images")).toHaveLength(2);
  expect(finished.calls.filter(({ kind }) => kind === "fetch")).toEqual([]);
});

test("only the story reaches planning when a preset wraps it in other blocks", async ({
  page,
}) => {
  const pines = "The pines reflect in the water.";
  const outlined = [
    "<Thoughts>",
    "REASONING",
    "</Thoughts>",
    "<build>",
    "OUTLINE: the boat drifts past, then the pines.",
    "</build>",
    "<content>",
    line,
    pines,
    "</content>",
    "<statusData>time:10:45|",
    "<parallel_world>",
    "ELSEWHERE: a girl reads in the library.",
    "</parallel_world>",
    "<critique>",
    "REVIEW: the pacing was slow.",
    "</critique>",
  ].join("\r\n");
  const endOf = (text: string) => outlined.indexOf(text) + text.length;
  await mockService(page, [endOf(line) + 2, endOf(pines)]);
  await installFixture(page);
  await page.evaluate((text) => window.harness.emitRaw(text), outlined);
  await expect.poll(async () => (await attached(page)).length).toBe(2);
  // The two story lines are all the service sees, at their original offsets.
  const [plan] = await requests(page, "/v1/plan");
  const original = plan?.original ?? "";
  expect(original.split("\r\n").filter((row) => row.trim())).toEqual([
    line,
    pines,
  ]);
  expect(original).toHaveLength(endOf(pines));
  expect(original.indexOf(line)).toBe(outlined.indexOf(line));
  // A status block the reply never closes is dropped with the rest of it.
  expect(plan?.status).toBeUndefined();
  expect((await snapshot(page)).attachments[0]).toMatchObject({
    expectedRawMessageText: outlined,
    images: [
      { alt: "Paper boat", offset: endOf(line), planned: true, path: "" },
      {
        alt: "Pine reflections",
        offset: endOf(pines),
        planned: true,
        path: "",
      },
    ],
  });
});

test("the status blocks of a reply and of the reply before it reach planning beside the story", async ({
  page,
}) => {
  const pines = "The pines reflect in the water.";
  const replyStatus =
    "<statusData>c|varId:phoebe|equipment:婚纱、白头纱</statusData>";
  const earlierStatus =
    "<statusData>c|varId:phoebe|equipment:教士服</statusData>";
  const wrapped = [line, pines, replyStatus].join("\r\n");
  const endOf = (text: string) => wrapped.indexOf(text) + text.length;
  await mockService(page, [endOf(line) + 2, endOf(pines)]);
  await installFixture(page);
  await page.evaluate(
    ({ reply, earlier }) => window.harness.emitRaw(reply, "reply-1", earlier),
    { reply: wrapped, earlier: "OLDER_ASSISTANT\r\n" + earlierStatus },
  );
  await expect.poll(async () => (await attached(page)).length).toBe(2);
  // The story is unchanged and the status blocks travel beside it, never inside it.
  const first = (await requests(page, "/v1/plan"))[0];
  const planned = first?.original ?? "";
  expect(planned.split("\r\n").filter((row) => row.trim())).toEqual([
    line,
    pines,
  ]);
  expect(first?.status).toEqual({ reply: replyStatus, before: earlierStatus });
  // The saved context keeps the earlier status next to the reply.
  const files = await page.evaluate(() => window.harness.rawSnapshot().files);
  const snapshots = Object.keys(files).filter((name) =>
    name.startsWith("automatic-context-"),
  );
  expect(snapshots.length).toBeGreaterThan(0);
  for (const name of snapshots)
    expect(JSON.parse(files[name]).statusBefore).toBe(earlierStatus);
  // A request made by hand carries only the display text and reads both back from the chat.
  const result = await page.evaluate(() =>
    window.harness.request("replace", true),
  );
  expect(result).toMatchObject({ accepted: true });
  await expect
    .poll(async () => (await requests(page, "/v1/plan")).length)
    .toBe(2);
  expect((await requests(page, "/v1/plan"))[1]?.status).toEqual({
    reply: replyStatus,
    before: earlierStatus,
  });
});

test("a plan that waits for a reload still carries the earlier status saved with its reply", async ({
  page,
}) => {
  const earlierStatus =
    "<statusData>c|varId:phoebe|equipment:教士服</statusData>";
  const prose = [line, "The pines reflect in the water."].join("\r\n\r\n");
  await mockService(page, [line.length + 2, prose.length]);
  await installFixture(page);
  await page.evaluate(
    async ({ prose, earlierStatus }) => {
      const ref = "c".repeat(64);
      await window.risuai.writeServerFile(
        "automatic-context-" + ref,
        JSON.stringify({
          pair: {
            userMessage: "USER",
            assistantMessage: prose,
            rawAssistantMessage: prose,
          },
          statusBefore: earlierStatus,
        }),
      );
      await window.risuai.writeServerFile(
        "automatic-jobs",
        JSON.stringify({
          version: 2,
          jobs: [
            {
              id: "waiting-0",
              contextRef: ref,
              createdAt: 1,
              manual: true,
              state: "pending",
              source: {
                character: "角色 A",
                chat: "E2E 聊天",
                characterId: "char-A",
                chatId: "chat-A",
                characterIndex: 0,
                chatIndex: 0,
              },
              messageId: "reply-9",
              messageIndex: 3,
              files: [],
            },
          ],
        }),
      );
    },
    { prose, earlierStatus },
  );
  await page.reload();
  await expect
    .poll(async () => (await requests(page, "/v1/plan")).length)
    .toBe(1);
  // This reply closes no status block of its own, so only the earlier one is sent.
  expect((await requests(page, "/v1/plan"))[0]?.status).toEqual({
    before: earlierStatus,
  });
});

test("regenerating one picture reuses its saved prompt and replaces only that picture", async ({
  page,
}) => {
  await mockService(page);
  await installFixture(page);
  await page.evaluate((text) => window.harness.emitRaw(text), reply);
  await expect.poll(async () => (await attached(page)).length).toBe(2);
  const [boat, pines] = await jobs(page);
  const result = await page.evaluate(
    (imageId) => window.harness.request("regenerate", true, imageId),
    boat.id + ":0",
  );
  expect(result).toMatchObject({ accepted: true });
  await expect
    .poll(
      async () =>
        (await jobs(page)).find((job) => job.id === result?.jobId)
          ?.attachmentState,
    )
    .toBe("attached");
  const after = await jobs(page);
  const replacement = after.find((job) => job.id === result?.jobId);
  expect(replacement).toMatchObject({
    state: "complete",
    manual: true,
    retryOf: boat.id,
    replacesImageId: boat.id + ":0",
  });
  expect(after.find((job) => job.id === boat.id)?.supersededBy).toBe(
    replacement?.id,
  );
  expect(
    after.find((job) => job.id === pines.id)?.supersededBy,
  ).toBeUndefined();
  // Only the chosen picture is drawn again, from the prompt saved with it.
  expect(await requests(page, "/v1/plan")).toHaveLength(1);
  const draws = await requests(page, "/v1/images");
  expect(draws).toHaveLength(3);
  expect(draws[2].input?.scene).toBe("red paper boat, lake");
  expect((await snapshot(page)).attachments.at(-1)).toMatchObject({
    replaceImageIds: expect.arrayContaining([
      replacement!.id + ":0",
      boat.id + ":0",
    ]),
  });
});

test("filling the latest reply reuses its finished pictures", async ({
  page,
}) => {
  await mockService(page);
  await installFixture(page);
  await page.evaluate((text) => window.harness.emitRaw(text), reply);
  await expect.poll(async () => (await attached(page)).length).toBe(2);
  await page.getByRole("button", { name: "配图", exact: true }).click();
  await page
    .getByRole("button", { name: "为最新已完成回复自动配图（去重）" })
    .click();
  await expect(page.getByRole("status")).toHaveText("已确认最新回复的配图任务");
  expect(await jobs(page)).toHaveLength(2);
  expect(await requests(page, "/v1/plan")).toHaveLength(1);
  expect(await requests(page, "/v1/images")).toHaveLength(2);
});

test("replanning a reply draws a new set and replaces the old pictures in one step", async ({
  page,
}) => {
  await mockService(page);
  await installFixture(page);
  await page.evaluate((text) => window.harness.emitRaw(text), reply);
  await expect.poll(async () => (await attached(page)).length).toBe(2);
  const result = await page.evaluate(() =>
    window.harness.request("replace", true),
  );
  expect(result).toMatchObject({ accepted: true });
  await expect
    .poll(
      async () =>
        (await jobs(page)).filter(
          (job) => job.replaceReplyImages && job.attachmentState === "attached",
        ).length,
    )
    .toBe(2);
  const after = await jobs(page);
  expect(after.filter((job) => job.supersededBy)).toHaveLength(2);
  expect(after.filter((job) => !job.supersededBy)).toHaveLength(2);
  const final = await snapshot(page);
  expect(final.attachments.at(-1)).toMatchObject({
    replaceAll: true,
  });
  // The old pictures stay until the new set lands: nothing is ever replaced by an empty list.
  expect(
    final.attachments.every(
      (item) => (item as { images: unknown[] }).images.length > 0,
    ),
  ).toBe(true);
  const plans = await requests(page, "/v1/plan");
  expect(plans).toHaveLength(2);
  expect(plans[1].risu).toEqual({ cardId: "char-A", automatic: false });
  expect(await requests(page, "/v1/images")).toHaveLength(4);
  // Each picture's asset was saved as it arrived: the whole batch attaches without a read-back.
  expect(await readBacks(page)).toHaveLength(0);
  expect(after.map((job) => job.imageAssets)).toEqual([
    ["assets/image-1.png"],
    ["assets/image-2.png"],
    ["assets/image-3.png"],
    ["assets/image-4.png"],
  ]);
});

test("pictures that finished without their asset are read back from the history when they attach", async ({
  page,
}) => {
  await mockService(page);
  await installFixture(page);
  await page.evaluate(() =>
    window.risuai.writeServerFile(
      "automatic-jobs",
      JSON.stringify(
        ["boat", "pines"].map((name, order) => ({
          id: "unkept-" + name,
          createdAt: order + 1,
          eventKey: "unkept-event",
          manual: true,
          messageId: "reply-1",
          messageIndex: 3,
          source: {
            character: "角色 A",
            chat: "E2E 聊天",
            characterId: "char-A",
            chatId: "chat-A",
            characterIndex: 0,
            chatIndex: 0,
          },
          pair: {
            userMessage: "LATEST_USER",
            assistantMessage: "LATEST_ASSISTANT",
          },
          state: "complete",
          modelRequestState: "complete",
          files: [{ filename: "paintbox.png", subfolder: "", type: "output" }],
          serviceImageId: "stored-" + name,
          illustrationBatch: "unkept-batch",
          illustrationOrder: order,
          replaceReplyImages: true,
          awaitingClick: false,
          summaryAttached: false,
          illustration: { at: "10", offset: 10, summary: name, prompt: name },
        })),
      ),
    ),
  );
  await page.reload();
  await expect.poll(async () => (await attached(page)).length).toBe(2);
  const read = await readBacks(page);
  expect(read.map((request) => request.id)).toEqual([
    "stored-boat",
    "stored-pines",
  ]);
  // Reading a stored picture again costs nothing, so the host keeps no result for it.
  expect(read.every((request) => !request.retained)).toBe(true);
  expect((await jobs(page)).map((job) => job.imageAssets)).toEqual([
    ["assets/image-1.png"],
    ["assets/image-2.png"],
  ]);
  // A picture that is already made is neither planned nor drawn again.
  expect(await requests(page, "/v1/plan")).toHaveLength(0);
  expect(await requests(page, "/v1/images")).toHaveLength(0);
});

test("real Paintbox planning, NovelAI PNG and Risu attachment", async ({
  page,
}) => {
  const token = process.env.RISU_PAINTBOX_LIVE_TOKEN;
  const output = process.env.RISU_PAINTBOX_LIVE_OUTPUT;
  test.skip(
    !token || !output,
    "requires an explicitly enabled local live test",
  );
  test.setTimeout(300_000);
  await page.route("**/e2e-paintbox/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace(
      "/e2e-paintbox",
      "",
    );
    const response = await fetch("http://127.0.0.1:4783" + path, {
      method: route.request().method(),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: route.request().postData() ?? undefined,
      signal: AbortSignal.timeout(270_000),
    });
    await route.fulfill({
      status: response.status,
      contentType: response.headers.get("content-type") ?? undefined,
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
  await installFixture(page);
  await page.evaluate((text) => window.harness.emitRaw(text), line);
  let terminal: GenerationJob | undefined;
  await expect
    .poll(
      async () => {
        terminal = (await jobs(page)).find(
          (job) => job.state === "error" || job.attachmentState === "attached",
        );
        return Boolean(terminal);
      },
      { timeout: 260_000 },
    )
    .toBe(true);
  expect(terminal, terminal?.error ?? terminal?.attachmentError).toMatchObject({
    state: "complete",
    attachmentState: "attached",
  });
  expect(terminal?.serviceImageId).toBeTruthy();
  const response = await fetch("http://127.0.0.1:4783/v1/history/image", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ id: terminal?.serviceImageId }),
  });
  expect(response.ok).toBe(true);
  const bytes = Buffer.from(await response.arrayBuffer());
  const image = bytes.subarray(4 + bytes.readUInt32BE());
  expect(image.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  await writeFile(output!, image);
});
