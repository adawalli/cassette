import { describe, expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createGranolaSync, startGranolaPolling, type GranolaJob } from "../src/granola";
import {
  createGranolaClient,
  GranolaHttpError,
  type GranolaClient,
  type GranolaNote,
} from "../src/granola-api";
import { archivePath } from "../src/granola-transcript";
import type { LlmClient } from "../src/llm";
import { runBackfill, runService, scanInputFiles } from "../src/service";
import { baseConfig, fileExists, installTempDirCleanup, makeTempDir } from "./helpers";

installTempDirCleanup();

const DAY = 86_400_000;
const start = new Date(2030, 1, 8, 14).getTime(); // Friday, local time
const owner = "owner@example.com";
const timestamp = (days: number) => new Date(start + DAY * days).toISOString();
const signal = new AbortController().signal;
const segment = {
  text: "Hello",
  speaker: { name: "Lee", source: "speaker" },
  start_time: timestamp(-1),
};
const note = (id: string, days = -1, email = owner): GranolaNote => ({
  id,
  owner: { email },
  created_at: timestamp(days),
  updated_at: timestamp(days),
});

async function fixture() {
  const root = await makeTempDir();
  const stateDir = await makeTempDir();
  const cfg = { ...baseConfig(root), granola: { owner_email: owner, poll_interval_ms: 300_000 } };
  const clock = { now: start };
  const notes = [note("not_a")];
  const lists: (number | undefined)[] = [];
  const fetched: string[] = [];
  const details: string[] = [];
  const client: GranolaClient = {
    async *listNotes(after) {
      lists.push(after);
      for (const row of notes) {
        if (after === undefined || Date.parse(row.updated_at) > after) yield row;
      }
    },
    async getNote(id) {
      details.push(id);
      return { ...notes.find((row) => row.id === id)!, title: "Team Sync" };
    },
    async getTranscript(id) {
      fetched.push(id);
      return [segment];
    },
  };
  const deps = { client, now: () => clock.now, stateDir };
  const jobs: { file: string; job: GranolaJob }[] = [];
  const create = () => createGranolaSync(cfg, (file, job) => jobs.push({ file, job }), deps);
  const inputs: string[] = [];
  const llmClient: LlmClient = {
    async generate(_, input) {
      inputs.push(input);
      return "Step " + inputs.length;
    },
  };
  const run = async (llm = llmClient) => {
    const service = await runService(cfg, { llmClient: llm, granola: deps });
    try {
      await service.onIdle();
    } finally {
      service.stop();
      await service.onIdle();
    }
  };
  return {
    root,
    cfg,
    clock,
    notes,
    lists,
    fetched,
    details,
    client,
    deps,
    jobs,
    create,
    inputs,
    llmClient,
    run,
  };
}

