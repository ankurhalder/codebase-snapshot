/**
 * Validation, health and explain off the JSON-RPC thread.
 *
 * These are repository-wide scans. `snapshot_generate` already ran in a worker, but `validate`,
 * `health`, `review` and `explain` still ran synchronously: a 3,000-file audit stopped the server
 * answering ping and `notifications/cancelled` for seconds. The worker imports the package entry
 * and calls the same functions the handlers used, so there is no second implementation.
 *
 * The resolved config crosses the boundary. In MCP and serve it comes from a data-only config, so
 * it contains no functions; RegExp values (compiled secret rules) are structured-cloneable.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { workerEntry } from "./generate-worker.js";

const WORKER_SOURCE = `
(async () => {
  // Eval-mode workers are CommonJS on older Node releases and ESM on newer ones. A static
  // require call here loaded on 18 and threw "require is not defined" on 24; a dynamic import
  // works in both and also keeps the entry loader asynchronous.
  const { parentPort, workerData } = await import("node:worker_threads");
  try {
    const mod = await import(workerData.entryUrl);
    if (workerData.task === "health") {
      parentPort.postMessage({ ok: true, result: mod.auditSnapshot(workerData.options) });
      return;
    }
    if (workerData.task === "ts-refs") {
      parentPort.postMessage({
        ok: true,
        result: mod.findSymbolReferences(workerData.options),
      });
      return;
    }
    if (workerData.task === "ts-batch-refs") {
      parentPort.postMessage({
        ok: true,
        result: mod.findMultipleSymbolReferences(workerData.options),
      });
      return;
    }
    if (workerData.task === "validate-workspace") {
      const baseConfig = mod.resolveConfig(
        workerData.sourceConfig,
        workerData.cliOptions,
        workerData.root
      );
      const effectiveConfig = workerData.overrides
        ? mod.normalizeResolvedConfig({ ...baseConfig, ...workerData.overrides })
        : baseConfig;
      parentPort.postMessage({
        ok: true,
        result: mod.validateSnapshot(effectiveConfig),
      });
      return;
    }
    if (workerData.task === "explain") {
      // Do not revive functions from their source: preset layer/kind helpers capture prefixes,
      // suffixes and needles, so a re-evaluated arrow loses those bindings and throws. The
      // workspace already records the source config and CLI options for exactly this reload.
      const config = mod.resolveConfig(workerData.sourceConfig, workerData.cliOptions, workerData.root);
      parentPort.postMessage({
        ok: true,
        result: mod.explainPath(config, workerData.path),
      });
      return;
    }
    parentPort.postMessage({ ok: false, message: "unknown analysis task" });
  } catch (error) {
    parentPort.postMessage({
      ok: false,
      message: error && error.message ? error.message : String(error),
    });
  }
})();
`;

export type AnalysisTask =
  | {
      task: "validate-workspace";
      root: string;
      sourceConfig: unknown;
      cliOptions: unknown;
      overrides?: Record<string, unknown>;
    }
  | { task: "health"; options: unknown }
  | {
      task: "explain";
      root: string;
      sourceConfig: unknown;
      cliOptions: unknown;
      path: string;
    }
  | { task: "ts-refs"; options: unknown }
  | { task: "ts-batch-refs"; options: unknown };

export type AnalysisResult =
  | { ok: true; result: unknown }
  | { ok: false; message: string };

export function analysisInWorker(
  request: AnalysisTask,
  signal?: AbortSignal
): Promise<AnalysisResult> {
  return new Promise<AnalysisResult>((resolve) => {
    let settled = false;
    let worker: Worker | null = null;
    const timer = setTimeout(() => {
      finish({ ok: false, message: "The analysis worker exceeded its two-minute timeout." });
    }, 120_000);
    timer.unref();
    const onAbort = (): void => {
      finish({ ok: false, message: "The analysis was cancelled." });
    };
    const finish = (result: AnalysisResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const terminated = worker === null ? Promise.resolve(undefined) : worker.terminate();
      void terminated.catch(() => undefined).then(() => resolve(result));
    };
    if (signal?.aborted === true) {
      finish({ ok: false, message: "The analysis was cancelled." });
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    const isCjs = typeof __dirname !== "undefined";
    const directory = isCjs ? __dirname : path.dirname(fileURLToPath(import.meta.url));
    try {
      worker = new Worker(WORKER_SOURCE, {
        eval: true,
        workerData: {
          entryUrl: workerEntry(directory, isCjs).url,
          ...request,
        },
      });
    } catch (error) {
      finish({
        ok: false,
        message:
          "Could not start the analysis worker: " +
          (error instanceof Error ? error.message : String(error)),
      });
      return;
    }
    worker.on("message", (message: AnalysisResult) => finish(message));
    worker.on("error", (error: Error) => finish({ ok: false, message: error.message }));
    worker.on("exit", (code: number) => {
      if (!settled) {
        finish({ ok: false, message: "The analysis worker exited (code " + code + ") without a result." });
      }
    });
  });
}
