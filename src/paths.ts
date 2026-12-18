import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { logger } from "./logger";

export const SUPPORTED_EXTENSIONS = new Set([".json", ".vtt"]);
export const GRANOLA_SUFFIX = ".granola.json";

export function normalizeForGlob(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

export async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (err) {
    if (isEnoent(err)) {
      return false;
    }
    throw err;
  }
}

// Keep incomplete files out of watchers and restart recovery. The temporary
// file is on the same filesystem so the final rename is atomic.
export async function writeAtomic(file: string, contents: string): Promise<void> {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, `.${randomUUID()}.tmp`);
  const handle = await open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(contents);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
  // The rename has already published the file. A directory sync failure
  // cannot be treated as a failed publish without risking a second import.
  if (process.platform !== "win32") {
    try {
      const directory = await open(dir, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch (error) {
      logger.warn(`Directory sync failed after publishing ${file}: ${errorMessage(error)}`);
    }
  }
}

export function truncateUtf8(value: string, limit: number): string {
  let bytes = 0;
  let length = 0;
  for (const char of value) {
    bytes += Buffer.byteLength(char);
    if (bytes > limit) break;
    length += char.length;
  }
  return value.slice(0, length);
}

export function expandTilde(p: string): string {
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(homedir(), p.slice(1));
  }
  return p;
}

export function markdownPathFor(filePath: string, markdownSuffix: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(ext)) {
    return `${filePath}${markdownSuffix}`;
  }
  return `${filePath.slice(0, -ext.length)}${markdownSuffix}`;
}

export function isVttPath(filePath: string): boolean {
  return path.extname(filePath).toLowerCase() === ".vtt";
}

export function replaceTemplateVars(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => vars[key] ?? match);
}

export function resolveWatchedPath(
  baseDir: string,
  fileName: string | Buffer | null,
): string | null {
  if (!fileName) return null;
  const rawName = typeof fileName === "string" ? fileName : fileName.toString("utf8");
  return path.join(baseDir, rawName);
}

export async function walkDirectory(
  dir: string,
  filter: (filePath: string) => boolean,
): Promise<string[]> {
  const results: string[] = [];

  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && filter(full)) {
        results.push(full);
      }
    }
  }

  await walk(dir);
  return results;
}
