import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { stripJsonComments } from "./ast/structured.js";
import { readConfinedText } from "./security/confine.js";

export type RunnerKind = "vitest" | "jest" | "node-test" | "none";

export interface RunnerPlan {
  kind: RunnerKind;
  command: string;
  args: string[];
  selectedTests: string[];
  warning?: string;
}

export interface RunnerResult extends RunnerPlan {
  exitCode: number | null;
  signal: string | null;
  skipped: boolean;
  timedOut: boolean;
}

const FULL_SUITE_TRIGGER =
  /(^|\/)(package\.json|tsconfig[^/]*\.json|jsconfig[^/]*\.json|vitest\.config\.[cm]?[jt]s|jest\.config\.[cm]?[jt]s|snapshot\.config\.[cm]?[jt]s|pnpm-workspace\.yaml|yarn\.lock|package-lock\.json|pnpm-lock\.yaml|\.github\/workflows\/)/;

function packageJson(cwd: string): Record<string, unknown> | null {
  const read = readConfinedText(cwd, "package.json", 4 * 1024 * 1024);
  if (!read.ok) return null;
  try {
    const parsed = JSON.parse(stripJsonComments(read.text)) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const CASE_INSENSITIVE_PATHS = process.platform === "win32" || process.platform === "darwin";

function foldPath(value: string): string {
  return CASE_INSENSITIVE_PATHS ? value.toLowerCase() : value;
}

function insideDirectory(root: string, candidate: string): boolean {
  const normalizedRoot = foldPath(path.resolve(root));
  const normalizedCandidate = foldPath(path.resolve(candidate));
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(normalizedRoot + path.sep)
  );
}

function confinedFile(cwd: string, relative: string): string | null {
  try {
    const realRoot = fs.realpathSync(cwd);
    const candidate = path.resolve(cwd, relative);
    if (!insideDirectory(cwd, candidate)) return null;
    const stat = fs.lstatSync(candidate);
    if (!stat.isFile()) return null;
    const realTarget = fs.realpathSync(candidate);
    if (!insideDirectory(realRoot, realTarget)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

function hasPackage(cwd: string, name: string): boolean {
  return confinedFile(cwd, path.join("node_modules", name, "package.json")) !== null;
}

function sanitizePaths(cwd: string, paths: readonly string[]): string[] {
  const root = path.resolve(cwd);
  return paths
    .map((value) => value.replace(/\\/g, "/").replace(/^\.\/+/, ""))
    .filter((value) => {
      if (value.length === 0 || value.startsWith("/") || /^[A-Za-z]:\//.test(value)) return false;
      if (value.split("/").includes("..")) return false;
      return insideDirectory(root, path.resolve(root, value));
    })
    .map((value) => (value.startsWith("-") ? "./" + value : value));
}

function unsupportedCustomScript(script: string): boolean {
  const trimmed = script.trim();
  if (trimmed.length === 0) return false;
  if (/no test specified/i.test(trimmed)) return false;
  if (/\b(?:vitest|jest)\b/.test(trimmed)) return false;
  if (/\bnode\b[^|&;]*--test\b/.test(trimmed)) return false;
  return true;
}

export function planTestRun(
  cwd: string,
  input: { changedPaths: readonly string[]; testPaths: readonly string[] }
): RunnerPlan {
  const changed = sanitizePaths(cwd, input.changedPaths);
  const tests = sanitizePaths(cwd, input.testPaths);
  const trigger = changed.find((file) => FULL_SUITE_TRIGGER.test(file));
  const warning =
    trigger === undefined
      ? undefined
      : trigger + " is a build or test configuration change; the selective run may be incomplete, so run the full suite too.";
  const scripts = packageJson(cwd)?.scripts;
  const testScript = typeof scripts === "object" && scripts !== null && !Array.isArray(scripts)
    ? (scripts as Record<string, unknown>).test
    : undefined;
  const script = typeof testScript === "string" ? testScript : "";

  if (hasPackage(cwd, "vitest") || /\bvitest\b/.test(script)) {
    const entry = ["node_modules/vitest/vitest.mjs", "node_modules/vitest/dist/cli.js"]
      .map((relative) => confinedFile(cwd, relative))
      .find((resolved): resolved is string => resolved !== null);
    if (entry !== undefined) {
      if (changed.length === 0) {
        return {
          kind: "none",
          command: process.execPath,
          args: [],
          selectedTests: [],
          warning: warning ?? "No changed paths were supplied for Vitest related mode; nothing was run.",
        };
      }
      return {
        kind: "vitest",
        command: process.execPath,
        args: [entry, "related", ...changed, "--run"],
        selectedTests: changed,
        ...(warning === undefined ? {} : { warning }),
      };
    }
  }
  if (hasPackage(cwd, "jest") || /\bjest\b/.test(script)) {
    const entry = confinedFile(cwd, "node_modules/jest/bin/jest.js");
    if (entry !== null) {
      if (changed.length === 0) {
        return {
          kind: "none",
          command: process.execPath,
          args: [],
          selectedTests: [],
          warning: warning ?? "No changed paths were supplied for Jest related mode; nothing was run.",
        };
      }
      return {
        kind: "jest",
        command: process.execPath,
        args: [entry, "--findRelatedTests", ...changed, "--runInBand"],
        selectedTests: changed,
        ...(warning === undefined ? {} : { warning }),
      };
    }
  }
  if (unsupportedCustomScript(script)) {
    return {
      kind: "none",
      command: process.execPath,
      args: [],
      selectedTests: [],
      warning:
        (warning === undefined ? "" : warning + " ") +
        "package.json#scripts.test uses a runner other than Vitest, Jest, or node --test; run it explicitly instead of falling back.",
    };
  }
  if (tests.length > 0) {
    return {
      kind: "node-test",
      command: process.execPath,
      args: ["--test", ...tests],
      selectedTests: tests,
      ...(warning === undefined ? {} : { warning }),
    };
  }
  return {
    kind: "none",
    command: process.execPath,
    args: [],
    selectedTests: [],
    ...(warning === undefined ? {} : { warning }),
  };
}

export function runTestPlan(cwd: string, plan: RunnerPlan): RunnerResult {
  if (plan.kind === "none") {
    return { ...plan, exitCode: null, signal: null, skipped: true, timedOut: false };
  }
  const result = spawnSync(plan.command, plan.args, {
    cwd,
    stdio: "inherit",
    shell: false,
    windowsHide: true,
    timeout: 5 * 60 * 1000,
  });
  return {
    ...plan,
    exitCode: result.status,
    signal: result.signal === null ? null : String(result.signal),
    skipped: false,
    timedOut: (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT",
  };
}
