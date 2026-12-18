/**
 * Neon Planner -> DeepSeek Executor -> Neon Reviewer Loop (OMP Extension v2)
 *
 * Keeps the main OMP thread 100% sticky on DeepSeek Ultrafast (:high, with
 * OpenRouter Nitro fallback) so DeepSeek drives OMP's full native tool suite at
 * 300+ tok/s with 95%+ KV cache hits, while Gemini 4 Neon acts as the out-of-band
 * Architect/Planner before Turn 0 and git-diff Reviewer on `session_stop`:
 *
 *   Phase 1 (`before_agent_start`, out-of-band Neon Planner, effort=medium):
 *     - Skips trivial chat, async job revives (`reason !== "prompt"`), and
 *       read-only questions (never hijacks "does X work?" into a code edit).
 *     - Gathers fast (<250ms) repo-grounded context: git branch/status/log,
 *       actual workspace manifests (`go.mod`, `package.json` scripts, `Makefile`),
 *       last 2 conversation exchanges, and `rg`-matched files for prompt keywords.
 *     - Emits a crisp numbered Execution Plan + Scope/Do-Not boundaries + exact
 *       real verification commands + DeepSeek Obedience & Anti-Churn discipline.
 *
 *   Phase 2 (Main thread, 100% sticky DeepSeek Ultrafast :high):
 *     - Strictly follows Neon's plan using OMP's native tools at 300+ tok/s on
 *       warm KV cache without `:max` overthinking spirals.
 *
 *   Phase 3 (`session_stop`, out-of-band Neon Diff Reviewer, up to maxLoops):
 *     - Inspects actual `git diff` (committed since turn start + uncommitted +
 *       untracked files, falling back to repo snapshot outside git) + real tool
 *       and test outputs + plan obedience.
 *     - If Neon returns FAIL, blocks exit and injects Neon's full numbered
 *       corrective instructions straight into DeepSeek's still-warm KV cache.
 *
 * Interactive slash command:
 *   /neon-verify [on|off|status|loops <0-4>|effort <low|medium|high>]
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

interface ExtensionAPI {
  on(event: string, handler: (event: any, ctx: any) => any): void;
  registerCommand?: (
    name: string,
    command: {
      description: string;
      handler: (args: string, ctx: any) => Promise<void> | void;
    }
  ) => void;
}

interface RoutingDecision {
  prompt_index: number;
  prompt_preview?: string;
  difficulty_score: number;
  difficulty_tier: "T0" | "T1" | "T2";
  confidence: number;
  cache_strategy: string;
  decision: string;
  prev_model?: string;
  selected_model: string;
  warm_cache_tokens?: number;
  reason?: string;
}

interface RouterTraceFile {
  active_tier: string;
  active_model: string;
  active_thinking: string;
  last_turn_ts: number;
  cached_context_tokens: number;
  decisions: RoutingDecision[];
}

interface NeonAuditResult {
  verdict: "PASS" | "FAIL";
  score: number;
  summary: string;
  plan_deviations: string[];
  blockers: string[];
  security_issues: string[];
  missing_requirements: string[];
  fix_instructions: string;
}

interface NeonCallResult {
  text: string | null;
  error?: string;
  latencyMs: number;
}

const DEFAULT_BASE_URL = "https://cliproxy.risktozero.sh";
const DEFAULT_NEON_MODEL = "agy/gemini-4-neon";
const DEFAULT_SPEC_EFFORT = "medium";
const DEFAULT_AUDIT_EFFORT = "low";
const DEFAULT_MAX_LOOPS = 2;
const DEFAULT_TIMEOUT_MS = 27000; // safely below OMP's 30s EXTENSION_HANDLER_TIMEOUT_MS

const NO_TOOLS_DIRECTIVE = [
  "IMPORTANT RULES FOR THIS REQUEST (STRICTLY REQUIRED):",
  "1. Do NOT call any tools, do NOT inspect any local filesystem or workspace, do NOT run shell commands, do NOT write file links.",
  "2. Use ONLY the task prompt and inline repository/diff/tool evidence provided in this message.",
  "3. Reply immediately in ONE single text response.",
].join("\n");

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  "out",
  "vendor",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  ".omp",
  ".turbo",
  "coverage",
]);

const TEXT_EXTENSIONS = new Set([
  ".go",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".html",
  ".css",
  ".scss",
  ".json",
  ".yml",
  ".yaml",
  ".toml",
  ".md",
  ".sh",
  ".sql",
  ".mod",
  ".txt",
]);

const FILE_EDIT_TOOLS = new Set([
  "write",
  "edit",
  "ast_edit",
  "apply_patch",
  "task",
  "notebook_edit",
  "delete",
]);

const SHELL_OR_EXEC_TOOLS = new Set(["bash", "python"]);

// Explicit imperative verbs requesting code/infra modification (excludes bare "test"
// so questions like "does it work when I test the app?" stay read-only).
const STRONG_ACTION_RE =
  /\b(fix|implement|build|create|add|refactor|update|change|write|edit|debug|migrate|setup|set up|configure|install|deploy|redesign|convert|optimize|remove|delete|rename|patch|wire|enable|disable|make sure|switch|upgrade|downgrade|commit|push|merge|scaffold|generate|rewrite|integrate|run tests|write tests|add tests)\b/i;

// Implicit bug reports without an explicit verb (e.g., "still says passkey is only for web...").
const BUG_REPORT_RE =
  /\b(still says|doesn't work|does not work|not working|broken|fails|failing|crashes|crash|never loads|missing|wrong|bug|error|struggling|stuck)\b/i;

const QUESTION_START_RE =
  /^\s*(what|who|where|when|why|how|which|does|do|did|is|are|was|were|can|could|should|would|will|explain|tell me|show me|list|summarize|analyze|compare|check if)\b/i;

const STOP_WORDS = new Set([
  "this",
  "that",
  "with",
  "from",
  "have",
  "your",
  "about",
  "into",
  "when",
  "what",
  "where",
  "which",
  "does",
  "still",
  "says",
  "only",
  "should",
  "would",
  "could",
  "make",
  "sure",
  "just",
  "like",
  "want",
  "need",
  "please",
  "some",
  "more",
  "also",
  "very",
  "much",
  "really",
  "work",
  "works",
  "working",
  "setup",
  "code",
  "file",
  "files",
  "there",
  "their",
  "then",
  "than",
  "them",
  "they",
  "been",
  "being",
  "here",
]);

function shouldSkipPlanning(promptText: string): boolean {
  const clean = promptText.trim();
  if (!clean) return true;
  if (clean.startsWith("/")) return true;

  const hasStrongAction = STRONG_ACTION_RE.test(clean);
  const hasBugReport = BUG_REPORT_RE.test(clean);
  const looksLikeQuestion = QUESTION_START_RE.test(clean) || clean.endsWith("?");

  // Pure questions without an explicit modification ask (e.g. "does it work on expo? when I test the app?")
  if (looksLikeQuestion && !hasStrongAction) {
    return true;
  }
  // Tiny conversational replies ("yes", "ok", "thanks", "looks good", "nice")
  if (clean.length < 24 && !hasStrongAction && !hasBugReport && !/[./\\`]/.test(clean)) {
    return true;
  }
  return false;
}

function readEnv(name: string, fallback: string): string {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : fallback;
}

function readIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function loadCliproxyKey(): string {
  const envKey = process.env.CLIPROXY_API_KEY?.trim();
  if (envKey) return envKey;
  const keyPath = path.join(os.homedir(), ".config", "cliproxy", "api-key");
  try {
    return fs.readFileSync(keyPath, "utf8").trim();
  } catch {
    return "";
  }
}

function loadTraceFile(filePath: string): RouterTraceFile {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.decisions)) {
      return parsed as RouterTraceFile;
    }
  } catch {
    // fresh file
  }
  return {
    active_tier: "T1",
    active_model: "cliproxy/fireworks/deepseek-v4.1-flash-ultrafast",
    active_thinking: "high",
    last_turn_ts: 0,
    cached_context_tokens: 0,
    decisions: [],
  };
}

function saveTraceFile(filePath: string, trace: RouterTraceFile): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(trace, null, 2) + "\n", "utf8");
  } catch {
    // non-fatal observability write
  }
}

function truncateText(s: string, maxChars: number): string {
  const clean = s.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, maxChars - 3) + "...";
}

function runCmdQuiet(cmd: string, args: string[], cwd: string, timeoutMs = 1500): string | null {
  try {
    const out = execFileSync(cmd, args, {
      cwd,
      timeout: timeoutMs,
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out;
  } catch {
    return null;
  }
}

function isGitRepo(cwd: string): boolean {
  const out = runCmdQuiet("git", ["rev-parse", "--is-inside-work-tree"], cwd, 1000);
  return out?.trim() === "true";
}

function getGitHeadSha(cwd: string): string {
  return runCmdQuiet("git", ["rev-parse", "HEAD"], cwd, 1000)?.trim() || "";
}

function isReadableSourceFile(relPath: string, size: number): boolean {
  if (size <= 0 || size > 64_000) return false;
  const base = path.basename(relPath).toLowerCase();
  if (
    base === "package-lock.json" ||
    base === "bun.lock" ||
    base === "pnpm-lock.yaml" ||
    base === "yarn.lock" ||
    base === "go.sum" ||
    base === "schema.d.ts"
  ) {
    return false;
  }
  const ext = path.extname(relPath).toLowerCase();
  return TEXT_EXTENSIONS.has(ext) || base === "makefile" || base === "dockerfile";
}

function collectWorkspaceFiles(
  rootDir: string,
  maxFiles = 40,
  maxDepth = 4
): { relPath: string; absPath: string; mtimeMs: number; size: number }[] {
  const found: { relPath: string; absPath: string; mtimeMs: number; size: number }[] = [];

  function walk(dir: string, depth: number) {
    if (depth > maxDepth || found.length >= maxFiles * 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") && e.name !== ".env.example") continue;
      if (IGNORED_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (e.isFile()) {
        try {
          const st = fs.statSync(full);
          found.push({
            relPath: path.relative(rootDir, full),
            absPath: full,
            mtimeMs: st.mtimeMs,
            size: st.size,
          });
        } catch {
          // ignore
        }
      }
    }
  }

  walk(rootDir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, maxFiles);
}

function buildRepoSnapshot(cwd: string, maxTotalChars = 12_000): string {
  const files = collectWorkspaceFiles(cwd, 45);
  if (files.length === 0) {
    return "(Empty greenfield workspace — no starter files yet)";
  }

  const lines: string[] = ["Workspace files (newest first):"];
  for (const f of files.slice(0, 28)) {
    lines.push(`- ${f.relPath} (${f.size} B)`);
  }

  let used = lines.join("\n").length;
  for (const f of files) {
    if (used >= maxTotalChars) break;
    if (!isReadableSourceFile(f.relPath, f.size)) continue;
    try {
      const content = fs.readFileSync(f.absPath, "utf8");
      const budget = Math.min(2_800, maxTotalChars - used);
      if (budget < 200) break;
      const snippet =
        content.length > budget
          ? content.slice(0, budget) + "\n... [truncated]"
          : content;
      const block = `\n--- FILE: ${f.relPath} ---\n${snippet}\n`;
      lines.push(block);
      used += block.length;
    } catch {
      // skip
    }
  }
  return lines.join("\n");
}

function buildWorkspaceManifestSummary(cwd: string, maxChars = 2_400): string {
  const lines: string[] = [];

  // Top-level layout
  try {
    const top = fs
      .readdirSync(cwd, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && !IGNORED_DIRS.has(e.name))
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort();
    if (top.length > 0) {
      lines.push(`Top-level: ${top.slice(0, 30).join(", ")}`);
    }
  } catch {
    // ignore
  }

  // Scan manifests up to depth 3 so Neon knows exact module dirs and real scripts/targets
  const manifestPaths: string[] = [];
  function walkManifests(dir: string, depth: number) {
    if (depth > 3 || manifestPaths.length > 24) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") || IGNORED_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walkManifests(full, depth + 1);
      } else if (
        e.isFile() &&
        (e.name === "go.mod" ||
          e.name === "package.json" ||
          e.name === "Makefile" ||
          e.name === "pyproject.toml" ||
          e.name === "Cargo.toml" ||
          e.name === "compose.yml" ||
          e.name === "docker-compose.yml")
      ) {
        manifestPaths.push(path.relative(cwd, full));
      }
    }
  }
  walkManifests(cwd, 0);
  manifestPaths.sort();

  for (const rel of manifestPaths) {
    if (lines.join("\n").length >= maxChars) break;
    const abs = path.join(cwd, rel);
    const base = path.basename(rel);
    try {
      if (base === "go.mod") {
        const firstLine = fs.readFileSync(abs, "utf8").split("\n").find((l) => l.startsWith("module ")) || "";
        lines.push(`- ${rel}: ${firstLine.trim()}`);
      } else if (base === "package.json") {
        const pkg = JSON.parse(fs.readFileSync(abs, "utf8"));
        const scripts = pkg?.scripts && typeof pkg.scripts === "object"
          ? Object.entries(pkg.scripts)
              .slice(0, 8)
              .map(([k, v]) => `${k}="${String(v).slice(0, 48)}"`)
              .join(", ")
          : "";
        lines.push(`- ${rel} (${pkg?.name || "pkg"}): scripts: ${scripts || "(none)"}`);
      } else if (base === "Makefile") {
        const targets = fs
          .readFileSync(abs, "utf8")
          .split("\n")
          .map((l) => /^([a-zA-Z0-9_.-]+):/.exec(l)?.[1])
          .filter((t): t is string => Boolean(t && !t.startsWith(".")))
          .slice(0, 15);
        lines.push(`- ${rel}: targets: ${targets.join(", ")}`);
      } else {
        lines.push(`- ${rel}`);
      }
    } catch {
      lines.push(`- ${rel}`);
    }
  }

  return lines.join("\n").slice(0, maxChars);
}

function extractPromptKeywords(promptText: string): string[] {
  const words = promptText
    .replace(/[`'"()[\]{},!?;:]/g, " ")
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 4 && !STOP_WORDS.has(w.toLowerCase()));

  // Prioritize path-like tokens, hyphenated identifiers, and specific technical terms
  const seen = new Set<string>();
  const ranked: string[] = [];
  for (const w of words) {
    const key = w.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ranked.push(w);
  }
  ranked.sort((a, b) => {
    const score = (s: string) =>
      (/[./_-]/.test(s) ? 10 : 0) + (/[A-Z]/.test(s) ? 3 : 0) + Math.min(s.length, 12);
    return score(b) - score(a);
  });
  return ranked.slice(0, 4);
}

function findPromptRelevantFiles(cwd: string, promptText: string, maxFiles = 8): string[] {
  const keywords = extractPromptKeywords(promptText);
  if (keywords.length === 0) return [];

  const hitCounts = new Map<string, number>();
  for (const kw of keywords) {
    const out = runCmdQuiet(
      "rg",
      [
        "-l",
        "-i",
        "--fixed-strings",
        "--max-count",
        "1",
        "--max-filesize",
        "100K",
        "--glob",
        "!**/node_modules/**",
        "--glob",
        "!**/.git/**",
        "--glob",
        "!**/.next/**",
        "--glob",
        "!**/dist/**",
        "--glob",
        "!**/schema.d.ts",
        "--glob",
        "!*lock*",
        "--glob",
        "!go.sum",
        kw,
        ".",
      ],
      cwd,
      1200
    );
    if (!out) continue;
    for (const line of out.split("\n")) {
      const clean = line.trim().replace(/^\.\//, "");
      if (!clean) continue;
      hitCounts.set(clean, (hitCounts.get(clean) || 0) + 1);
    }
  }

  return [...hitCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)
    .map(([f]) => f)
    .slice(0, maxFiles);
}

