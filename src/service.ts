import { createFileFilter } from "./file-filter";
import {
  createGranolaSync,
  GranolaStateError,
  startGranolaPolling,
  type GranolaDeps,
  type GranolaJob,
} from "./granola";
import { createGranolaClient } from "./granola-api";
import { runOnCompleteHook } from "./hooks";
import { executeIntake, startIntakeWatcher } from "./intake";
import type { LlmClient } from "./llm";
import { logger } from "./logger";
import { isEnoent, walkDirectory } from "./paths";
import { processTranscriptFile } from "./processor";
import { SerialQueue } from "./queue";
import type {
  AsyncHandle,
  ConfigWithIntake,
  ProcessingResult,
  ResolvedTranscriberConfig,
} from "./schemas";
import { startRecursiveWatcher } from "./watcher";

type ServiceDeps = {
  llmClient: LlmClient;
  granola?: Partial<GranolaDeps>;
};

function logProcessingResult(filePath: string, result: ProcessingResult): void {
  if (result.status === "success") {
    if (result.stepResults && result.stepResults.length > 1) {
      for (const step of result.stepResults) {
        logger.info(`[processor] step "${step.stepName}": ${filePath} -> ${step.markdownPath}`);
      }
    } else {
      logger.info(`[processor] success: ${filePath} -> ${result.markdownPath}`);
      if (result.warnings.length > 0) {
        logger.warn(`[processor] warnings: ${result.warnings.join(" | ")}`);
      }
    }
    return;
  }

  if (result.status === "skipped") {
    const log = result.reason === "markdown_exists" ? logger.info : logger.debug;
    log(`[processor] skipped (${result.reason}): ${filePath}`);
    return;
  }

  if (result.status === "blocked") {
    logger.error(
      `[processor] LLM failed at step "${result.failedStep}": ${filePath} (error=${result.errorMessage}; source preserved)`,
    );
    return;
  }

  const details: string[] = [`error=${result.errorMessage}`];
  if (result.failedStep) {
    details.push(`step=${result.failedStep}`);
  }
  if (result.quarantinedPath) {
    details.push(`quarantined=${result.quarantinedPath}`);
  }
  if (result.errorLogPath) {
    details.push(`log=${result.errorLogPath}`);
  }
  logger.error(`[processor] failed: ${filePath} (${details.join(", ")})`);
}

async function fireOnCompleteHooks(
  filePath: string,
  result: ProcessingResult,
  config: ResolvedTranscriberConfig,
): Promise<void> {
  if (!config.on_complete || result.status !== "success") {
    return;
  }

  const { on_complete } = config;
  const baseVars = { input: filePath, root_dir: config.watch.root_dir };

  if (result.stepResults && result.stepResults.length > 0) {
    // Fire per-step hooks for steps that opted in to notifications.
    for (const stepResult of result.stepResults) {
      if (stepResult.notify) {
        await runOnCompleteHook(on_complete, {
          ...baseVars,
          output: stepResult.markdownPath,
          step_name: stepResult.stepName,
          step_output: stepResult.markdownPath,
        });
      }
    }
  }

  // Always fire the final completion hook so callers get a guaranteed "all done" signal.
  await runOnCompleteHook(on_complete, { ...baseVars, output: result.markdownPath });
}

export function scanInputFiles(config: ResolvedTranscriberConfig): Promise<string[]> {
  const shouldProcess = createFileFilter(config);

  return walkDirectory(config.watch.root_dir, shouldProcess).catch((err) => {
    if (isEnoent(err)) {
      throw new Error(`Watch root_dir not found: ${config.watch.root_dir}`);
    }
    throw err;
  });
}

function makeProcessAndLog(
  config: ResolvedTranscriberConfig,
  deps: ServiceDeps,
): (filePath: string, job?: GranolaJob) => Promise<ProcessingResult> {
  return async (filePath: string, job?: GranolaJob) => {
    logger.debug(`[processor] processing: ${filePath}`);
    const result = await processTranscriptFile(filePath, config, {
      llmClient: deps.llmClient,
      granolaId: job?.id,
    });
    logProcessingResult(filePath, result);
    if (
      job &&
      (result.status === "success" ||
        (result.status === "skipped" && result.reason === "markdown_exists"))
    ) {
      await job.complete();
    } else if (job && result.status === "failed") {
      job.retry();
      logger.warn(`[granola] will retry saved transcript on the next poll: ${filePath}`);
    }
    await fireOnCompleteHooks(filePath, result, config);
    return result;
  };
}

