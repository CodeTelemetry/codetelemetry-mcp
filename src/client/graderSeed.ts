// Local, bounded source discovery for Grader setup. Files are data: never import
// a task file, evaluate a build system, or run a discovered command.
import fs from "node:fs";
import { discover, isDocument, taskfile } from "./graderDiscovery.ts";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";

export type GraderMatcherNode =
  | { field: string; operator: string; value?: string | string[] }
  | { all: GraderMatcherNode[] }
  | { any: GraderMatcherNode[] }
  | { not: GraderMatcherNode };
export type GraderCheck = {
  id: string;
  name: string;
  category: string;
  description?: string;
  weight: number;
  satisfactionMode: "observed" | "successful";
  minimumOccurrences: number;
  aggregationMode: "once";
  enabled: boolean;
  repositoryId?: string;
  matcherRule: { include: GraderMatcherNode; exclude?: GraderMatcherNode };
};
export type GraderSeed = {
  features: string;
  sources: Array<{ path: string; kind: "instructions" | "skill"; text: string; truncated: boolean }>;
  candidates: Array<{ source: string; command: string; inferred: boolean; alsoDeclared?: number; check: GraderCheck }>;
  warnings: string[];
  totalCandidates: number;
  nextOffset?: number;
  nextSourceOffset?: number;
  skipped: Array<{ reason: string; count: number; examples: string[] }>;
  truncated: boolean;
};

const MAX_FILE_BYTES = 64 * 1024;
const MAX_CANDIDATES = 30;
const MAX_POOL = 1024;
const MAX_SOURCES = 12;
const MAX_BYTES = 4 * 1024 * 1024;

/** No-follow open, bounded read, and fstat avoid links, FIFOs, and growth races. */
function readSource(file: string): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error("not a regular file of at most 64 KiB");
    const data = Buffer.alloc(MAX_FILE_BYTES + 1);
    const bytes = fs.readSync(fd, data, 0, data.length, 0);
    if (bytes > MAX_FILE_BYTES) throw new Error("file exceeds 64 KiB");
    return data.subarray(0, bytes).toString("utf8");
  } finally { fs.closeSync(fd); }
}

const categoryNames: Record<string, string> = {
  unit_test: "Unit tests",
  integration_test: "Integration tests",
  end_to_end_test: "End-to-end tests",
  coverage: "Coverage",
  security_validation: "Security checks",
  static_analysis: "Static analysis",
  environment_validation: "Build",
};

function category(name: string): string | undefined {
  if (/(?:^|[:_\-])(deploy|publish|release|install|watch|dev|serve|clean|fix)(?:$|[:_\-])/.test(name)) return undefined;
  if (/(?:e2e|end.to.end)/.test(name)) return "end_to_end_test";
  if (/integration/.test(name)) return "integration_test";
  if (/coverage|cov$/.test(name)) return "coverage";
  if (/(?:^|[:_\-])(test|tests|spec|unit)(?:$|[:_\-])/.test(name)) return "unit_test";
  if (/audit|security/.test(name)) return "security_validation";
  if (/lint|check|typecheck|type-check|format|verify/.test(name)) return "static_analysis";
  if (/(?:^|[:_-])(?:build|compile|codegen|generate|generators?)(?:$|[:_-])/.test(name)) return "environment_validation";
  return undefined;
}
const condition = (field: string, value: string | string[]): GraderMatcherNode => ({
  field, operator: Array.isArray(value) ? "contains" : "equals", value,
});
const shell = (executable: string, args: string[] = [], operation?: string): GraderMatcherNode => ({ all: [
  condition("source", "shell"), condition("executable", executable),
  ...(operation ? [condition("operation", operation)] : []),
  ...args.map((arg) => condition("normalizedArguments", [arg])),
] });
const targetMatcher = (executable: string, target: string): GraderMatcherNode => ({ all: [
  condition("source", "shell"), condition("executable", executable),
  { any: [condition("operation", target), condition("normalizedArguments", [target])] },
] });

type SeedOptions = {
  root: string; features: string; skillPaths?: string[]; repositoryId?: string;
  changedFiles?: string[]; offset?: number; limit?: number; sourceOffset?: number;
};