describe("Granola synchronization", () => {
  test("checks ownership before download and applies seven days to meeting time, including prepared notes", async () => {
    const f = await fixture();
    f.notes.push(
      note("not_old", -8),
      note("not_edge", -7, owner.toUpperCase()),
      note("not_prepared", -20),
      note("not_other", -1, "shared@example.com"),
      { ...note("not_deleted"), deleted_at: timestamp(-1) },
      { ...note("not_unknown"), owner: null },
      note("not_changed"),
      note("not_a"),
    );
    const original = f.client.getNote;
    f.client.getNote = async (id, s) => {
      const result = await original(id, s);
      if (id === "not_changed") return { ...result, owner: null };
      if (id === "not_prepared")
        return { ...result, calendar_event: { scheduled_start_time: timestamp(-2) } };
      return result;
    };
    const sync = await f.create();
    await sync.poll(signal);
    expect(f.details).toEqual(["not_a", "not_old", "not_edge", "not_prepared", "not_changed"]);
    expect(f.fetched).toEqual(["not_a", "not_edge", "not_prepared"]);
    expect(f.jobs.map((j) => path.relative(f.root, j.file))).toEqual([
      "2030/02-04/2030-02-07 Team Sync.granola.json",
      "2030/01-28/2030-02-01 Team Sync.granola.json",
      "2030/02-04/2030-02-06 Team Sync.granola.json",
    ]);
    const raw = JSON.parse(await readFile(f.jobs[0]!.file, "utf8"));
    expect(raw).toEqual({ format: "cassette/granola-v1", note_id: "not_a", transcript: [segment] });
    expect(await scanInputFiles(f.cfg)).toEqual([]);
  });

  test("catches up after ten days offline, rechecks late summaries, and ignores edits by ID", async () => {
    const f = await fixture();
    const sync = await f.create();
    await sync.poll(signal);
    await f.jobs[0]!.job.complete();
    f.clock.now += 300_000;
    f.notes.push(note("not_late", -2));
    await sync.poll(signal);
    expect(f.fetched).toEqual(["not_a"]);
    expect(f.lists[1]).toBe(start - 60_000);
    f.clock.now = start + 10 * DAY;
    f.notes[0]!.updated_at = timestamp(9);
    f.notes.push(note("not_missed", 1), note("not_recent", 9), note("not_ancient", -21));
    const restarted = await f.create();
    await restarted.recover();
    await restarted.poll(signal);
    expect(f.fetched).toEqual(["not_a", "not_late", "not_missed", "not_recent"]);
    expect(f.lists[2]).toBeUndefined();
    await Promise.all(f.jobs.slice(1).map(({ job }) => job.complete()));
    const again = await f.create();
    await again.recover();
    expect(f.jobs.length).toBe(4);
  });

  test("keeps the checkpoint on failed pages and empty results, without blocking other notes", async () => {
    const f = await fixture();
    f.notes.push(note("not_empty"), note("not_good"));
    const original = f.client.getTranscript;
    f.client.getTranscript = async (id) => {
      if (id === "not_a") throw new Error("connection lost on page two");
      if (id === "not_empty") return [];
      return [segment];
    };
    const sync = await f.create();
    await sync.poll(signal);
    expect(f.jobs.map((j) => j.job.id)).toEqual(["not_good"]);
    expect(await readdir(path.dirname(f.jobs[0]!.file))).toEqual([
      "2030-02-07 Team Sync.granola.json",
    ]);
    f.client.getTranscript = original;
    await sync.poll(signal);
    expect(f.lists).toEqual([undefined, undefined]);
    expect(f.jobs.map((j) => j.job.id)).toEqual(["not_good", "not_a", "not_empty"]);
    expect(new Set(f.jobs.map((j) => j.file)).size).toBe(3);
  });

  test("keeps the initial cutoff across failed requests and cancels without advancing it", async () => {
    const f = await fixture();
    const original = f.client.getTranscript;
    f.client.getTranscript = async () => {
      throw new GranolaHttpError(403);
    };
    await expect((await f.create()).poll(signal)).rejects.toThrow("403");
    f.clock.now += 10 * DAY;
    const controller = new AbortController();
    f.client.getTranscript = async () => {
      controller.abort();
      return [segment];
    };
    await expect((await f.create()).poll(controller.signal)).rejects.toThrow();
    expect(f.jobs).toHaveLength(0);
    f.client.getTranscript = original;
    await (await f.create()).poll(signal);
    expect(f.jobs).toHaveLength(1);
  });

  test("detects a damaged state file instead of resetting completed IDs", async () => {
    const f = await fixture();
    await f.create();
    const [file] = await readdir(f.deps.stateDir);
    await writeFile(path.join(f.deps.stateDir, file!), "broken");
    await expect(f.create()).rejects.toThrow("Cannot read Granola sync state");
  });

  test("retries an interrupted publish and keeps progress separate for each owner", async () => {
    const f = await fixture();
    const sync = await f.create();
    await sync.poll(signal);
    // Reproduce the on-disk state between reserving a path and publishing the JSON.
    const stateFile = path.join(f.deps.stateDir, (await readdir(f.deps.stateDir))[0]!);
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    state.notes.not_a.file = "2030/02-04/missing.granola.json";
    await writeFile(stateFile, JSON.stringify(state));
    const restarted = await f.create();
    await restarted.recover();
    await restarted.poll(signal);
    expect(f.fetched).toEqual(["not_a", "not_a"]);
    await f.jobs[1]!.job.complete();
    f.cfg.granola.owner_email = "another@example.com";
    f.notes.push(note("not_b", -1, "another@example.com"));
    await (await f.create()).poll(signal);
    expect(f.fetched).toEqual(["not_a", "not_a", "not_b"]);
    expect(await readdir(f.deps.stateDir)).toHaveLength(2);
  });

  test("sanitizes remote titles for paths and hooks, and avoids local source or output collisions", async () => {
    const f = await fixture();
    const date = new Date(start);
    const unsafe = await archivePath(f.cfg, date, "../a/$(say hi); 'quote' \n`bad`", "not_x");
    expect(unsafe).toBe("2030/02-04/2030-02-08 .. a say hi quote bad.granola.json");
    const long = await archivePath(f.cfg, date, "界".repeat(300), "not_x");
    expect(Buffer.byteLength(path.basename(long))).toBeLessThan(256);
    await Bun.write(path.join(f.root, "2030/02-04/2030-02-08 Meeting.md"), "mine");
    expect(await archivePath(f.cfg, date, null, "not_x")).toEndWith("Meeting not_x.granola.json");
  });
});

