// Bound local discovery before we rank a single page. Nothing discovered in
// the checkout is loaded as code, evaluated as a shell command or uploaded.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const MAX_ENTRIES = 4000;
const MAX_DEPTH = 6;
const SKIP = new Set(["node_modules", "vendor", "dist", "build", "target", "coverage", "__pycache__", "venv", "env",
  "fixtures", "__fixtures__", "testdata", "node_modules_cache"]);
const TASK_FILES = new Set([
  "package.json", "Makefile", "makefile", "GNUmakefile", "justfile", "Justfile",
  "pyproject.toml", "tox.ini", "noxfile.py", "go.mod", "Cargo.toml", "pom.xml",
  "build.gradle", "build.gradle.kts", "composer.json", "Rakefile", "mix.exs", "Package.swift", "CMakeLists.txt",
]);
const docs = ["agents.md", "contributing.md", "claude.md"];
export const taskfile = /^taskfile(?:\.dist)?\.ya?ml$/i;
export const isDocument = (file: string) => docs.includes(path.basename(file).toLowerCase());
const terms = (value: string) => [...new Set(value.toLowerCase().match(/[a-z0-9]{3,48}/g) ?? [])].slice(0, 64);

function checkout(start: string, home: string): string | undefined {
  let dir = start;
  for (let depth = 0; depth < 32 && dir !== home && dir !== path.dirname(dir); depth++) {
    try {
      const marker = fs.lstatSync(path.join(dir, ".git"));
      return marker.isDirectory() || marker.isFile() ? dir : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
    dir = path.dirname(dir);
  }
}

// Only compare committed trees. No working-tree filters, hooks, network,
// external diff drivers or repository-supplied command strings.
function repositoryMetadata(root: string, needFiles: boolean) {
  const git = (...args: string[]) => {
    try {
      return execFileSync("git", ["--no-pager", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args], {
        cwd: root, timeout: 1000, maxBuffer: 64 * 1024, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_NO_LAZY_FETCH: "1",
          GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      });
    } catch { return undefined; }
  };
  const base = ["refs/remotes/origin/HEAD", "refs/heads/main", "refs/heads/master"].find(ref =>
    git("rev-parse", "--verify", "--quiet", ref + "^{commit}") !== undefined);
  const instructions = base && git("ls-tree", "--name-only", base, "--", "AGENTS.md", "agents.md")?.trim();
  const diff = needFiles && base ? git("diff", "--name-only", "-z", "--no-ext-diff", "--no-textconv",
    "--no-renames", "--ignore-submodules=all", base + "...HEAD", "--") : undefined;
  return { base, instructions, files: diff?.split("\0").filter(Boolean) ?? [], incomplete: Boolean(base && needFiles && diff === undefined) };
}

export function discover(root: string, home: string, features: string, changedFiles: string[] | undefined,
    skip: (reason: string, file: string) => void, note: (message: string) => void) {
  const top = checkout(root, home);
  const repo = top ?? root;
  const metadata = top ? repositoryMetadata(top, !changedFiles) : undefined;
  const files = changedFiles ?? metadata?.files ?? [];
  if (metadata?.incomplete) note("Could not read a bounded local change list. Supply changedFiles to rank by path.");
  if (files.length > 128) skip("Changed-file ranking limited to 128 paths", files[128]!);
  const changed = files.slice(0, 128).filter(file => file.length <= 512);
  const words = terms(features);
  const touched = new Set<string>();
  for (const file of changed) {
    let cursor = file.indexOf("/");
    while (cursor > 0) {
      touched.add(file.slice(0, cursor));
      cursor = file.indexOf("/", cursor + 1);
    }
  }
  const relative = (file: string) => path.relative(repo, file).split(path.sep).join("/");
  const featureScore = (text: string) => {
    const haystack = text.toLowerCase();
    return words.reduce((n, keyword) => n + Number(haystack.includes(keyword)), 0);
  };
  const pathScore = (file: string) => {
    const dir = relative(path.dirname(file));
    if (!dir) return 0;
    return touched.has(dir) ? Math.min(10, dir.split("/").length) : 0;
  };
  const score = (file: string, text = "") => 10 * pathScore(file) + featureScore(relative(file) + " " + text);
  const instructions = new Set<string>(), skills: string[] = [], tasks: string[] = [];
  // Only read instruction files on the ancestry of a selected subdirectory.
  // Never scan sibling packages or the user's home directory.
  for (let dir = root; ; dir = path.dirname(dir)) {
    for (const name of ["AGENTS.md", "agents.md", "CLAUDE.md", "CONTRIBUTING.md"]) {
      const target = path.join(dir, name);
      try { if (fs.lstatSync(target).isFile()) instructions.add(target); } catch { /* absent */ }
    }
    // The standard GitHub community file can be linked from AGENTS.md.
    // Inspect just that file, never workflows or symlinks into a different tree.
    const github = path.join(dir, ".github");
    const guide = path.join(github, "CONTRIBUTING.md");
    try {
      if (fs.lstatSync(github).isDirectory() && fs.lstatSync(guide).isFile()) instructions.add(guide);
    } catch { /* absent */ }
    if (dir === repo) break;
  }
  let entries = 0;
  const walk = (directory: string, depth: number, skillsOnly = false) => {
    if (depth > MAX_DEPTH || entries >= MAX_ENTRIES) {
      skip(depth > MAX_DEPTH ? "Directory depth limit" : "File discovery limit", relative(directory));
      return;
    }
    const children: fs.Dirent[] = [];
    try {
      const handle = fs.opendirSync(directory);
      try {
        let entry: fs.Dirent | null;
        while ((entry = handle.readSync()) !== null) {
          if (++entries > MAX_ENTRIES) { skip("File discovery limit", relative(directory) || "."); break; }
          children.push(entry);
        }
      } finally { handle.closeSync(); }
    } catch { skip("Unreadable directories", relative(directory) || "."); return; }
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of children) {
      if (!entry.isFile()) continue;
      const file = path.join(directory, entry.name);
      if (entry.name === "SKILL.md") {
        if (skillsOnly || directory === root) skills.push(file);
        else skip("Non-contributor skill paths", relative(file));
      } else if (!skillsOnly && isDocument(file)) instructions.add(file);
      else if (!skillsOnly && (TASK_FILES.has(entry.name) || taskfile.test(entry.name) || /\.(?:csproj|fsproj)$/.test(entry.name))) tasks.push(file);
    }
    const folders = children.filter(entry => entry.isDirectory()).map(entry => {
      const child = path.join(directory, entry.name);
      return { child, rank: score(path.join(child, "_")) };
    }).sort((a, b) => b.rank - a.rank);
    for (const { child } of folders) {
      const name = path.basename(child);
      if (SKIP.has(name)) { skip("Generated, dependency or fixture directories", relative(child)); continue; }
      if (!name.startsWith(".")) walk(child, depth + 1, skillsOnly);
      else if (!skillsOnly && [".claude", ".codex", ".agents"].includes(name)) {
        const library = path.join(child, "skills");
        try { if (fs.lstatSync(library).isDirectory()) walk(library, depth + 1, true); } catch { /* absent */ }
      }
    }
  };
  walk(root, 0);
  const rootDoc = (file: string) => relative(file) === ".github/CONTRIBUTING.md" ? 1
    : path.dirname(file) === repo ? docs.indexOf(path.basename(file).toLowerCase()) : 3;
  if (metadata?.instructions && ![...instructions].some(file => rootDoc(file) === 0)) {
    note("AGENTS.md is absent from this checkout but present on " + metadata.base + ". Review the branch difference before grading.");
  }
  const byRelevance = (a: string, b: string) => score(b) - score(a) || a.localeCompare(b);
  return { repo, score, relative, skills: skills.sort(byRelevance), tasks: tasks.sort(byRelevance),
    instructions: [...instructions].sort((a, b) => rootDoc(a) - rootDoc(b) || byRelevance(a, b)) };
}