// Extract plain examples only. No evaluation, substitutions or shell pipelines.
function commands(text: string, emit: (command: string, name: string, matcher: GraderMatcherNode) => void) {
  const tools = new Set(["make", "task", "just", "rake", "cargo", "mvn", "mvnw", "gradle", "gradlew",
    "uv", "pytest", "python", "python3", "go", "git", "pre-commit", "ruff", "dotnet", "ctest", "tox"]);
  const parse = (example: string) => {
    const command = example.trim().replace(/^\$\s+/, "");
    if (!command || command.length > 256 || /[^a-zA-Z0-9._/@:+*,= \t-]/.test(command.replace(/<[\w-]+>/g, "placeholder")) ||
        /(?:password|api[-_]?key|token=|secret=|--watch|--fix\b|--dry-run|--no-run|--collect-only|--help|--version|--listTests)/i.test(command)) return;
    const [raw, ...args] = command.split(/\s+/);
    const exe = raw!.replace(/^\.\//, "");
    if (args.length > 24 || args.some(arg => arg.length > 96)) return;
    if (["npm", "pnpm", "yarn", "bun"].includes(exe)) {
      const task = args[0] === "run" ? args[1] : args[0];
      if (!task || !/^[\w][\w.:-]*$/.test(task) || !category(task.toLowerCase())) return;
      emit(command, task, { all: [
        condition("source", "shell"), condition("executable", exe), condition("packageScript", task),
        ...args.slice(args[0] === "run" ? 2 : 1).filter(a => a !== "--").map(a => condition("normalizedArguments", [a])),
      ] });
      return;
    }
    if (!tools.has(exe) || /\b(?:deploy|publish|release|install|clean|serve|watch|push|fix)\b/.test(command)) return;
    const label = command.toLowerCase();
    const name = /clippy|fmt|pre-commit|checkstyle|lint|format|diff --check|vet|check/.test(label) ? "check"
      : /pytest|test|tox|spec|verify/.test(label) ? "test" : /build|compile/.test(label) ? "build" : "";
    if (!name || (exe === "git" && !/^git diff --check(?: |$)/.test(command))) return;
    if (["task", "make", "just", "rake"].includes(exe) && args.length === 1) emit(command, name, targetMatcher(exe, args[0]!));
    else {
      const operation = ["cargo", "go", "git", "dotnet", "mvn", "gradle"].includes(exe) && args[0] && !args[0].startsWith("-") ? args.shift() : undefined;
      emit(command, name, shell(exe, args.filter(a => a !== "--"), operation));
    }
  };
  // Plain shell examples often wrap a selector onto the next line or
  // explain it after whitespace and '#'. Keep the entire joined example
  // subject to the same allowlist. Never split compound commands into parts.
  for (const line of text.replace(/\\\r?\n[ \t]*/g, " ").split(/\r?\n/)) {
    if (line.length > 1024) continue;
    if (line.includes("`")) {
      for (const match of line.matchAll(/`([^`]+)`/g)) parse(match[1]!);
    } else parse(line.replace(/[ \t]+#.*$/, "").replace(/^\s*(?:[-*+] |\d+\. )?(?:run |execute )?/i, "").replace(/[ \t]+/g, " "));
  }
}

export function seedGraderConfig(options: SeedOptions): GraderSeed {
  const root = fs.realpathSync(options.root);
  // MCP hosts sometimes launch in HOME. That is not consent to discover
  // global skill libraries; those files need explicit skillPaths selection.
  const home = fs.realpathSync(os.homedir());
  if (root === home || root === path.parse(root).root) throw new Error("Choose a project directory as repositoryPath; select global SKILL.md files explicitly with skillPaths.");
  if (!fs.statSync(root).isDirectory()) throw new Error("repositoryPath must be a directory");
  const result: GraderSeed = { features: options.features, sources: [], candidates: [], totalCandidates: 0, skipped: [], warnings: [], truncated: false };
  const notes = new Set<string>();
  const note = (message: string) => { if (notes.size < 8) notes.add(message.slice(0, 200)); };
  const skip = (reason: string, file: string) => {
    let item = result.skipped.find(row => row.reason === reason);
    if (!item) result.skipped.push(item = { reason, examples: [], count: 0 });
    item.count++;
    if (item.examples.length < 3) item.examples.push(file.slice(0, 96));
    result.truncated = true;
  };
  const plan = discover(root, home, options.features, options.changedFiles, skip, note);
  const visited = new Set<string>();
  const seenCandidates = new Set<string>();
  let bytes = 0;
  type Ranked = { candidate: GraderSeed["candidates"][number]; rank: number; instruction: boolean };
  const pool: Ranked[] = [];
  const documents: Array<{ file: string; text: string; rank: number }> = [];
  const add = (file: string, command: string, label: string, matcher: GraderMatcherNode, inferred = false) => {
    const kind = category(label.toLowerCase());
    if (!kind || command.length > 256 || /[\r\n\x00]/.test(command)) return;
    const source = plan.relative(file);
    const identity = `${options.repositoryId ?? root}\0${source}\0${command}`;
    if (seenCandidates.has(identity)) return;
    if (pool.length >= MAX_POOL) { note("Command discovery limit reached."); result.truncated = true; return; }
    seenCandidates.add(identity);
    // A local checkout is not a recorded command field. Keep the source
    // for review and disambiguate duplicate scripts after discovery.
    const instruction = isDocument(file);
    const rank = (instruction ? (path.dirname(file) === plan.repo || source === ".github/CONTRIBUTING.md" ? 1000 : 500) : 0) +
      (inferred ? 0 : 4) + plan.score(file, command);
    pool.push({ rank, instruction, candidate: { source, command, inferred, check: {
      id: `seed-${createHash("sha256").update(identity).digest("hex").slice(0, 16)}`,
      name: `${categoryNames[kind]} · ${command}`.slice(0, 120), category: kind,
      description: [
        "Count one successful run.",
        "Ignore watch, list-only, dry-run, no-run, help and version flags listed below.",
        inferred ? `Inferred from ${source}. Confirm the command in project docs.` : `Declared in ${source}.`,
      ].join(" ").slice(0, 2000),
      weight: 1, satisfactionMode: "successful", minimumOccurrences: 1, aggregationMode: "once", enabled: !/<[^>]+>/.test(command),
      ...(options.repositoryId ? { repositoryId: options.repositoryId } : {}),
      matcherRule: { include: matcher,
        exclude: { field: "normalizedArguments", operator: "contains", value: ["--watch", "--watchAll", "--collect-only", "--listTests", "--dry-run", "--no-run", "--help", "--version"] } },
    } } });
  };
  const inspect = (file: string) => {
    if (visited.has(file)) return;
    visited.add(file);
    const name = path.basename(file);
    if (bytes > MAX_BYTES - MAX_FILE_BYTES || visited.size > 768) {
      skip("Source read limit", plan.relative(file)); return;
    }
    let text: string;
    try { text = readSource(file); bytes += Buffer.byteLength(text); }
    catch { skip("Unreadable, linked or oversized files", plan.relative(file)); return; }
    if (isDocument(file) || name === "SKILL.md") {
      if (isDocument(file)) commands(text, (command, label, matcher) => add(file, command, label, matcher));
      documents.push({ file, text, rank: plan.score(file, text.slice(0, 4096)) });
      return;
    }
    if (pool.length >= MAX_POOL) { skip("Command discovery limit", plan.relative(file)); return; }
    if (taskfile.test(name)) {
      let inTasks = false, indent = 0;
      for (const line of text.split(/\r?\n/)) {
        if (/^tasks:\s*(?:#.*)?$/.test(line)) { inTasks = true; continue; }
        if (!inTasks || /^\s*(?:#|$)/.test(line)) continue;
        if (/^\S/.test(line)) break;
        const row = /^( +)["']?([a-zA-Z0-9][\w:.-]{0,79})["']?:(?:\s|$)/.exec(line);
        if (!row) continue;
        indent ||= row[1]!.length;
        if (row[1]!.length === indent) add(file, "task " + row[2], row[2]!, targetMatcher("task", row[2]!));
      }
      return;
    }
    if (name === "package.json" || name === "composer.json") {
      try {
        const data = JSON.parse(text) as { scripts?: Record<string, unknown>; packageManager?: string };
        let runner = "npm";
        if (typeof data.packageManager === "string") runner = /^(pnpm|yarn|bun)@/.exec(data.packageManager)?.[1] ?? "npm";
        else for (const [lock, manager] of [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"]]) {
          if (fs.existsSync(path.join(path.dirname(file), lock!))) { runner = manager!; break; }
        }
        if (data.scripts && typeof data.scripts === "object" && !Array.isArray(data.scripts)) for (const [task, body] of Object.entries(data.scripts)) {
          if (!/^[A-Za-z0-9][A-Za-z0-9:_\-.]{0,79}$/.test(task) || typeof body !== "string") continue;
          // Discovery never runs scripts. Obvious watch/list/fix placeholders do
          // not seed a requirement that claims successful validation.
          if (/--(?:watch|fix|collect-only|listTests|dry-run)\b|no test specified|echo\s+["']?no tests/i.test(body)) continue;
          if (/^\s*vitest(?:\s|$)/.test(body) && !/(?:^|\s)(?:run|--run)(?:\s|$)/.test(body)) continue;
          if (/format/i.test(task) && !/--check|--list-different|--check-formatted/.test(body)) continue;
          add(file, `${name === "composer.json" ? "composer" : runner} run ${task}`, task,
            name === "composer.json" ? shell("composer", [task], "run") : { all: [
              condition("source", "shell"), { field: "executable", operator: "in", value: ["npm", "pnpm", "yarn", "bun"] }, condition("packageScript", task),
            ] });
        }
      } catch { skip("Invalid JSON", plan.relative(file)); }
      return;
    }
    if (/^(?:GNUmakefile|[Mm]akefile|[Jj]ustfile|Rakefile)$/.test(name)) {
      const just = /justfile/i.test(name);
      const rake = name === "Rakefile";
      const targetPattern = rake ? /^\s*task\s+[:"']([\w:-]+)/gm : /^([A-Za-z][\w.\-]*(?:[ \t]+[A-Za-z][\w.\-]*)*)[ \t]*:(?!=)/gm;
      for (const match of text.matchAll(targetPattern)) for (const task of match[1]!.split(/\s+/)) {
        const runner = rake ? "rake" : just ? "just" : "make";
        add(file, `${runner} ${task}`, task, targetMatcher(runner, task));
      }
      return;
    }
    const conventional = (command: string, label: string, exe: string, args: string[] = [], operation?: string) => add(file, command, label, shell(exe, args, operation), true);
    if (name === "pyproject.toml") {
      if (/^\[tool\.pytest(?:\.|\])/m.test(text) || /["']pytest(?:["'\s><=~!\[])/m.test(text)) conventional("python -m pytest", "test", "pytest");
      if (/^\[tool\.ruff(?:\.|\])/m.test(text)) conventional("ruff check .", "lint", "ruff", ["check", "<path>"]);
      if (/^\[tool\.mypy\]/m.test(text)) conventional("mypy .", "typecheck", "mypy");
    } else if (name === "tox.ini") conventional("tox", "test", "tox");
    else if (name === "noxfile.py") {
      for (const match of text.matchAll(/^@nox\.session(?:\([^\n]*\))?\s*\n(?:@[^\n]*\n)*def\s+(\w+)\s*\(/gm)) conventional(`nox -s ${match[1]}`, match[1]!, "nox", ["-s", match[1]!]);
    } else if (name === "go.mod") {
      conventional("go test ./...", "test", "go", ["<path>"], "test");
      conventional("go vet ./...", "lint", "go", ["<path>"], "vet");
    } else if (name === "Cargo.toml") {
      conventional("cargo test", "test", "cargo", [], "test");
      conventional("cargo check", "check", "cargo", [], "check");
    } else if (name === "pom.xml") conventional("mvn test", "test", "mvn", [], "test");
    else if (/^build\.gradle/.test(name)) {
      const wrapper = fs.existsSync(path.join(path.dirname(file), "gradlew"));
      conventional(`${wrapper ? "./gradlew" : "gradle"} test`, "test", wrapper ? "gradlew" : "gradle", wrapper ? ["test"] : [], wrapper ? undefined : "test");
    } else if (name === "mix.exs") conventional("mix test", "test", "mix", [], "test");
    else if (name === "Package.swift") conventional("swift test", "test", "swift", [], "test");
    else if (name.endsWith(".csproj") || name.endsWith(".fsproj")) conventional(`dotnet test ${name}`, "test", "dotnet", ["<path>"], "test");
    else if (name === "CMakeLists.txt" && /enable_testing\s*\(|include\s*\(\s*CTest\s*\)/i.test(text)) conventional("ctest --test-dir build", "test", "ctest", ["--test-dir", "build"]);
  };
  for (const file of plan.instructions) inspect(file);
  for (const selected of options.skillPaths ?? []) {
    const absolute = path.resolve(root, selected);
    if (fs.realpathSync(absolute) !== absolute) throw new Error("skillPaths must not contain symbolic links");
    if (path.basename(absolute) !== "SKILL.md") throw new Error("skillPaths must name SKILL.md files");
    inspect(absolute);
  }
  // Reserve space for the most relevant contributor skills before large manifest trees.
  for (const file of plan.skills.slice(0, MAX_SOURCES)) inspect(file);
  for (const file of plan.tasks) inspect(file);
  for (const file of plan.skills.slice(MAX_SOURCES)) inspect(file);
  const sourceRank = new Map(plan.instructions.map((name, i) => [name, i]));
  documents.sort((a, b) => (sourceRank.get(a.file) ?? Infinity) - (sourceRank.get(b.file) ?? Infinity) || b.rank - a.rank);
  pool.sort((a, b) => b.rank - a.rank);
  const unique = new Map<string, Ranked>();
  const groups = new Map<string, GraderSeed["candidates"]>();
  for (const row of pool) {
    const c = row.candidate;
    const prior = unique.get(c.command);
    if (prior) {
      prior.candidate.alsoDeclared = (prior.candidate.alsoDeclared ?? 0) + 1;
      // A convention duplicated across modules is unsafe to credit without
      // package scope. A root instruction can also name the root task itself.
      if (!prior.instruction || path.dirname(prior.candidate.source) !== path.dirname(c.source)) {
        prior.candidate.check.enabled = false;
        note("Multiple sources match " + c.command + ". Check the recorded package scope before enabling it.");
      }
      continue;
    }
    unique.set(c.command, row);
    const key = JSON.stringify(c.check.matcherRule.include);
    const group = groups.get(key) ?? [];
    group.push(c);
    groups.set(key, group);
    result.candidates.push(c);
  }
  // Compute ambiguity across the entire bounded pool, before slicing a page.
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    note("Multiple sources match " + group[0]!.command + ". Check the recorded package scope before enabling these candidates.");
    for (const { check } of group) check.enabled = false;
  }
  if (result.candidates.some(c => /<[^>]+>/.test(c.command))) note("Replace placeholders and verify the recorded arguments before enabling a command template.");
  const offset = options.offset ?? 0, sourceOffset = options.sourceOffset ?? 0;
  result.totalCandidates = result.candidates.length;
  result.candidates = result.candidates.slice(offset, offset + Math.min(MAX_CANDIDATES, options.limit ?? MAX_CANDIDATES));
  let consumed = 0, remaining = 24_000;
  for (const doc of documents) {
    const start = Math.max(0, sourceOffset - consumed);
    consumed += doc.text.length;
    if (start >= doc.text.length || result.sources.length >= MAX_SOURCES || !remaining) continue;
    let text = doc.text.slice(start, start + remaining);
    if (/[\uD800-\uDBFF]$/.test(text)) { text = text.slice(0, -1); remaining = text.length; }
    result.sources.push({ path: plan.relative(doc.file), kind: isDocument(doc.file) ? "instructions" : "skill",
      text, truncated: start > 0 || start + text.length < doc.text.length });
    remaining -= text.length;
  }
  result.warnings = [...notes];
  for (const entry of result.skipped) result.warnings.push(entry.reason + " (" + entry.count + "). See skipped for examples.");
  const wireBytes = () => Buffer.byteLength(JSON.stringify(result)) + Buffer.byteLength(JSON.stringify(JSON.stringify(result, null, 2)));
  // Reserve space for offsets and notices and at least one candidate, then
  // remove the lowest-priority tail. Never shorten a root document for a skill.
  while (wireBytes() > 50 * 1024) {
    if (result.candidates.length > 1) result.candidates.pop();
    else if (result.sources.length > 1) result.sources.pop();
    else if (result.skipped.some(entry => entry.examples.length > 1)) {
      for (const entry of result.skipped) entry.examples.splice(1);
    } else if (result.sources[0]?.text) {
      const doc = result.sources[0];
      doc.text = doc.text.slice(0, Math.floor(doc.text.length * 0.85)).replace(/[\uD800-\uDBFF]$/, "");
      doc.truncated = true;
    } else break;
  }
  if (wireBytes() > 50 * 1024 || (result.sources.length && !result.sources[0]!.text)) {
    throw new Error("Seed has too much escaped text for a useful page. Shorten features or select a narrower path.");
  }
  const next = offset + result.candidates.length;
  if (next < result.totalCandidates) {
    result.nextOffset = next;
    result.warnings.push("More commands available. Continue with offset " + next + ".");
    result.truncated = true;
  }
  const nextSource = sourceOffset + result.sources.reduce((n, source) => n + source.text.length, 0);
  if (nextSource < consumed) {
    result.nextSourceOffset = nextSource;
    result.warnings.push("More instruction text available. Continue with sourceOffset " + nextSource + ".");
    result.truncated = true;
  }
  return result;
}
