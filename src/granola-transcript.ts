import { open, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { noteIdSchema, transcriptSchema } from "./granola-api";
import { weekSubpath } from "./intake";
import { exists, GRANOLA_SUFFIX, truncateUtf8 } from "./paths";
import type { ResolvedTranscriberConfig, TranscriptUnit } from "./schemas";

export const GRANOLA_FORMAT = "cassette/granola-v1";
const archive = z.object({
  format: z.literal(GRANOLA_FORMAT),
  note_id: noteIdSchema,
  transcript: transcriptSchema,
});

// Cassette writes the format marker first, so startup can recognize a saved
// transcript without reading the whole file or waiting for local exports.
export async function hasArchiveMarker(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    const handle = await open(file, "r");
    try {
      const prefix = Buffer.from(`{"format":"${GRANOLA_FORMAT}",`);
      const bytes = Buffer.alloc(prefix.length);
      await handle.read(bytes, 0, bytes.length, 0);
      return bytes.equals(prefix);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? ""))
      return false;
    throw error;
  }
}

export function extractGranolaUnits(json: unknown, id: string): TranscriptUnit[] {
  const parsed = archive.safeParse(json);
  if (!parsed.success || parsed.data.note_id !== id) throw new Error("Invalid Granola archive");
  const units: TranscriptUnit[] = [];
  for (const { text, speaker } of parsed.data.transcript) {
    if (!text.trim()) continue;
    const label =
      speaker?.name?.trim() ||
      speaker?.diarization_label?.trim() ||
      (speaker?.attribution === "me" ? "Me" : speaker?.attribution === "them" ? "Them" : undefined);
    units.push({ text: text.trim(), speaker: label, index: units.length });
  }
  if (!units.length) throw new Error("Empty Granola transcript");
  return units;
}

export async function archivePath(
  config: ResolvedTranscriberConfig,
  when: Date,
  title: string | null | undefined,
  id: string,
): Promise<string> {
  // Titles come from remote notes and may also end up in a shell hook's path.
  const safe = (title ?? "")
    .replace(/[^\p{L}\p{M}\p{N} ._-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const name = truncateUtf8(safe, 140);
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
  const stem = path.join(weekSubpath(when), `${date} ${name.trim() || "Meeting"}`);
  const suffixes = [
    GRANOLA_SUFFIX,
    ".json",
    ".vtt",
    ...config.steps.map((step) => step.suffix ?? config.output.markdown_suffix),
  ];
  for (const candidate of [stem, `${stem} ${id}`]) {
    const collisions = await Promise.all(
      suffixes.map((suffix) => exists(path.join(config.watch.root_dir, candidate + suffix))),
    );
    if (!collisions.some(Boolean)) return candidate + GRANOLA_SUFFIX;
  }
  throw new Error("Granola filename already in use");
}
