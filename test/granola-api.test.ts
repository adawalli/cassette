import { describe, expect, test } from "bun:test";
import { normalizeSteps } from "../src/config";
import { createGranolaClient } from "../src/granola-api";
import { extractGranolaUnits } from "../src/granola-transcript";
import { TranscriberConfigSchema } from "../src/schemas";

const env = { GRANOLA_API_KEY: "fake-test-token" };
const signal = new AbortController().signal;
const born = "2030-02-04T17:30:00Z";
const note = {
  id: "not_A",
  title: "Planning",
  owner: { email: "user@example.com" },
  created_at: born,
  updated_at: born,
};

describe("Granola configuration", () => {
  const base = { watch: { root_dir: "/tmp/test" }, prompt: "clean" };
  test("opt-in, with an explicit owner and a five-minute interval", () => {
    expect(TranscriberConfigSchema.parse(base).granola).toBeUndefined();
    expect(
      TranscriberConfigSchema.parse({ ...base, granola: { owner_email: " USER@example.com " } })
        .granola,
    ).toEqual({ owner_email: "user@example.com", poll_interval_ms: 300_000 });
    for (const granola of [
      {},
      { owner_email: "bad" },
      ...[0, -1, 1.5, 2 ** 31].map((poll_interval_ms) => ({
        owner_email: "user@example.com",
        poll_interval_ms,
      })),
    ]) {
      expect(TranscriberConfigSchema.safeParse({ ...base, granola }).success).toBe(false);
    }
    expect(() => createGranolaClient({})).toThrow("GRANOLA_API_KEY");
    expect(() => createGranolaClient({ GRANOLA_API_KEY: "  " })).toThrow("GRANOLA_API_KEY");
  });

  test("rejects an output that would collide with the saved transcript", () => {
    const config = TranscriberConfigSchema.parse({
      ...base,
      granola: { owner_email: "user@example.com" },
      output: { markdown_suffix: ".granola.json" },
    });
    expect(() => normalizeSteps(config)).toThrow("reserved for Granola");
  });
});

