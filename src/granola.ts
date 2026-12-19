import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  GranolaHttpError,
  noteIdSchema,
  type GranolaClient,
  type GranolaNote,
} from "./granola-api";
import { archivePath, GRANOLA_FORMAT } from "./granola-transcript";
import { logger } from "./logger";
import { errorMessage, exists, isEnoent, writeAtomic } from "./paths";
import type { AsyncHandle, ResolvedTranscriberConfig } from "./schemas";

const DAY = 86_400_000;
const timestamp = z.number().int().nonnegative();
const savedState = z.object({
  since: timestamp,
  lastSync: timestamp.optional(),
  lastFullScan: timestamp.optional(),
  notes: z.record(
    noteIdSchema,
    z.union([
      z.literal("done"),
      z.literal("old"), // Legacy entries have no version. Check them once more.
      z.object({ oldVersion: z.string() }),
      z.object({ retryVersion: z.string() }),
      z.object({
        file: z.string().regex(/^\d{4}[/\\]\d\d-\d\d[/\\][\p{L}\p{M}\p{N} ._-]+\.granola\.json$/u),
      }),
    ]),
  ),
});
type State = z.infer<typeof savedState>;

export type GranolaDeps = {
  client: GranolaClient;
  now?: () => number;
  stateDir?: string;
};
export type GranolaJob = { id: string; retry: () => void; complete: () => Promise<void> };
type Enqueue = (file: string, job: GranolaJob) => void;

export class GranolaStateError extends Error {}

async function loadState(file: string, now: number): Promise<State> {
  try {
    return savedState.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if (!isEnoent(error)) throw new GranolaStateError(`Cannot read Granola sync state: ${file}`);
    // Fix the first import boundary even if the very first request fails.
    const initial = { since: now - 7 * DAY, notes: {} };
    await writeAtomic(file, JSON.stringify(initial));
    return initial;
  }
}

