import { describe, expect, test } from "bun:test";
import { extractTranscriptUnits, renderTranscript, splitTranscript } from "../src/extract";

describe("extractTranscriptUnits", () => {
  test("extracts mapped object transcript units", () => {
    const input = {
      meeting: {
        segments: [
          { speaker: "Alice", text: "Hello there" },
          { speaker: "Bob", text: "Sounds good" },
        ],
      },
    };
    const units = extractTranscriptUnits(input, {
      path: "$.meeting.segments[*]",
      speaker_field: "speaker",
      text_field: "text",
    });
    expect(units.length).toBe(2);
    expect(units[0]?.speaker).toBe("Alice");
    expect(units[1]?.text).toBe("Sounds good");
  });

  test("extracts plain string transcript units", () => {
    const input = { lines: ["first line", "second line"] };
    const units = extractTranscriptUnits(input, {
      path: "$.lines[*]",
      speaker_field: "speaker",
      text_field: "text",
    });
    expect(units[0]?.text).toBe("first line");
    expect(units[0]?.speaker).toBeUndefined();
  });

  test("throws on a blank string transcript unit", () => {
    expect(() =>
      extractTranscriptUnits(
        { lines: ["   "] },
        { path: "$.lines[*]", speaker_field: "speaker", text_field: "text" },
      ),
    ).toThrow("Transcript text is empty at index 0");
  });

  test("throws if JSONPath does not match", () => {
    expect(() =>
      extractTranscriptUnits(
        { items: [] },
        {
          path: "$.missing[*]",
          speaker_field: "speaker",
          text_field: "text",
        },
      ),
    ).toThrow();
  });

  test.each([null, false, 0])("rejects a root with no JSONPath result: %p", (input) => {
    expect(() =>
      extractTranscriptUnits(input, {
        path: "$[*]",
        speaker_field: "speaker",
        text_field: "text",
      }),
    ).toThrow("No transcript entries matched JSONPath '$[*]'");
  });
});

describe("renderTranscript", () => {
  test("renders with speaker prefix when present", () => {
    const rendered = renderTranscript([
      { index: 0, speaker: "Alice", text: "Hello" },
      { index: 1, text: "No speaker" },
    ]);
    expect(rendered).toBe("Alice: Hello\nNo speaker");
  });
});

describe("splitTranscript", () => {
  test("keeps turns together and includes newlines and labels in the limit", () => {
    const turns = [
      { index: 0, speaker: "A", text: "one" },
      { index: 1, text: "two" },
      { index: 2, speaker: "B", text: "three" },
    ];
    expect(splitTranscript(turns, 10)).toEqual([turns.slice(0, 2), turns.slice(2)]);
    expect(splitTranscript(turns, 9)).toEqual(turns.map((t) => [t]));
    expect(splitTranscript(turns, 19)).toEqual([turns]);
  });

  test("repeats the speaker when a long turn spans several chunks", () => {
    expect(
      splitTranscript(
        [
          { index: 0, text: "intro" },
          { index: 1, speaker: "A", text: "one two three four five" },
          { index: 2, text: "end" },
        ],
        12,
      ).map((chunk) => renderTranscript(chunk)),
    ).toEqual(["intro", "A: one two", "A: three", "A: four five", "end"]);
  });

  test("splits unbroken text without losing or splitting a Unicode character", () => {
    const text = "abc😀def😀ghi";
    const chunks = splitTranscript([{ index: 0, text }], 4).map((chunk) => renderTranscript(chunk));
    expect(chunks).toEqual(["abc", "😀de", "f😀g", "hi"]);
    expect(chunks.join("")).toBe(text);
  });

  test("reports a limit too small to hold the speaker and one character", () => {
    const turn = { index: 0, speaker: "Alice", text: "😀" };
    expect(() => splitTranscript([turn], 6)).toThrow("chunk_chars");
    expect(() => splitTranscript([turn], 8)).toThrow("chunk_chars");
  });
});