describe("Granola API", () => {
  test("invalid note rows do not hide valid notes or later pages", async () => {
    const pages = [
      {
        notes: [{ ...note, id: "not_ab-12" }, note, { ...note, created_at: "invalid" }],
        hasMore: true,
        cursor: "next",
      },
      { notes: [{ ...note, id: "not_B" }], hasMore: false },
    ];
    const client = createGranolaClient(env, async () => Response.json(pages.shift()));
    const ids = [];
    for await (const row of client.listNotes(undefined, signal)) ids.push(row.id);
    expect(ids).toEqual(["not_A", "not_B"]);
  });
  test("invalid calendar times leave the creation timestamp available", async () => {
    for (const value of ["2030-02-08", "2030-02-08T12:00:00", "unknown"]) {
      const client = createGranolaClient(env, async () =>
        Response.json({ ...note, calendar_event: { scheduled_start_time: value } }),
      );
      const detail = await client.getNote(note.id, signal);
      expect(detail.calendar_event?.scheduled_start_time ?? detail.created_at).toBe(born);
    }
  });

  test("uses the official host and follows both cursors without losing the date filter or speaker data", async () => {
    const first = { speaker: { name: "Lee", source: "speaker" }, text: "Hi", start_time: born };
    const second = { speaker: { attribution: "me" }, text: "Hello" };
    const responses = [
      { notes: [note], hasMore: true, cursor: "one/+==" },
      { notes: [{ ...note, id: "not_B" }], hasMore: false },
      { ...note, calendar_event: { scheduled_start_time: born }, summary_text: "private" },
      { transcript: [first], hasMore: true, cursor: "two&=" },
      { transcript: [second], hasMore: false },
    ];
    const requests: URL[] = [];
    const client = createGranolaClient(env, async (url, init) => {
      requests.push(url);
      expect(url.origin).toBe("https://public-api.granola.ai");
      expect(url.href).not.toContain(env.GRANOLA_API_KEY);
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + env.GRANOLA_API_KEY);
      return Response.json(responses.shift());
    });
    const ids = [];
    for await (const row of client.listNotes(Date.parse(born), signal)) ids.push(row.id);
    expect(ids).toEqual(["not_A", "not_B"]);
    const details = await client.getNote(note.id, signal);
    expect(details.calendar_event?.scheduled_start_time).toBe(born);
    expect(details).not.toHaveProperty("summary_text");
    expect(await client.getTranscript(note.id, signal)).toEqual([first, second]);
    expect(requests.map((r) => r.pathname)).toEqual([
      "/v1/notes",
      "/v1/notes",
      "/v1/notes/not_A",
      "/v1/notes/not_A/transcript",
      "/v1/notes/not_A/transcript",
    ]);
    expect(requests[1]!.searchParams.get("updated_after")).toBe(new Date(born).toISOString());
    expect(requests[1]!.searchParams.get("cursor")).toBe("one/+==");
    expect(requests[4]!.searchParams.get("cursor")).toBe("two&=");
  });

  test("rejects incomplete pages, cursor loops, and malformed data", async () => {
    for (const page of [
      { transcript: [{ text: "partial" }], hasMore: true },
      { transcript: [], hasMore: true, cursor: "again" },
      { transcript: [{ text: 3 }], hasMore: false },
    ]) {
      const client = createGranolaClient(env, async () => Response.json(page));
      await expect(client.getTranscript("not_A", signal)).rejects.toThrow("Invalid Granola");
    }
  });

  test("does not retry or expose private bodies on an authorization failure", async () => {
    let requests = 0;
    const client = createGranolaClient(env, async () => {
      requests++;
      return new Response("sensitive server details", { status: 403 });
    });
    await expect(client.getNote(note.id, signal)).rejects.toThrow(
      /^Granola HTTP 403 \(check GRANOLA_API_KEY and the Personal notes scope\)$/,
    );
    expect(requests).toBe(1);
  });

  test("retries an interrupted body, rejects invalid JSON, and preserves cancellation", async () => {
    let attempts = 0;
    const interrupt = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("reset"));
          },
        }),
      );
    const client = createGranolaClient(env, async () =>
      ++attempts === 1 ? interrupt() : Response.json(note),
    );
    expect((await client.getNote(note.id, signal)).id).toBe(note.id);
    expect(attempts).toBe(2);
    const bad = createGranolaClient(env, async () => new Response("{"));
    await expect(bad.getNote(note.id, signal)).rejects.toThrow("Invalid Granola response");
    const controller = new AbortController();
    const aborted = createGranolaClient(env, async () => {
      controller.abort(new Error("shutdown"));
      return interrupt();
    });
    await expect(aborted.getNote(note.id, controller.signal)).rejects.toThrow("shutdown");
  });

  test("defers long Retry-After values to the next poll without overflowing timers", async () => {
    for (const value of ["3600", "9999999999", new Date(Date.now() + 120_000).toUTCString()]) {
      let attempts = 0;
      const client = createGranolaClient(env, async () => {
        attempts++;
        return new Response(null, { status: 429, headers: { "Retry-After": value } });
      });
      await expect(client.getNote(note.id, signal)).rejects.toThrow("429");
      expect(attempts).toBe(1);
    }
  }, 1000);

  test("retries a rate limit, and cancellation interrupts network backoff", async () => {
    let requests = 0;
    const client = createGranolaClient(env, async () =>
      ++requests === 1
        ? new Response(null, { status: 429, headers: { "Retry-After": "1" } })
        : Response.json(note),
    );
    expect((await client.getNote(note.id, signal)).id).toBe(note.id);
    expect(requests).toBe(2);

    const controller = new AbortController();
    const offline = createGranolaClient(env, async () => {
      setTimeout(() => controller.abort(), 5);
      throw new Error("offline");
    });
    await expect(offline.getNote(note.id, controller.signal)).rejects.toThrow();
    expect(controller.signal.aborted).toBe(true);
  });
});

test("renders known speakers first and never infers a speaker identity from the microphone", () => {
  const data = {
    format: "cassette/granola-v1",
    note_id: note.id,
    transcript: [
      { speaker: { name: " Lee ", attribution: "them" }, text: " Hello " },
      { speaker: { diarization_label: "Speaker A", source: "microphone" }, text: "Yes" },
      { text: " " },
      { speaker: { attribution: "me" }, text: "A" },
      { speaker: { attribution: "them" }, text: "B" },
      { speaker: { source: "microphone" }, text: "C" },
    ],
  };
  expect(extractGranolaUnits(data, note.id)).toEqual([
    { speaker: "Lee", text: "Hello", index: 0 },
    { speaker: "Speaker A", text: "Yes", index: 1 },
    { speaker: "Me", text: "A", index: 2 },
    { speaker: "Them", text: "B", index: 3 },
    { speaker: undefined, text: "C", index: 4 },
  ]);
  expect(() => extractGranolaUnits(data, "not_other")).toThrow("Invalid Granola archive");
  expect(() => extractGranolaUnits({ ...data, transcript: [] }, note.id)).toThrow("Empty Granola");
});
