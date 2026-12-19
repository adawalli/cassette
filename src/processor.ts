import { constants, copyFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { extractTranscriptUnits, renderTranscript, splitTranscript } from "./extract";
import { extractGranolaUnits, GRANOLA_FORMAT, hasArchiveMarker } from "./granola-transcript";
import type { LlmClient } from "./llm";
import { logger } from "./logger";
import {
  errorMessage,
  exists,
  expandTilde,
  GRANOLA_SUFFIX,
  isEnoent,
  isVttPath,
  markdownPathFor,
  replaceTemplateVars,
  truncateUtf8,
  writeAtomic,
} from "./paths";
import { waitForStableFile } from "./stable-wait";
import { extractVttTranscriptUnits } from "./vtt-extract";
import type { ProcessingResult, ResolvedTranscriberConfig, StepResult } from "./schemas";

type ProcessorDeps = {
  llmClient: LlmClient;
  granolaId?: string;
};

function formatErrorLog(error: unknown, now: Date): string {
  const message = errorMessage(error);
  const stack = error instanceof Error && error.stack ? error.stack : "";
  return [
    `timestamp: ${now.toISOString()}`,
    `error: ${message}`,
    stack
      ? `stack: |\n${stack
          .split("\n")
          .map((line) => `  ${line}`)
          .join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function stripOuterCodeFence(text: string): string {
  return text.replace(/^```(?:yaml|markdown|md)?[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?```\s*$/i, "$1");
}

const chunkMetadataKeys = new Set([
  "title",
  "date",
  "tags",
  "attendees",
  "participants",
  "project",
  "meeting_type",
  "summary",
  "source",
]);

function chunkBody(text: string): string {
  const trimmed = text.trim();
  const header = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(trimmed);
  if (!header) return trimmed;

  // Speaker turns can be valid YAML mappings between Markdown rules.
  // Only discard a header when every field is recognized as metadata.
  try {
    const data: unknown = parseYaml(header[1]!);
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const keys = Object.keys(data);
      if (keys.length && keys.every((key) => chunkMetadataKeys.has(key))) {
        return trimmed.slice(header[0].length).trimStart();
      }
    }
  } catch {
    // Ambiguous text belongs in the transcript.
  }
  return trimmed;
}

async function cleanChunks(
  chunks: string[],
  recordingDate: string,
  prompt: string,
  generate: (prompt: string, input: string) => Promise<string>,
): Promise<string> {
  // Each call sees only part of the meeting. Reserve meeting-wide metadata
  // and summaries for the next step, which gets the full transcript.
  const parts = [`---\ndate: ${recordingDate}\n---`];
  for (const [index, chunk] of chunks.entries()) {
    const part = `part ${index + 1} of ${chunks.length}`;
    logger.info(`cleaning transcript ${part} (${chunk.length} chars)`);
    const instructions = `${prompt}\n\nThis is ${part} of a longer transcript. Return only the cleaned speaker turns for this part. Omit YAML front matter, titles and summaries.`;
    const result = await generate(instructions, `Recording date: ${recordingDate}\n\n${chunk}`);
    const body = chunkBody(result);
    if (!body) throw new Error(`LLM returned no transcript for ${part}`);
    parts.push(body);
  }
  return parts.join("\n\n");
}

const DATE_PATTERN = /\d{4}-\d{2}-\d{2}/;

function recordingDateFromFilename(filePath: string): string | undefined {
  const basename = path.basename(filePath);
  const match = basename.match(DATE_PATTERN);
  return match?.[0];
}

function recordingDateFromBirthtime(fileInfo: { birthtime: Date }): string {
  return fileInfo.birthtime.toISOString().split("T")[0]!;
}

export function applyStemStrip(stem: string, patterns: string | string[]): string {
  const list = Array.isArray(patterns) ? patterns : [patterns];
  let result = stem;
  for (const p of list) {
    result = result.replace(new RegExp(p, "g"), "");
  }
  return result.trim() || stem;
}

function stripDateFromStem(stem: string): string {
  const stripped = stem
    .replace(/^\d{4}-\d{2}-\d{2}[\s_-]+/, "")
    .replace(/[_\-\s]*\d{4}-\d{2}-\d{2}(?=\.|$)/, "");
  return stripped.trim() || stem;
}

function extractTitleFromMarkdown(markdown: string): string | undefined {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return undefined;
  try {
    const frontMatter = parseYaml(match[1]!);
    const title = frontMatter?.title;
    if (typeof title === "string" && title.trim().length > 0) return title;
    return undefined;
  } catch {
    return undefined;
  }
}

const INVALID_FILENAME_CHARS = /[/\\:*?"<>|{}]/g;

function sanitizeFilename(name: string): string {
  return name
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(INVALID_FILENAME_CHARS, "-")
    .replace(/-{2,}/g, "-")
    .replace(/\s{2,}/g, " ")
    .replace(/^[-\s]+|[-\s]+$/g, "");
}

async function copyOutput(
  sourcePath: string,
  copyTo: string,
  recordingDate: string,
  stem: string,
  copyFilename?: string,
  markdownContent?: string,
  collision?: { kind: "granola"; tag: string } | { kind: "local"; tag: string; overwrite: boolean },
): Promise<void> {
  const destDir = expandTilde(copyTo);
  let destFilename: string;

  if (copyFilename) {
    const title = (markdownContent ? extractTitleFromMarkdown(markdownContent) : undefined) ?? stem;
    const resolved = replaceTemplateVars(copyFilename, { date: recordingDate, stem, title });
    const trimmed = truncateUtf8(path.basename(sanitizeFilename(resolved)), 200).trim();
    if (trimmed.length === 0) {
      destFilename = `${recordingDate} ${stem}.md`;
    } else if (path.extname(trimmed).toLowerCase() === ".md") {
      destFilename = trimmed;
    } else {
      destFilename = `${trimmed}.md`;
    }
  } else {
    destFilename = `${recordingDate} ${stem}.md`;
  }

  const exclusive = collision && (collision.kind === "granola" || !collision.overwrite);
  if (collision) {
    const budget = 255 - Buffer.byteLength(` ${collision.tag}.md`);
    let name = truncateUtf8(path.parse(destFilename).name, budget);
    // A title template can discard the extension retained in the local stem.
    // Choose the same destination on every run, regardless of file existence.
    if (collision.kind === "local") {
      const retainsStem =
        (!copyFilename || copyFilename.includes("{{stem}}")) &&
        name.includes(stem) &&
        stem.endsWith("." + collision.tag);
      if (!retainsStem) name += " " + collision.tag;
    }
    destFilename = name + ".md";
  }
  let destPath = path.join(destDir, destFilename);
  await mkdir(destDir, { recursive: true });
  if (collision && path.resolve(sourcePath) === path.resolve(destPath)) return;
  if (await exists(destPath)) {
    if (collision?.kind === "granola") {
      destPath = path.join(destDir, `${path.parse(destFilename).name} ${collision.tag}.md`);
    } else if (exclusive) {
      logger.warn(`copy target already exists, skipping: ${destPath}`);
      return;
    } else {
      logger.warn(`copy target already exists, overwriting: ${destPath}`);
    }
  }
  await copyFile(sourcePath, destPath, exclusive ? constants.COPYFILE_EXCL : 0);
  logger.info(`copied output: ${destPath}`);
}

async function quarantineFailure(
  filePath: string,
  config: ResolvedTranscriberConfig,
  error: unknown,
  now: Date,
): Promise<{ errorLogPath?: string; quarantinedPath?: string }> {
  if (!config.failure.move_failed) {
    logger.debug(`quarantine disabled for ${filePath}`);
    return {};
  }

  const parentDir = path.dirname(filePath);
  const failedDir = path.join(parentDir, config.failure.failed_dir_name);
  logger.debug(`ensuring failed directory exists: ${failedDir}`);

  let quarantinedPath: string;
  const fileName = path.basename(filePath);
  try {
    await mkdir(failedDir, { recursive: true });
    quarantinedPath = path.join(failedDir, fileName);
    if (await exists(quarantinedPath)) {
      const stamp = now.toISOString().replace(/[:.]/g, "-");
      quarantinedPath = path.join(failedDir, `${stamp}-${fileName}`);
      logger.warn(`quarantine target exists, using timestamped path: ${quarantinedPath}`);
    }
    logger.info(`moving failed source to quarantine: ${quarantinedPath}`);
    await rename(filePath, quarantinedPath);
  } catch (quarantineErr) {
    logger.warn(`quarantine failed for ${filePath}: ${errorMessage(quarantineErr)}`);
    return {};
  }

  let errorLogPath: string | undefined;
  if (config.failure.write_error_log) {
    try {
      const baseName = path.basename(fileName, path.extname(fileName));
      errorLogPath = path.join(failedDir, `${baseName}.error.log`);
      logger.debug(`writing failure log: ${errorLogPath}`);
      await writeFile(errorLogPath, formatErrorLog(error, now), "utf8");
    } catch (logErr) {
      logger.warn(`failed to write quarantine error log for ${filePath}: ${errorMessage(logErr)}`);
    }
  }

  return { errorLogPath, quarantinedPath };
}

export async function processTranscriptFile(
  filePath: string,
  config: ResolvedTranscriberConfig,
  deps: ProcessorDeps,
): Promise<ProcessingResult> {
  const now = new Date();
  const { steps } = config;

  const overwrite = !deps.granolaId && config.output.overwrite;
  const archiveName = filePath.toLowerCase().endsWith(GRANOLA_SUFFIX);

  let currentStepIndex = -1;
  try {
    if (!deps.granolaId && archiveName && (await hasArchiveMarker(filePath))) {
      return { status: "skipped", reason: "granola_archive" };
    }
    if (!(await exists(filePath))) {
      logger.debug(`skipping - source no longer exists: ${filePath}`);
      return { status: "skipped", reason: "source_missing" };
    }

    // A local recording may arrive after the import claimed this stem.
    const sibling = markdownPathFor(filePath, GRANOLA_SUFFIX);
    const localCollision =
      !deps.granolaId &&
      Buffer.byteLength(path.basename(sibling)) <= 255 &&
      (await hasArchiveMarker(sibling));
    const stemPath = deps.granolaId
      ? filePath.slice(0, -GRANOLA_SUFFIX.length)
      : localCollision
        ? filePath
        : undefined;
    const outputPaths = steps.map((step) => {
      const suffix = step.suffix ?? config.output.markdown_suffix;
      return stemPath ? stemPath + suffix : markdownPathFor(filePath, suffix);
    });

    if (!overwrite) {
      const existChecks = await Promise.all(
        outputPaths.map(async (p) => {
          if (!deps.granolaId) return exists(p);
          try {
            if (!(await stat(p)).isFile()) throw new Error(`Expected a regular output file: ${p}`);
            return true;
          } catch (error) {
            if (isEnoent(error)) return false;
            throw error;
          }
        }),
      );
      if (existChecks.every(Boolean)) {
        logger.debug(`skipping - all outputs exist: ${outputPaths.join(", ")}`);
        return { status: "skipped", reason: "markdown_exists" };
      }
    }

    let recordingDate: string;
    let raw: string;
    try {
      // Granola snapshots are atomically published after the final page.
      if (!deps.granolaId) {
        logger.info(
          `waiting for stable file ${filePath} (stable_window_ms=${config.watch.stable_window_ms})`,
        );
        await waitForStableFile(filePath, config.watch.stable_window_ms);
        logger.debug(`file stabilized: ${filePath}`);
      }
      const filenameDate = recordingDateFromFilename(filePath);
      recordingDate = filenameDate ?? recordingDateFromBirthtime(await stat(filePath));
      logger.debug(
        `recording date: ${recordingDate} (source: ${filenameDate ? "filename" : "birthtime"})`,
      );
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if (isEnoent(error)) {
        logger.debug(`skipping - source disappeared while reading: ${filePath}`);
        return { status: "skipped", reason: "source_missing" };
      }
      throw error;
    }
    logger.debug(`read input bytes: ${raw.length}`);
    const vtt = isVttPath(filePath);
    const json: unknown = vtt ? undefined : JSON.parse(raw);
    // Disabling Granola must not feed retained snapshots through normal JSONPath
    // or move them to quarantine. Unrelated JSON using the same suffix still works.
    if (
      !deps.granolaId &&
      archiveName &&
      (json as { format?: unknown } | null)?.format === GRANOLA_FORMAT
    ) {
      return { status: "skipped", reason: "granola_archive" };
    }
    const units = vtt
      ? extractVttTranscriptUnits(raw)
      : deps.granolaId
        ? extractGranolaUnits(json, deps.granolaId)
        : extractTranscriptUnits(json, config.transcript);
    logger.info(`extracted transcript units: ${units.length}`);
    const transcript = renderTranscript(units);
    let currentInput = `Recording date: ${recordingDate}\n\n${transcript}`;
    logger.debug(`rendered transcript chars: ${currentInput.length}`);

    const multiStep = steps.length > 1;
    const stepResults: StepResult[] = [];

    for (let i = 0; i < steps.length; i++) {
      currentStepIndex = i;
      const step = steps[i]!;
      const outPath = outputPaths[i]!;

      let stepOutput: string;

      if (!overwrite && (await exists(outPath))) {
        logger.debug(`step "${step.name}" output exists, reading from disk: ${outPath}`);
        stepOutput = await readFile(outPath, "utf8");
      } else {
        const mergedLlm = { ...config.llm, ...step.llm };
        logger.info(
          `step "${step.name}" calling llm model=${mergedLlm.model} base_url=${mergedLlm.base_url}`,
        );
        const generate = async (prompt: string, input: string) => {
          const response = await deps.llmClient.generate(prompt, input, mergedLlm);
          return stripOuterCodeFence(response.trimStart());
        };
        const limit = i === 0 ? step.chunk_chars : undefined;
        try {
          stepOutput =
            limit && transcript.length > limit
              ? await cleanChunks(
                  splitTranscript(units, limit),
                  recordingDate,
                  step.prompt,
                  generate,
                )
              : await generate(step.prompt, currentInput);
          if (!stepOutput.trim()) throw new Error("LLM returned an empty step output");
        } catch (error) {
          return { status: "blocked", errorMessage: errorMessage(error), failedStep: step.name };
        }
        logger.debug(`step "${step.name}" received output chars: ${stepOutput.length}`);
        // On restart, the presence of a file marks the entire step complete.
        await writeAtomic(outPath, stepOutput);
        logger.debug(`step "${step.name}" wrote output: ${outPath}`);
      }

      stepResults.push({
        stepName: step.name,
        markdownPath: outPath,
        notify: step.notify,
      });
      currentInput = stepOutput;
    }

    const lastStep = stepResults[stepResults.length - 1]!;

    if (config.output.copy_to) {
      const rawStem = stemPath
        ? path.basename(stemPath)
        : path.basename(filePath, path.extname(filePath));
      let stem = stripDateFromStem(rawStem);
      if (config.output.stem_strip) {
        stem = applyStemStrip(stem, config.output.stem_strip);
      }
      // A copy failure must not quarantine a source whose transcription succeeded.
      try {
        await copyOutput(
          lastStep.markdownPath,
          config.output.copy_to,
          recordingDate,
          stem,
          config.output.copy_filename,
          currentInput,
          deps.granolaId
            ? { kind: "granola", tag: deps.granolaId }
            : localCollision
              ? { kind: "local", tag: path.extname(filePath).slice(1), overwrite }
              : undefined,
        );
      } catch (copyErr) {
        logger.warn(
          `copy to ${config.output.copy_to} failed for ${filePath}: ${errorMessage(copyErr)}`,
        );
      }
    }

    return {
      status: "success",
      markdownPath: lastStep.markdownPath,
      // Front matter feeds {{title}} in copy_filename; without it naming silently degrades.
      warnings:
        multiStep || /^---\r?\n/.test(currentInput)
          ? []
          : ["Missing YAML front matter block marker"],
      ...(multiStep ? { stepResults } : {}),
    };
  } catch (error) {
    const failedStep = steps[currentStepIndex]?.name;
    logger.error(
      `processing error for ${filePath}${failedStep ? ` at step "${failedStep}"` : ""}: ${errorMessage(error)}`,
    );
    // The sync state needs the original archive path to resume unfinished steps.
    const quarantine = deps.granolaId ? {} : await quarantineFailure(filePath, config, error, now);
    return {
      status: "failed",
      errorMessage: errorMessage(error),
      ...(failedStep ? { failedStep } : {}),
      ...quarantine,
    };
  }
}