describe("Granola in watch mode", () => {
  test("an interrupted second page never publishes a partial transcript or reaches the LLM", async () => {
    const f = await fixture();
    const responses = [
      { notes: f.notes, hasMore: false },
      { ...f.notes[0], title: "Planning" },
      { transcript: [segment], cursor: "next", hasMore: true },
    ];
    const last = { text: "Goodbye", speaker: { attribution: "me" }, end_time: timestamp(-1) };
    const pages: unknown[] = [
      ...responses,
      { hasMore: false }, // Interrupted response, missing transcript.
      ...responses,
      { transcript: [last], hasMore: false },
    ];
    f.deps.client = createGranolaClient({ GRANOLA_API_KEY: "fake-test-token" }, async () =>
      Response.json(pages.shift()),
    );
    await f.run();
    expect(await readdir(f.root)).toEqual([]);
    expect(f.inputs).toHaveLength(0);
    await f.run();
    const stem = path.join(f.root, "2030/02-04/2030-02-07 Planning");
    const raw = JSON.parse(await readFile(stem + ".granola.json", "utf8"));
    expect(raw.transcript).toEqual([segment, last]);
    expect(f.inputs).toEqual(["Recording date: 2030-02-07\n\nLee: Hello\nMe: Goodbye"]);
    expect(await readFile(stem + ".md", "utf8")).toBe("Step 1");
    expect(pages).toHaveLength(0);
  });

  test("retained archives survive disabling Granola without affecting unrelated local JSON", async () => {
    const f = await fixture();
    await f.run();
    const ordinary = baseConfig(f.root);
    ordinary.output.overwrite = true;
    const source = path.join(f.root, "2030/02-04/2030-02-07 Team Sync.granola.json");
    await writeFile(
      path.join(f.root, "unrelated.granola.json"),
      JSON.stringify({ segments: ["local"] }),
    );
    await runBackfill(ordinary, { llmClient: f.llmClient });
    expect(await fileExists(source)).toBe(true);
    expect(f.inputs.length).toBe(2);
    expect(f.inputs[1]).toContain("local");
    expect(await fileExists(path.join(f.root, "unrelated.granola.md"))).toBe(true);
  });

  test("a Granola copy never overwrites an existing note with the same title", async () => {
    const f = await fixture();
    const out = await makeTempDir();
    await writeFile(path.join(out, "Team Sync.md"), "previous meeting");
    f.cfg.output.copy_to = out;
    f.cfg.output.copy_filename = "{{title}}";
    await f.run({ generate: async () => "---\ntitle: Team Sync\n---\nUpdated" });
    expect(await readFile(path.join(out, "Team Sync.md"), "utf8")).toBe("previous meeting");
    expect(await readFile(path.join(out, "Team Sync not_a.md"), "utf8")).toContain("Updated");
  });

  test("pausing the LLM stops the next API request and preserves local work", async () => {
    const f = await fixture();
    const waiting = Promise.withResolvers<void>();
    let aborted = false;
    f.client.listNotes = async function* (_, abort) {
      yield note("not_a");
      waiting.resolve();
      await new Promise<void>((resolve) =>
        abort.addEventListener(
          "abort",
          () => {
            aborted = true;
            resolve();
          },
          { once: true },
        ),
      );
    };
    await f.run({
      generate: async () => {
        await waiting.promise;
        throw new Error("blocked");
      },
    });
    expect(aborted).toBe(true);
    expect(
      await fileExists(path.join(f.root, "2030/02-04/2030-02-07 Team Sync.granola.json")),
    ).toBe(true);
  });
  test("uses existing steps, copy and hooks once, even after restart with overwrite enabled", async () => {
    const f = await fixture();
    const out = await makeTempDir();
    const hookLog = path.join(out, "hooks.log");
    f.cfg.steps = [
      { name: "one", prompt: "clean", suffix: ".clean.md", notify: true },
      { name: "two", prompt: "summarize", suffix: ".summary.md" },
    ];
    f.cfg.output = { ...f.cfg.output, overwrite: true, copy_to: out };
    f.cfg.on_complete = { command: `echo "{{output}}" >> "${hookLog}"`, timeout_ms: 1000 };
    await f.run();
    const stem = path.join(f.root, "2030/02-04/2030-02-07 Team Sync");
    const copy = path.join(out, "2030-02-07 Team Sync.md");
    expect(f.inputs).toEqual(["Recording date: 2030-02-07\n\nLee: Hello", "Step 1"]);
    expect(await readFile(stem + ".clean.md", "utf8")).toBe("Step 1");
    expect(await readFile(stem + ".summary.md", "utf8")).toBe("Step 2");
    expect(await readFile(copy, "utf8")).toBe("Step 2");
    await writeFile(copy, "hand edited");
    f.notes[0]!.updated_at = timestamp(1);
    await f.run();
    await runBackfill(f.cfg, { llmClient: f.llmClient, granola: f.deps });
    expect(f.lists.length).toBe(2);
    expect(f.fetched).toEqual(["not_a"]);
    expect(f.inputs.length).toBe(2);
    expect(await readFile(copy, "utf8")).toBe("hand edited");
    expect((await readFile(hookLog, "utf8")).trim().split("\n")).toEqual([
      stem + ".clean.md",
      stem + ".summary.md",
    ]);
  });

  test("pauses on LLM failure and resumes unfinished steps from disk even when Granola is offline", async () => {
    const f = await fixture();
    f.cfg.steps = [
      { name: "one", prompt: "clean", suffix: ".clean.md" },
      { name: "two", prompt: "summarize", suffix: ".summary.md" },
    ];
    f.cfg.output.overwrite = true;
    await f.run({
      async generate(prompt, input) {
        if (prompt === "summarize") throw new Error("upstream offline");
        f.inputs.push(input);
        return "first result";
      },
    });
    const stem = path.join(f.root, "2030/02-04/2030-02-07 Team Sync");
    expect(await fileExists(stem + ".granola.json")).toBe(true);
    expect(await fileExists(stem + ".summary.md")).toBe(false);
    f.client.listNotes = async function* () {
      throw new Error("offline");
    };
    await f.run();
    expect(f.inputs).toEqual(["Recording date: 2030-02-07\n\nLee: Hello", "first result"]);
    expect(f.fetched).toEqual(["not_a"]);
    expect(await readFile(stem + ".summary.md", "utf8")).toBe("Step 2");
  });

  test("keeps normal files working when the API is unavailable and skips network access with --once", async () => {
    const f = await fixture();
    await writeFile(
      path.join(f.root, "regular.json"),
      JSON.stringify({ segments: [{ text: "local" }] }),
    );
    f.client.listNotes = async function* () {
      throw new GranolaHttpError(401);
    };
    await f.run();
    expect(f.inputs[0]).toContain("local");
    await runBackfill(f.cfg, { llmClient: f.llmClient });
    expect(f.inputs).toHaveLength(1);
  });

  test("never overlaps polling and aborts in-flight work during shutdown", async () => {
    const f = await fixture();
    const next = Promise.withResolvers<void>();
    let count = 0,
      cancelled = false;
    f.client.listNotes = async function* (_, s) {
      count++;
      if (count === 1) return;
      next.resolve();
      await new Promise<void>((resolve) =>
        s.addEventListener(
          "abort",
          () => {
            cancelled = true;
            resolve();
          },
          { once: true },
        ),
      );
    };
    const handle = startGranolaPolling(await f.create(), 5);
    try {
      await next.promise;
      await delay(25);
      expect(count).toBe(2);
    } finally {
      handle.stop();
      await handle.onIdle();
    }
    expect(cancelled).toBe(true);
  });
});