export async function runBackfill(
  config: ResolvedTranscriberConfig,
  deps: ServiceDeps,
): Promise<void> {
  const queue = new SerialQueue();
  const processAndLog = makeProcessAndLog(config, deps);
  const pauseState: { blocked?: { filePath: string; errorMessage: string } } = {};

  // Intaken files land inside root_dir, so the scan below finds them again - dedupe.
  const files = new Set(config.intake ? await executeIntake(config as ConfigWithIntake) : []);
  for (const filePath of await scanInputFiles(config)) {
    files.add(filePath);
  }

  for (const filePath of files) {
    queue.enqueue(async () => {
      if (pauseState.blocked) return;
      const result = await processAndLog(filePath);
      if (result.status === "blocked") {
        pauseState.blocked = { filePath, errorMessage: result.errorMessage };
      }
    });
  }
  await queue.onIdle();
  if (pauseState.blocked) {
    throw new Error(
      `Backfill stopped after LLM failure for ${pauseState.blocked.filePath}: ${pauseState.blocked.errorMessage}`,
    );
  }
}

export async function runService(
  config: ResolvedTranscriberConfig,
  deps: ServiceDeps,
): Promise<AsyncHandle> {
  const queue = new SerialQueue();
  const pending = new Set<string>();
  const processAndLog = makeProcessAndLog(config, deps);
  let paused = false;
  let intakeWatcher: AsyncHandle | null = null;
  let granolaWatcher: AsyncHandle | null = null;

  const enqueuePath = (filePath: string, job?: GranolaJob): void => {
    if (paused || pending.has(filePath)) {
      return;
    }
    pending.add(filePath);
    queue.enqueue(async () => {
      try {
        if (paused) return;
        const result = await processAndLog(filePath, job);
        if (result.status === "blocked") {
          paused = true;
          intakeWatcher?.stop();
          granolaWatcher?.stop();
          logger.error(
            `[service] processing paused after LLM failure; intake stopped, source files preserved. Restart Cassette after fixing the LLM configuration or upstream service.`,
          );
        }
      } finally {
        pending.delete(filePath);
      }
    });
  };

  // Check credentials before intake can move files. Resolve the root after intake.
  const granolaDeps = config.granola
    ? { ...deps.granola, client: deps.granola?.client ?? createGranolaClient() }
    : null;
  const configWithIntake = config.intake ? (config as ConfigWithIntake) : null;

  // Intaken files land inside root_dir, so the scan below finds them again. Collect both
  // before enqueuing: `pending` alone would miss a duplicate whose first run already finished.
  const startupFiles = new Set(configWithIntake ? await executeIntake(configWithIntake) : []);
  for (const filePath of await scanInputFiles(config)) {
    startupFiles.add(filePath);
  }
  // Startup intake can create the directory used for Granola's state key.
  const granola = granolaDeps
    ? await createGranolaSync(config, enqueuePath, granolaDeps).catch((error: unknown) => {
        if (!(error instanceof GranolaStateError)) throw error;
        logger.error(
          `[granola] ${error.message}. Imports paused. Restore the state and restart Cassette.`,
        );
        return null;
      })
    : null;

  // Finish reading pending archives before opening any long-lived watchers.
  if (granola) await granola.recover();
  for (const filePath of startupFiles) {
    enqueuePath(filePath);
  }

  const mainWatcher = startRecursiveWatcher({ config, onFilePath: enqueuePath });
  intakeWatcher =
    configWithIntake && !paused
      ? startIntakeWatcher({ config: configWithIntake, onIntake: enqueuePath })
      : null;
  if (granola && config.granola && !paused) {
    granolaWatcher = startGranolaPolling(granola, config.granola.poll_interval_ms);
  }

  return {
    stop: () => {
      mainWatcher.stop();
      intakeWatcher?.stop();
      granolaWatcher?.stop();
    },
    onIdle: async () => {
      await intakeWatcher?.onIdle();
      await mainWatcher.onIdle();
      await granolaWatcher?.onIdle();
      await queue.onIdle();
    },
  };
}
