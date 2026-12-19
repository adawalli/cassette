import { JSONPath } from "jsonpath-plus";
import type { TranscriptConfig, TranscriptUnit } from "./schemas";

function toTranscriptUnit(
  value: unknown,
  index: number,
  transcriptConfig: TranscriptConfig,
): TranscriptUnit {
  if (typeof value === "string") {
    const text = value.trim();
    if (text.length === 0) {
      throw new Error(`Transcript text is empty at index ${index}`);
    }
    return { text, index };
  }

  if (typeof value !== "object" || value === null) {
    throw new Error(`Unsupported transcript item type at index ${index}`);
  }

  const { text_field: textField, speaker_field: speakerField } = transcriptConfig;
  const obj = value as Record<string, unknown>;
  const textValue = obj[textField];

  if (typeof textValue !== "string" || textValue.trim().length === 0) {
    throw new Error(`Transcript text field '${textField}' missing or invalid at index ${index}`);
  }

  const speakerValue = obj[speakerField];
  return {
    speaker: typeof speakerValue === "string" ? speakerValue.trim() || undefined : undefined,
    text: textValue.trim(),
    index,
  };
}

export function extractTranscriptUnits(
  json: unknown,
  transcriptConfig: TranscriptConfig,
): TranscriptUnit[] {
  const matches = JSONPath({
    path: transcriptConfig.path,
    json: json as object,
    wrap: true,
  });

  if (!Array.isArray(matches) || matches.length === 0) {
    throw new Error(`No transcript entries matched JSONPath '${transcriptConfig.path}'`);
  }

  return matches.map((item, index) => toTranscriptUnit(item, index, transcriptConfig));
}

function speakerPrefix(unit: TranscriptUnit): string {
  return unit.speaker ? `${unit.speaker}: ` : "";
}

export function renderTranscript(units: TranscriptUnit[]): string {
  return units.map((unit) => speakerPrefix(unit) + unit.text).join("\n");
}

// Pack whole turns first. Only break up a turn if it cannot fit on its own.
export function splitTranscript(units: TranscriptUnit[], limit: number): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const unit of units) {
    const prefix = speakerPrefix(unit);
    const capacity = limit - prefix.length;
    let remaining = unit.text;
    if (current && current.length + 1 + prefix.length + remaining.length > limit) {
      chunks.push(current);
      current = "";
    }
    while (remaining.length > capacity) {
      let end = capacity;
      while (end > 0 && !/\s/.test(remaining[end]!)) end--;
      if (end === 0 && capacity > 0) {
        // A word without a break. Keep UTF-16 surrogate pairs together.
        end = capacity;
        if (/[\uD800-\uDBFF]/.test(remaining[end - 1]!)) end--;
      }
      if (end <= 0) throw new Error("chunk_chars is too small for a speaker label and text");
      chunks.push(prefix + remaining.slice(0, end).trimEnd());
      remaining = remaining.slice(end).trimStart();
    }
    current += (current ? "\n" : "") + prefix + remaining;
  }
  if (current) chunks.push(current);
  return chunks;
}
