import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { logger } from "./logger";
import { GranolaEnvSchema } from "./schemas";

export const noteIdSchema = z.string().regex(/^not_[a-z0-9]+$/i);

const owner = z.object({ email: z.string().nullish() }).nullish();
const noteSchema = z.object({
  id: noteIdSchema,
  owner,
  created_at: z.iso.datetime({ offset: true }),
  updated_at: z.iso.datetime({ offset: true }),
  deleted_at: z.string().nullish(),
});
const detailSchema = noteSchema.extend({
  title: z.string().nullish(),
  calendar_event: z
    .object({ scheduled_start_time: z.iso.datetime({ offset: true }).nullish().catch(null) })
    .nullish(),
});

// Retain the original items, including timing and any additional speaker metadata.
export const transcriptSchema = z.array(
  z.looseObject({
    text: z.string(),
    speaker: z
      .looseObject({
        name: z.string().nullish(),
        diarization_label: z.string().nullish(),
        attribution: z.string().nullish(),
      })
      .nullish(),
  }),
);

const pageSchema = z.object({ hasMore: z.boolean(), cursor: z.string().nullish() });
const notesPage = pageSchema.extend({ notes: z.array(z.unknown()) });
const transcriptPage = pageSchema.extend({ transcript: transcriptSchema });

export type GranolaNote = z.infer<typeof noteSchema>;
export type GranolaTranscript = z.infer<typeof transcriptSchema>;

export interface GranolaClient {
  listNotes(updatedAfter: number | undefined, signal: AbortSignal): AsyncIterable<GranolaNote>;
  getNote(id: string, signal: AbortSignal): Promise<z.infer<typeof detailSchema>>;
  getTranscript(id: string, signal: AbortSignal): Promise<GranolaTranscript>;
}

export class GranolaHttpError extends Error {
  constructor(readonly status: number) {
    super(
      `Granola HTTP ${status}` +
        (status === 401 || status === 403
          ? " (check GRANOLA_API_KEY and the Personal notes scope)"
          : ""),
    );
  }
}

type Request = (url: URL, init: RequestInit) => Promise<Response>;

export function createGranolaClient(
  env: NodeJS.ProcessEnv = process.env,
  request: Request = fetch,
): GranolaClient {
  const parsed = GranolaEnvSchema.safeParse(env);
  if (!parsed.success) throw new Error("Granola watch mode requires GRANOLA_API_KEY");
  const token = parsed.data.GRANOLA_API_KEY;
  let nextRequest = 0;

  async function get<T>(
    path: string,
    query: URLSearchParams,
    schema: z.ZodType<T>,
    signal: AbortSignal,
  ): Promise<T> {
    const url = new URL("https://public-api.granola.ai/v1/notes" + path);
    url.search = query.toString();
    // One serial request stream, limited to Granola's sustained five requests per second.
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const wait = nextRequest - Date.now();
      if (wait > 0) await delay(wait, undefined, { signal });
      nextRequest = Date.now() + 200;
      let response: Response;
      let body: unknown;
      try {
        response = await request(url, {
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        });
        if (response.ok) body = await response.json();
        else await response.body?.cancel();
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof SyntaxError) throw new Error("Invalid Granola response");
        if (attempt >= 2) throw new Error("Granola request failed");
        nextRequest = Date.now() + 1000 * 2 ** attempt;
        continue;
      }
      signal.throwIfAborted();
      if (response.ok) {
        // Never include response bodies, headers, or private note fields in diagnostics.
        const result = schema.safeParse(body);
        if (!result.success) throw new Error("Invalid Granola response");
        return result.data;
      }
      if ((response.status !== 429 && response.status < 500) || attempt >= 2) {
        throw new GranolaHttpError(response.status);
      }
      const retryAfter = response.headers.get("retry-after")?.trim() ?? "";
      const delayMs = /^\d+$/.test(retryAfter)
        ? Number(retryAfter) * 1000
        : Date.parse(retryAfter) - Date.now();
      // Defer long waits to the next poll instead of holding a request open.
      if (delayMs > 60_000) throw new GranolaHttpError(response.status);
      nextRequest = Date.now() + Math.max(1000 * 2 ** attempt, delayMs || 0);
    }
  }

  async function* pages<T extends z.infer<typeof pageSchema>>(
    path: string,
    query: URLSearchParams,
    schema: z.ZodType<T>,
    signal: AbortSignal,
  ): AsyncGenerator<T> {
    const cursors = new Set<string>();
    while (true) {
      const page = await get(path, query, schema, signal);
      yield page;
      if (!page.hasMore) return;
      if (!page.cursor || cursors.has(page.cursor))
        throw new Error("Invalid Granola pagination cursor");
      cursors.add(page.cursor);
      query.set("cursor", page.cursor);
    }
  }

  return {
    async *listNotes(updatedAfter, signal) {
      const query = new URLSearchParams({ page_size: "30" });
      if (updatedAfter !== undefined)
        query.set("updated_after", new Date(updatedAfter).toISOString());
      for await (const page of pages("", query, notesPage, signal)) {
        for (const row of page.notes) {
          const parsed = noteSchema.safeParse(row);
          if (parsed.success) yield parsed.data;
          else logger.warn("[granola] skipped an invalid note in the listing");
        }
      }
    },
    getNote(id, signal) {
      return get(`/${encodeURIComponent(id)}`, new URLSearchParams(), detailSchema, signal);
    },
    async getTranscript(id, signal) {
      const transcript: GranolaTranscript = [];
      const query = new URLSearchParams({ page_size: "100" });
      for await (const page of pages(
        `/${encodeURIComponent(id)}/transcript`,
        query,
        transcriptPage,
        signal,
      )) {
        transcript.push(...page.transcript);
      }
      return transcript;
    },
  };
}