export async function createGranolaSync(
  config: ResolvedTranscriberConfig,
  enqueue: Enqueue,
  deps: GranolaDeps,
) {
  if (!config.granola) throw new Error("Missing Granola configuration");
  const { owner_email: owner } = config.granola;
  const { client } = deps;
  const now = deps.now ?? Date.now;
  const root = config.watch.root_dir;
  const key = createHash("sha256")
    .update(await realpath(root))
    .update("\0")
    .update(owner)
    .digest("hex");
  const dir =
    deps.stateDir ??
    path.join(
      process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"),
      "cassette",
      "granola",
    );
  const file = path.join(dir, key + ".state");
  const state = await loadState(file, now());

  // Polling and serial LLM processing can finish in either order. Never let an
  // earlier snapshot replace a newer one, even if a previous write failed.
  let writing = Promise.resolve();
  function save(checkpoint: Pick<State, "lastSync" | "lastFullScan"> = {}) {
    const result = writing.then(async () => {
      try {
        await writeAtomic(file, JSON.stringify({ ...state, ...checkpoint }));
      } catch (error) {
        throw new GranolaStateError(`Cannot save Granola sync state: ${errorMessage(error)}`);
      }
      // Only a published checkpoint may narrow the next poll.
      Object.assign(state, checkpoint);
    });
    writing = result.catch(() => {});
    return result;
  }

  // The saved file entry handles restarts. Only failed jobs need to be
  // requeued while the service is running, even if the API is offline.
  const retries = new Map<string, string>();
  function schedule(id: string, source: string) {
    enqueue(source, {
      id,
      retry: () => {
        retries.set(id, source);
      },
      complete: async () => {
        state.notes[id] = "done";
        await save();
      },
    });
  }

  async function recover() {
    let changed = false;
    for (const [id, entry] of Object.entries(state.notes)) {
      if (typeof entry === "string" || !("file" in entry)) continue;
      const source = path.join(root, entry.file);
      if (await exists(source)) schedule(id, source);
      else {
        // A crash between reserving the name and publishing the source.
        delete state.notes[id];
        state.lastFullScan = undefined;
        changed = true;
      }
    }
    if (changed) await save();
  }

  function owned(note: GranolaNote) {
    return !note.deleted_at && note.owner?.email?.trim().toLowerCase() === owner;
  }

  async function importNote(id: string, signal: AbortSignal) {
    const note = await client.getNote(id, signal);
    if (note.id !== id || !owned(note)) return;
    const when = new Date(note.calendar_event?.scheduled_start_time ?? note.created_at);
    if (when.getTime() < state.since) {
      state.notes[id] = { oldVersion: note.updated_at };
      return;
    }

    const transcript = await client.getTranscript(id, signal);
    if (!transcript.some((item) => item.text.trim()))
      throw new Error("Granola transcript is empty");
    signal.throwIfAborted();
    const relative = await archivePath(config, when, note.title, id);
    const source = path.join(root, relative);
    // Persist the recovery path before publishing the archive.
    state.notes[id] = { file: relative };
    try {
      await save();
      await writeAtomic(
        source,
        JSON.stringify({ format: GRANOLA_FORMAT, note_id: id, transcript }),
      );
    } catch (error) {
      delete state.notes[id];
      throw error;
    }
    if (!signal.aborted) schedule(id, source);
  }

  async function poll(signal: AbortSignal) {
    signal.throwIfAborted();
    for (const [id, source] of retries) {
      retries.delete(id);
      schedule(id, source);
    }
    const started = now();
    // List filters use note timestamps, not the scheduled meeting date. A note
    // created in advance or summarized late may have an older timestamp.
    const full = state.lastFullScan === undefined || started - state.lastFullScan >= DAY;
    const after = full || !state.lastSync ? undefined : state.lastSync - 60_000;
    let completed = false;
    try {
      for await (const note of client.listNotes(after, signal)) {
        signal.throwIfAborted();
        if (!owned(note)) continue;
        const entry = state.notes[note.id];
        if (entry === "done") continue;
        if (entry && entry !== "old") {
          if ("file" in entry) continue;
          if ("oldVersion" in entry && Date.parse(entry.oldVersion) === Date.parse(note.updated_at))
            continue;
          if (
            "retryVersion" in entry &&
            !full &&
            Date.parse(entry.retryVersion) === Date.parse(note.updated_at)
          )
            continue;
        }
        try {
          await importNote(note.id, signal);
        } catch (error) {
          if (error instanceof GranolaStateError) throw error;
          signal.throwIfAborted();
          if (error instanceof GranolaHttpError && [401, 403, 429].includes(error.status))
            throw error;
          // A typed-only note can stay empty forever. Retry on edits or the daily
          // scan, even if Granola never updates the note timestamp.
          state.notes[note.id] = { retryVersion: note.updated_at };
          logger.warn(`[granola] will retry ${note.id}: ${errorMessage(error)}`);
        }
      }
      signal.throwIfAborted();
      completed = true;
    } finally {
      // Preserve classifications on cancellation or list failure. Only a
      // complete traversal above can advance the checkpoints.
      await save(
        completed ? { lastSync: started, lastFullScan: full ? started : state.lastFullScan } : {},
      );
    }
  }

  return { recover, poll };
}

export function startGranolaPolling(
  sync: Awaited<ReturnType<typeof createGranolaSync>>,
  interval: number,
): AsyncHandle {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function run() {
    try {
      await sync.poll(signal);
    } catch (error) {
      const cancelled =
        signal.aborted &&
        (error === signal.reason || (error instanceof Error && error.name === "AbortError"));
      if (!cancelled) logger.error(`[granola] sync failed: ${errorMessage(error)}`);
    }
    if (!signal.aborted)
      timer = setTimeout(() => {
        current = run();
      }, interval);
  }
  let current = run();
  return {
    stop: () => {
      controller.abort();
      clearTimeout(timer);
    },
    onIdle: () => current,
  };
}