function extractRecentConversation(ctx: any, maxChars = 1_800): string {
  try {
    const sm = ctx?.sessionManager;
    const entries =
      typeof sm?.getBranch === "function"
        ? sm.getBranch()
        : typeof sm?.getEntries === "function"
          ? sm.getEntries()
          : [];
    if (!Array.isArray(entries) || entries.length === 0) return "";

    const turns: string[] = [];
    for (let i = entries.length - 1; i >= 0 && turns.length < 4; i--) {
      const e = entries[i];
      if (!e || e.type !== "message" || !e.message) continue;
      const role = e.message.role;
      if (role !== "user" && role !== "assistant") continue;
      const txt = extractMessageText(e.message).trim();
      if (!txt) continue;
      const tag = role === "user" ? "USER" : "ASSISTANT";
      turns.unshift(`${tag}: ${truncateText(txt, 420)}`);
    }
    return turns.join("\n").slice(-maxChars);
  } catch {
    return "";
  }
}

function buildPlannerContext(cwd: string, promptText: string, ctx: any): string {
  const sections: string[] = [];

  const inGit = isGitRepo(cwd);
  if (inGit) {
    const branch = runCmdQuiet("git", ["rev-parse", "--abbrev-ref", "HEAD"], cwd, 1000)?.trim() || "?";
    const status = runCmdQuiet("git", ["status", "--short"], cwd, 1200)?.trim() || "(clean)";
    const log = runCmdQuiet("git", ["log", "-n", "6", "--oneline"], cwd, 1200)?.trim() || "";
    sections.push(
      [
        `GIT STATE (branch: ${branch}):`,
        `Status:\n${status.split("\n").slice(0, 25).join("\n")}`,
        log ? `Recent commits:\n${log}` : "",
      ]
        .filter(Boolean)
        .join("\n")
    );
  }

  const manifests = buildWorkspaceManifestSummary(cwd, 2_400);
  if (manifests) {
    sections.push(`WORKSPACE MANIFESTS & REAL SCRIPTS/MODULES:\n${manifests}`);
  }

  const recentChat = extractRecentConversation(ctx, 1_800);
  if (recentChat) {
    sections.push(`RECENT CONVERSATION CONTEXT:\n${recentChat}`);
  }

  if (inGit) {
    const matched = findPromptRelevantFiles(cwd, promptText, 8);
    if (matched.length > 0) {
      const fileLines: string[] = [`PROMPT-MATCHED FILES (${matched.length}):`, ...matched.map((f) => `- ${f}`)];
      let used = fileLines.join("\n").length;
      const budgetTotal = 9_500;
      for (const rel of matched) {
        if (used >= budgetTotal) break;
        const abs = path.join(cwd, rel);
        try {
          const st = fs.statSync(abs);
          if (!isReadableSourceFile(rel, st.size)) continue;
          const content = fs.readFileSync(abs, "utf8");
          const budget = Math.min(2_100, budgetTotal - used);
          if (budget < 250) break;
          const snippet = content.length > budget ? content.slice(0, budget) + "\n... [truncated]" : content;
          const block = `\n--- FILE: ${rel} ---\n${snippet}\n`;
          fileLines.push(block);
          used += block.length;
        } catch {
          // skip
        }
      }
      sections.push(fileLines.join("\n"));
    } else {
      sections.push(buildRepoSnapshot(cwd, 7_000));
    }
  } else {
    sections.push(buildRepoSnapshot(cwd, 9_000));
  }

  return sections.join("\n\n");
}

function buildReviewEvidence(cwd: string, startHeadSha: string, maxTotalChars = 13_500): string {
  if (!isGitRepo(cwd)) {
    return buildRepoSnapshot(cwd, maxTotalChars);
  }

  const sections: string[] = [];
  const branch = runCmdQuiet("git", ["rev-parse", "--abbrev-ref", "HEAD"], cwd, 1000)?.trim() || "?";
  const status = runCmdQuiet("git", ["status", "--short"], cwd, 1200)?.trim() || "(clean working tree)";
  const curHead = getGitHeadSha(cwd);

  sections.push(`GIT BRANCH: ${branch}\nGIT STATUS:\n${status.split("\n").slice(0, 40).join("\n")}`);

  const pathExcludes = [
    ":!**/package-lock.json",
    ":!**/bun.lock",
    ":!**/pnpm-lock.yaml",
    ":!**/yarn.lock",
    ":!**/go.sum",
    ":!**/schema.d.ts",
  ];

  let used = sections.join("\n\n").length;

  // 1. Committed changes since the turn started
  if (startHeadSha && curHead && startHeadSha !== curHead) {
    const commits = runCmdQuiet("git", ["log", "--oneline", `${startHeadSha}..HEAD`], cwd, 1200)?.trim();
    const stat = runCmdQuiet("git", ["diff", "--stat", `${startHeadSha}..HEAD`], cwd, 1200)?.trim();
    const diff = runCmdQuiet(
      "git",
      ["diff", "--no-color", "-U2", `${startHeadSha}..HEAD`, "--", ".", ...pathExcludes],
      cwd,
      2000
    )?.trim();
    const block = [
      commits ? `COMMITS MADE THIS TURN:\n${commits}` : "",
      stat ? `COMMITTED DIFF STAT:\n${stat}` : "",
      diff ? `COMMITTED DIFF:\n${diff.slice(0, Math.max(1500, maxTotalChars - used - 3500))}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    if (block) {
      sections.push(block);
      used += block.length;
    }
  }

  // 2. Uncommitted staged + unstaged diff
  if (used < maxTotalChars - 1000) {
    const wtDiff = runCmdQuiet(
      "git",
      ["diff", "--no-color", "-U2", "HEAD", "--", ".", ...pathExcludes],
      cwd,
      2000
    )?.trim();
    if (wtDiff) {
      const budget = Math.max(1200, maxTotalChars - used - 1800);
      const clipped = wtDiff.length > budget ? wtDiff.slice(0, budget) + "\n... [diff truncated]" : wtDiff;
      sections.push(`UNCOMMITTED GIT DIFF:\n${clipped}`);
      used += clipped.length + 30;
    }
  }

  // 3. Untracked new source files
  if (used < maxTotalChars - 600) {
    const untrackedRaw = runCmdQuiet("git", ["ls-files", "--others", "--exclude-standard"], cwd, 1200)?.trim();
    if (untrackedRaw) {
      const untracked = untrackedRaw.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 8);
      const newBlocks: string[] = [];
      for (const rel of untracked) {
        if (used >= maxTotalChars - 300) break;
        const abs = path.join(cwd, rel);
        try {
          const st = fs.statSync(abs);
          if (!isReadableSourceFile(rel, st.size)) continue;
          const content = fs.readFileSync(abs, "utf8");
          const budget = Math.min(2_000, maxTotalChars - used - 200);
          if (budget < 200) break;
          const snippet = content.length > budget ? content.slice(0, budget) + "\n... [truncated]" : content;
          const blk = `--- NEW FILE: ${rel} ---\n${snippet}`;
          newBlocks.push(blk);
          used += blk.length;
        } catch {
          // skip
        }
      }
      if (newBlocks.length > 0) {
        sections.push(newBlocks.join("\n\n"));
      }
    }
  }

  return sections.join("\n\n");
}

function extractMessageText(msg: any): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part: any) => {
        if (typeof part === "string") return part;
        if (part && part.type === "text" && typeof part.text === "string") return part.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function extractRecentToolEvidence(messages: any[], maxChars = 4_500): string {
  if (!Array.isArray(messages) || messages.length === 0) return "";
  const snippets: string[] = [];
  for (let i = messages.length - 1; i >= 0 && snippets.join("\n").length < maxChars; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === "toolResult" || m.role === "tool") {
      const toolName = m.toolName || m.name || "tool";
      const txt = extractMessageText(m).trim();
      if (!txt) continue;
      const head =
        txt.length > 900 ? txt.slice(0, 400) + "\n...\n" + txt.slice(-450) : txt;
      snippets.unshift(`[${toolName}${m.isError ? " ERROR" : ""}]: ${head}`);
    }
  }
  return snippets.join("\n\n").slice(-maxChars);
}

async function callNeon(
  systemPrompt: string,
  userPrompt: string,
  opts: {
    model: string;
    effort: string;
    maxTokens: number;
    timeoutMs: number;
    signal?: AbortSignal;
  }
): Promise<NeonCallResult> {
  const t0 = Date.now();
  const apiKey = loadCliproxyKey();
  if (!apiKey) return { text: null, error: "no_cliproxy_key", latencyMs: 0 };

  const baseURL = readEnv("CLIPROXY_BASE_URL", DEFAULT_BASE_URL).replace(/\/+$/, "");
  const model = opts.model.replace(/^cliproxy\//, "");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  const onParentAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) {
      clearTimeout(timer);
      return { text: null, error: "aborted", latencyMs: Date.now() - t0 };
    }
    opts.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  try {
    const resp = await fetch(`${baseURL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        reasoning_effort: opts.effort,
        max_tokens: opts.maxTokens,
        temperature: 0.1,
        // Send instructions in the user role so agent-harness bridges (like cliproxy agy)
        // never override or ignore the no-tools & JSON formatting rules.
        messages: [
          {
            role: "user",
            content: `${systemPrompt}\n\n${userPrompt}`,
          },
        ],
      }),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - t0;
    if (!resp.ok) {
      return { text: null, error: `http_${resp.status}`, latencyMs };
    }
    const data: any = await resp.json();
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === "string" && content.trim()) {
      return { text: content.trim(), latencyMs };
    }
    return { text: null, error: "empty_content", latencyMs };
  } catch (err: any) {
    const latencyMs = Date.now() - t0;
    const isAbort = err?.name === "AbortError";
    return {
      text: null,
      error: isAbort ? `timeout_${opts.timeoutMs}ms` : String(err?.message || "fetch_error").slice(0, 80),
      latencyMs,
    };
  } finally {
    clearTimeout(timer);
    if (opts.signal) {
      opts.signal.removeEventListener("abort", onParentAbort);
    }
  }
}

function parseNeonAuditJSON(raw: string): NeonAuditResult | null {
  let text = raw.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence && fence[1]) {
    text = fence[1].trim();
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    const verdictRaw = String(parsed.verdict || "").toUpperCase().trim();
    const verdict: "PASS" | "FAIL" = verdictRaw === "FAIL" ? "FAIL" : "PASS";
    const score = Number.isFinite(Number(parsed.score)) ? Number(parsed.score) : verdict === "PASS" ? 9 : 4;
    const toStrArr = (v: any): string[] =>
      Array.isArray(v) ? v.map((x) => String(x || "").trim()).filter(Boolean) : [];
    return {
      verdict,
      score,
      summary: String(parsed.summary || "").trim(),
      plan_deviations: toStrArr(parsed.plan_deviations),
      blockers: toStrArr(parsed.blockers),
      security_issues: toStrArr(parsed.security_issues),
      missing_requirements: toStrArr(parsed.missing_requirements),
      fix_instructions: String(parsed.fix_instructions || "").trim(),
    };
  } catch {
    return null;
  }
}

function notifyUI(ctx: any, message: string, type: "info" | "warning" | "error" = "info"): void {
  try {
    if (ctx?.hasUI && typeof ctx?.ui?.notify === "function") {
      ctx.ui.notify(message, type);
    }
  } catch {
    // ignore UI notification errors
  }
}

export default function neonVerifierLoopExtension(pi: ExtensionAPI) {
  const neonModel = readEnv("NEON_VERIFY_MODEL", DEFAULT_NEON_MODEL);
  let enabled = readEnv("NEON_VERIFY_ENABLED", "1") !== "0";
  let specEffort = readEnv("NEON_VERIFY_SPEC_EFFORT", DEFAULT_SPEC_EFFORT);
  let auditEffort = readEnv("NEON_VERIFY_AUDIT_EFFORT", DEFAULT_AUDIT_EFFORT);
  let maxLoops = readIntEnv("NEON_VERIFY_MAX_LOOPS", DEFAULT_MAX_LOOPS, 0, 4);
  const timeoutMs = readIntEnv("NEON_VERIFY_TIMEOUT_MS", DEFAULT_TIMEOUT_MS, 5000, 28000);

  let currentPrompt = "";
  let currentPlan = "";
  let startHeadSha = "";
  let planGeneratedForPrompt = false;
  let sawFileEditTool = false;
  let sawShellTool = false;
  let auditLoopsForCurrentPrompt = 0;
  let promptCounter = 0;
  let lastWarmCacheTokens = 0;

  function recordTrace(decision: RoutingDecision): void {
    const explicit = process.env.JEV_ROUTER_STATE_FILE?.trim();
    if (!explicit) return; // Only emit bench trace file when explicitly requested
    const trace = loadTraceFile(explicit);
    trace.active_model = "cliproxy/fireworks/deepseek-v4.1-flash-ultrafast";
    trace.active_thinking = "high";
    trace.cached_context_tokens = Math.max(trace.cached_context_tokens, lastWarmCacheTokens);
    trace.last_turn_ts = Date.now();
    trace.decisions.push(decision);
    saveTraceFile(explicit, trace);
  }

  // Interactive command to toggle or tune Neon Planner -> DeepSeek Loop on the fly.
  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("neon-verify", {
      description: "Toggle or configure Neon Planner -> DeepSeek Loop (on|off|status|loops N|effort low|medium|high)",
      handler: (args: string, ctx: any) => {
        const parts = String(args || "").trim().split(/\s+/).filter(Boolean);
        const sub = (parts[0] || "status").toLowerCase();
        if (sub === "on") {
          enabled = true;
          notifyUI(
            ctx,
            `Neon Planner -> DeepSeek Loop ON (${neonModel}, plan=${specEffort}, review=${auditEffort}, maxLoops=${maxLoops})`,
            "info"
          );
        } else if (sub === "off") {
          enabled = false;
          notifyUI(ctx, "Neon Planner -> DeepSeek Loop OFF for this session", "warning");
        } else if (sub === "loops" && parts[1]) {
          const n = Number.parseInt(parts[1], 10);
          if (Number.isFinite(n) && n >= 0 && n <= 4) {
            maxLoops = n;
            notifyUI(ctx, `Neon Reviewer max loops set to ${maxLoops}`, "info");
          } else {
            notifyUI(ctx, "Usage: /neon-verify loops <0-4>", "warning");
          }
        } else if (sub === "effort" && parts[1]) {
          const eff = parts[1].toLowerCase();
          if (eff === "low" || eff === "medium" || eff === "high") {
            specEffort = eff;
            auditEffort = eff;
            notifyUI(ctx, `Neon Planner & Reviewer effort set to ${eff}`, "info");
          } else {
            notifyUI(ctx, "Usage: /neon-verify effort <low|medium|high>", "warning");
          }
        } else {
          notifyUI(
            ctx,
            `Neon Planner Loop: ${enabled ? "ON" : "OFF"} · model=${neonModel} · plan=${specEffort} · review=${auditEffort} · maxLoops=${maxLoops}`,
            "info"
          );
        }
      },
    });
  }

  // Track file-edit and shell tool usage so pure read-only Q&A turns skip the stop review cleanly.
  pi.on("tool_execution_start", (ev: any, ctx: any) => {
    if (ctx?.agent && ctx.agent.kind !== "main") return;
    const toolName = String(ev?.toolName || "").toLowerCase();
    if (FILE_EDIT_TOOLS.has(toolName)) {
      sawFileEditTool = true;
    } else if (SHELL_OR_EXEC_TOOLS.has(toolName)) {
      sawShellTool = true;
    }
  });

  // Track real Fireworks DeepSeek KV cache warmup without ever switching models.
  pi.on("message_end", (ev: any, ctx: any) => {
    if (ctx?.agent && ctx.agent.kind !== "main") return;
    const usage = ev?.message?.usage;
    if (!usage) return;
    const cached = Number(usage.cacheRead || 0);
    const input = Number(usage.input || 0);
    const ctxEst = cached + input;
    if (ctxEst > lastWarmCacheTokens) {
      lastWarmCacheTokens = ctxEst;
    }
  });

  // Phase 1: Out-of-band Neon Principal Architect drafts a repo-grounded execution plan before Turn 0.
  pi.on("before_agent_start", async (ev: any, ctx: any) => {
    if (!enabled) return;
    if (ctx?.agent && ctx.agent.kind !== "main") return;
    // CRITICAL: Never wipe active plan/tool state when async background jobs wake OMP up!
    if (ev?.reason && ev.reason !== "prompt") return;

    const promptText = String(ev?.prompt || "").trim();
    if (!promptText) return;

    const cwd = String(ctx?.cwd || process.cwd());
    currentPrompt = promptText;
    currentPlan = "";
    startHeadSha = isGitRepo(cwd) ? getGitHeadSha(cwd) : "";
    planGeneratedForPrompt = false;
    sawFileEditTool = false;
    sawShellTool = false;
    auditLoopsForCurrentPrompt = 0;

    if (shouldSkipPlanning(promptText)) {
      return;
    }

    const pIdx = promptCounter++;
    const repoCtx = buildPlannerContext(cwd, promptText, ctx);

    const planSystem = [
      NO_TOOLS_DIRECTIVE,
      "You are the Principal Architect & Planner guiding a fast coding executor (DeepSeek, which has full local file/shell/edit tools).",
      "Your job is to make the key architectural decisions upfront and write a tight, concrete EXECUTION PLAN so DeepSeek obeys it swiftly without overthinking or scope-creeping.",
      "Keep output under 320 words, structured into exactly 4 crisp sections:",
      "1. SCOPE & DO-NOT BOUNDARIES: Exact goal and explicit DO NOT rules (e.g. do NOT upgrade dependencies, do NOT invent extra files/configs like go.work, do NOT open PRs/push unless the user asked).",
      "2. STEP-BY-STEP EXECUTION PLAN (<=6 STEPS): Concrete architectural choices already decided + exact real file paths to inspect/edit/create.",
      "3. EXACT VERIFICATION COMMANDS: Use ONLY real directories, Go modules, Makefile targets, or npm scripts visible in the manifests below (never guess nonexistent paths or rigid HTTP codes when redirects/auth apply).",
      "4. SECURITY & CORRECTNESS GUARDRAILS: The 2-4 highest-risk bugs, races, auth/validation checks, or edge cases to prevent.",
      "Be decisive, terse, and grounded strictly in the inline workspace context below. Do NOT write full implementation code.",
    ].join("\n");

    const planUser = `USER REQUEST:\n${promptText.slice(0, 4500)}\n\nINLINE REPOSITORY CONTEXT (already gathered for you — do not call tools):\n${repoCtx}`;
    const planRes = await callNeon(planSystem, planUser, {
      model: neonModel,
      effort: specEffort,
      maxTokens: 2048,
      timeoutMs,
    });
    const plan = planRes.text;

    if (!plan) {
      recordTrace({
        prompt_index: pIdx,
        prompt_preview: truncateText(promptText, 140),
        difficulty_score: 3.0,
        difficulty_tier: "T1",
        confidence: 0.5,
        cache_strategy: "sticky",
        decision: "initial_route",
        selected_model: "cliproxy/fireworks/deepseek-v4.1-flash-ultrafast",
        warm_cache_tokens: lastWarmCacheTokens,
        reason: `Neon planner skipped (${planRes.error || "unknown"} in ${(planRes.latencyMs / 1000).toFixed(1)}s) — running sticky DeepSeek :high`,
      });
      return;
    }

    currentPlan = plan;
    planGeneratedForPrompt = true;
    notifyUI(ctx, `Neon Planner drafted plan (${(planRes.latencyMs / 1000).toFixed(1)}s)`, "info");

    recordTrace({
      prompt_index: pIdx,
      prompt_preview: truncateText(promptText, 140),
      difficulty_score: 3.0,
      difficulty_tier: "T1",
      confidence: 0.95,
      cache_strategy: "sticky",
      decision: "initial_route",
      prev_model: `cliproxy/${neonModel}`,
      selected_model: "cliproxy/fireworks/deepseek-v4.1-flash-ultrafast",
      warm_cache_tokens: lastWarmCacheTokens,
      reason: `Neon (${neonModel}, effort=${specEffort}) drafted repo-grounded plan in ${(planRes.latencyMs / 1000).toFixed(1)}s -> sticky DeepSeek :high executes`,
    });

    return {
      message: {
        customType: "neon-verify-contract",
        display: false,
        content: [
          "[NEON ARCHITECT EXECUTION PLAN — OBEY STRICTLY]",
          "Execution Discipline (MANDATORY):",
          "- Follow Neon's plan step-by-step. Do NOT re-litigate architecture already decided below or add unrequested scope.",
          "- Keep internal reasoning short and action-oriented. Never spiral or second-guess completed steps.",
          "- Use `read`, `grep`, `glob`, and `edit` directly; reserve `bash` for builds, tests, git, and CLIs, and batch related checks into a single command.",
          "- When editing >3 independent files across separate packages, use `task` subagents in parallel instead of grinding serially.",
          "- If a plan detail conflicts with actual repo state, adapt cleanly once (or report the exact conflict) — then Neon's Review Gate will verify and guide any follow-up pass.",
          "- Run the exact verification commands and include concise passing output in your final reply.",
          "",
          plan,
        ].join("\n"),
      },
    };
  });

  // Phase 3: Out-of-band Neon Git-Diff & Plan-Compliance Reviewer before settling.
  pi.on("session_stop", async (ev: any, ctx: any) => {
    if (!enabled) return;
    if (ctx?.agent && ctx.agent.kind !== "main") return;
    if (maxLoops <= 0) return;
    if (auditLoopsForCurrentPrompt >= maxLoops) return;
    if (!currentPrompt) return;
    const cwd = String(ctx?.cwd || process.cwd());
    // Skip reviewing pure read-only Q&A turns: if no plan was drafted and no file-edit
    // tool ran, only review shell-only turns when git actually shows modified/new files or commits.
    if (!planGeneratedForPrompt && !sawFileEditTool) {
      if (!sawShellTool) return;
      if (isGitRepo(cwd)) {
        const curHead = getGitHeadSha(cwd);
        const dirty = runCmdQuiet("git", ["status", "--short"], cwd, 1000)?.trim() || "";
        if (!dirty && (!startHeadSha || curHead === startHeadSha)) {
          return;
        }
      }
    }

    const loopNum = auditLoopsForCurrentPrompt + 1;

    const diffEvidence = buildReviewEvidence(cwd, startHeadSha, 13_500);
    const lastAssistant = extractMessageText(ev?.last_assistant_message).slice(0, 2_200);
    const toolEvidence = extractRecentToolEvidence(ev?.messages || [], 4_500);

    const auditSystem = [
      NO_TOOLS_DIRECTIVE,
      "You are the Principal Architect & Reviewer who authored the execution plan. DeepSeek just finished an implementation pass.",
      "Review the ACTUAL git diff, new files, and real tool/test outputs below — NEVER trust claims without evidence.",
      "Evaluate strictly on:",
      "1. PLAN OBEDIENCE & COMPLETENESS: Did DeepSeek satisfy the user request and obey the plan's scope & steps without skipping requirements?",
      "2. REAL BUGS & SECURITY: Check the actual diff for broken logic, auth/security flaws, races, or unhandled edge cases.",
      "3. VERIFICATION EVIDENCE: Were the required tests/builds actually run and green after the final edit?",
      "Only return FAIL for REAL functional bugs, missing requirements, unverified/failing tests, security flaws, or major plan violations. Do NOT fail for style nitpicks or harmless extra cleanup.",
      "Return ONLY valid JSON matching this schema (no markdown prose outside JSON):",
      '{"verdict":"PASS"|"FAIL","score":1-10,"summary":"1 concise sentence","plan_deviations":["..."],"blockers":["..."],"security_issues":["..."],"missing_requirements":["..."],"fix_instructions":"exact numbered fixes + exact verification command to re-run"}',
    ].join("\n");

    const auditUser = [
      `ORIGINAL USER REQUEST:\n${currentPrompt.slice(0, 3500)}`,
      currentPlan ? `\nNEON EXECUTION PLAN:\n${currentPlan.slice(0, 2400)}` : "",
      `\nACTUAL WORKSPACE DIFF / FILES (already gathered for you — do not call tools):\n${diffEvidence}`,
      toolEvidence ? `\nRECENT TOOL & TEST OUTPUTS:\n${toolEvidence}` : "",
      lastAssistant ? `\nEXECUTOR FINAL REPORT:\n${lastAssistant}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const auditRes = await callNeon(auditSystem, auditUser, {
      model: neonModel,
      effort: auditEffort,
      maxTokens: 2048,
      timeoutMs,
      signal: ev?.signal,
    });

    const pIdx = Math.max(0, promptCounter - 1);
    if (!auditRes.text) {
      notifyUI(
        ctx,
        `Neon Review #${loopNum} skipped (${auditRes.error || "unknown"} · ${(auditRes.latencyMs / 1000).toFixed(1)}s)`,
        "warning"
      );
      recordTrace({
        prompt_index: pIdx,
        prompt_preview: `Neon Review #${loopNum} skipped (${auditRes.error || "unknown"})`,
        difficulty_score: 3.0,
        difficulty_tier: "T1",
        confidence: 0.5,
        cache_strategy: "sticky",
        decision: "kept_warm_cache",
        selected_model: "cliproxy/fireworks/deepseek-v4.1-flash-ultrafast",
        warm_cache_tokens: lastWarmCacheTokens,
        reason: `Neon Review #${loopNum} skipped (${auditRes.error || "unknown"} in ${(auditRes.latencyMs / 1000).toFixed(1)}s) — allowing session to settle`,
      });
      return;
    }

    const audit = parseNeonAuditJSON(auditRes.text);
    if (!audit) {
      notifyUI(ctx, `Neon Review #${loopNum} non-JSON response — settling`, "warning");
      recordTrace({
        prompt_index: pIdx,
        prompt_preview: `Neon Review #${loopNum} non-JSON response`,
        difficulty_score: 3.0,
        difficulty_tier: "T1",
        confidence: 0.5,
        cache_strategy: "sticky",
        decision: "kept_warm_cache",
        selected_model: "cliproxy/fireworks/deepseek-v4.1-flash-ultrafast",
        warm_cache_tokens: lastWarmCacheTokens,
        reason: `Neon Review #${loopNum} returned non-JSON in ${(auditRes.latencyMs / 1000).toFixed(1)}s: ${truncateText(auditRes.text, 140)}`,
      });
      return;
    }

    auditLoopsForCurrentPrompt = loopNum;

    if (audit.verdict === "PASS") {
      notifyUI(
        ctx,
        `Neon Review #${loopNum} PASS (${audit.score}/10 · ${(auditRes.latencyMs / 1000).toFixed(1)}s)${audit.summary ? ": " + truncateText(audit.summary, 90) : ""}`,
        "info"
      );
      recordTrace({
        prompt_index: pIdx,
        prompt_preview: `Neon Review #${loopNum} -> PASS (${audit.score}/10)`,
        difficulty_score: Math.max(1, Math.min(5, Number((audit.score / 2).toFixed(2)))),
        difficulty_tier: planGeneratedForPrompt ? "T1" : "T0",
        confidence: 0.95,
        cache_strategy: "sticky",
        decision: "kept_warm_cache",
        prev_model: `cliproxy/${neonModel}`,
        selected_model: "cliproxy/fireworks/deepseek-v4.1-flash-ultrafast",
        warm_cache_tokens: lastWarmCacheTokens,
        reason: `Neon Review #${loopNum} PASSED (${audit.score}/10 in ${(auditRes.latencyMs / 1000).toFixed(1)}s): ${audit.summary || "plan & diff verified"}`,
      });
      return;
    }

    // FAIL -> block session exit and loop DeepSeek on its STILL-WARM Fireworks KV cache!
    const allIssues = [
      ...audit.plan_deviations.map((s) => `[Plan Deviation] ${s}`),
      ...audit.missing_requirements.map((s) => `[Missing] ${s}`),
      ...audit.security_issues.map((s) => `[Security/Bug] ${s}`),
      ...audit.blockers.map((s) => `[Blocker] ${s}`),
    ];
    const issueSummary =
      allIssues.length > 0 ? allIssues.join("; ") : audit.summary || "verification blockers found";

    notifyUI(
      ctx,
      `Neon Review #${loopNum} FAIL (${audit.score}/10 · ${Math.max(1, allIssues.length)} issue(s)) — looping DeepSeek`,
      "warning"
    );

    recordTrace({
      prompt_index: pIdx,
      prompt_preview: `Neon Review #${loopNum} -> FAIL (${audit.score}/10), looping DeepSeek`,
      difficulty_score: 4.0,
      difficulty_tier: "T2",
      confidence: 0.92,
      cache_strategy: "sticky",
      decision: "ratchet_up",
      prev_model: `cliproxy/${neonModel}`,
      selected_model: "cliproxy/fireworks/deepseek-v4.1-flash-ultrafast",
      warm_cache_tokens: lastWarmCacheTokens,
      reason: `Neon Review #${loopNum} BLOCKED (${audit.score}/10, keeping DeepSeek warm cache): ${truncateText(issueSummary, 240)}`,
    });

    const feedbackLines = [
      `[NEON ARCHITECT REVIEW — REVISION REQUIRED (LOOP ${loopNum}/${maxLoops}, Score ${audit.score}/10)]`,
      audit.summary ? `Summary: ${audit.summary}` : "",
      allIssues.length > 0 ? "\nIssues found in your diff/output:\n" + allIssues.map((x, i) => `${i + 1}. ${x}`).join("\n") : "",
      audit.fix_instructions ? `\nExact corrective plan (OBEY STRICTLY):\n${audit.fix_instructions}` : "",
      "\nFix ONLY the items above cleanly without extra scope creep, re-run the exact verification command(s), and report the passing output.",
    ]
      .filter(Boolean)
      .join("\n");

    // CRITICAL: OMP's `#_r()` selects `reason` over `additionalContext` when `decision === "block"`.
    // Pass `feedbackLines` in BOTH fields so DeepSeek ALWAYS receives Neon's full corrective plan!
    return {
      continue: true,
      decision: "block",
      reason: feedbackLines,
      additionalContext: feedbackLines,
    };
  });
}
