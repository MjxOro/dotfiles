/**
 * Neon TLA+/Oracle Architect + DeepSeek Fast Executor + Deterministic Gate (OMP Extension v3)
 *
 * Side-by-side Frontier + Ultrafast architecture with ZERO blind 30s hooks and ZERO LLM diff-reviewer:
 *
 *   1. Instant `before_agent_start` (0ms, no blind HTTP stall):
 *      - Skips trivial chat, async revives (`reason !== "prompt"`), and read-only questions.
 *      - Instructs DeepSeek (sticky main thread, full native OMP tools, 95%+ KV cache) to invoke
 *        the `neon_architect` tool FIRST on non-trivial coding/stateful tasks.
 *
 *   2. `neon_architect` Tool (runs Gemini 4 Neon at xhigh through the OMP harness via the hub
 *      by default, falling back to `cliproxy/agy/gemini-helium`; both with FULL repo tools + TLC):
 *      - `mode="plan_and_oracle"`: Neon inspects the real repo, authors + model-checks a TLA+ spec
 *        (`*.tla` + `*.cfg` via `tlc`) for stateful/concurrent/payment/auth flows, writes failing
 *        executable tests (`*_test.go`, `*.test.mjs`, etc.) translating the invariants into code,
 *        and outputs a crisp <=6-step Execution Plan + locked `oracle_files` & `verify_commands`.
 *      - `mode="revise_oracle"` / `"unblock"` / `"visual_qa"`: Resumes Neon's EXACT persistent
 *        OMP `--resume <session-id>` session (warm prompt cache!) side-by-side whenever DeepSeek
 *        hits a spec conflict, stalls on a hard failure, or needs visual screenshot QA.
 *
 *   3. Anti-Reward-Hacking Guard (`tool_call`):
 *      - SHA-256 locks all Neon-authored oracle files (`*.tla`, `*.cfg`, oracle tests).
 *      - Blocks DeepSeek from editing/weakening locked oracle files directly; requires fixing the
 *        implementation or calling `neon_architect(mode="revise_oracle")`.
 *
 *   4. Deterministic Oracle Gate (`session_stop`, zero LLM reviewer):
 *      - Re-verifies SHA-256 integrity of every locked oracle file (catches bash/sed tampering too).
 *      - Executes the exact locked `verify_commands` (`tlc`, `go test -race`, `npm test`, etc.).
 *      - All exit 0 -> settles cleanly. Any failure -> blocks exit and loops DeepSeek on its
 *        still-warm KV cache (after 3 failed loops, directs DeepSeek to call `neon_architect(mode="unblock")`).
 *
 * Interactive slash command:
 *   /neon-verify [on|off|status|unlock|effort low|medium|high|xhigh|tla auto|always|never]
 */

import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

interface ExtensionAPI {
  zod?: any;
  on(event: string, handler: (event: any, ctx: any) => any): void;
  registerTool?: (tool: any) => void;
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

interface OracleManifest {
  oracle_files: string[];
  verify_commands: string[];
  tla_used: boolean;
  summary: string;
}

interface AgyRunResult {
  ok: boolean;
  conversationId?: string;
  response: string;
  durationSec: number;
  error?: string;
  modelUsed?: string;
  usedFallback?: boolean;
}

const DEFAULT_NEON_MODEL = "cliproxy/agy/gemini-4-neon";
const DEFAULT_FALLBACK_NEON_MODEL = "cliproxy/agy/gemini-helium";
const DEFAULT_ARCHITECT_EFFORT = "xhigh";
const DEFAULT_EXECUTOR_MODEL = "cliproxy/deepseek/deepseek-v4.1-flash-ultrafast";
const DEFAULT_EXECUTOR_THINKING = "low";
const DEFAULT_TLA_POLICY: "auto" | "always" | "never" = "auto";
const MAX_GATE_LOOPS = 4;
const AGY_TIMEOUT_MS = 300_000; // 5 minutes — real tool-using Neon planning + TLC + test authoring
// Leave headroom under OMP's 30s EXTENSION_HANDLER_TIMEOUT_MS for the hash check and
// for slow commands (a warm `go build` takes ~11s; classify misses can push it further).
const GATE_CMD_BUDGET_MS = 27_000;
const GATE_MIN_CMD_MS = 10_000;

const STRONG_ACTION_RE =
  /\b(fix|implement|build|create|add|refactor|update|change|write|edit|debug|migrate|setup|set up|configure|install|deploy|redesign|convert|optimize|remove|delete|rename|patch|wire|enable|disable|make sure|switch|upgrade|downgrade|scaffold|generate|rewrite|integrate|verify|prove|model)\b/i;

const BUG_REPORT_RE =
  /\b(still says|doesn'?t work|does not work|not working|not letting|not getting|no codes?|can'?t|cannot|won'?t|isn'?t working|aren'?t working|unable to|failing to|stopped working|broken|fails|failing|crashes|crash|never loads|race|deadlock|double[- ]charge|corrupt|leak|panic|bug)\b/i;

const QUESTION_START_RE =
  /^\s*(what|who|where|when|why|how|which|does|do|did|is|are|was|were|can|could|should|would|will|explain|tell me|show me|list|summarize|analyze|compare|check if)\b/i;

const STATEFUL_HINT_RE =
  /\b(concurren|race|mutex|lock|deadlock|state machine|idempoten|payment|ledger|transfer|split|settlement|balance|rsvp|waitlist|capacity|quota|rate[- ]?limit|nonce|handshake|handoff|passkey|oauth|auth|token|retry|queue|worker|distributed|transaction|atomic|tla\+?|invariant|protocol)\b/i;

const EDIT_TOOL_NAMES = new Set(["edit", "write", "ast_edit", "apply_patch", "delete"]);
const PRE_ARCHITECT_BLOCKED_TOOLS: Record<string, true> = {
  edit: true,
  write: true,
  ast_edit: true,
  apply_patch: true,
  delete: true,
  bash: true,
  eval: true,
  task: true,
  shell: true,
  python: true,
  notebook_edit: true,
};

function shouldPromptUseArchitect(promptText: string): boolean {
  const clean = promptText.trim();
  if (!clean || clean.startsWith("/")) return false;
  const hasStrongAction = STRONG_ACTION_RE.test(clean);
  const hasBugReport = BUG_REPORT_RE.test(clean);
  const looksLikeQuestion = QUESTION_START_RE.test(clean) || clean.endsWith("?");
  if (looksLikeQuestion && !hasStrongAction && !hasBugReport) return false;
  if (clean.length < 24 && !hasStrongAction && !hasBugReport && !/[./\\`]/.test(clean)) {
    return false;
  }
  return true;
}

function readEnv(name: string, fallback: string): string {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : fallback;
}

function buildRichPath(): string {
  const home = os.homedir();
  const realHome = fs.existsSync("/home/mjxoro/.local/bin") ? "/home/mjxoro" : home;
  const parts = [
    path.join(home, ".local/bin"),
    path.join(realHome, ".local/bin"),
    "/usr/local/go/bin",
    path.join(home, ".bun/bin"),
    path.join(realHome, ".bun/bin"),
    path.join(realHome, ".nvm/versions/node/v24.24.0/bin"),
    process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
  ];
  return [...new Set(parts.filter(Boolean))].join(":");
}

function resolveOmpBinary(): string {
  const candidates = [
    process.env.OMP_BIN?.trim() || "",
    path.join(os.homedir(), ".bun/bin/omp"),
    "/home/mjxoro/.bun/bin/omp",
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "omp";
}

function resolveTlcBinary(): string {
  const candidates = [
    path.join(os.homedir(), ".local/bin/tlc"),
    "/home/mjxoro/.local/bin/tlc",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "";
}

function truncateText(s: string, maxChars: number): string {
  const clean = s.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, maxChars - 3) + "...";
}

function sha256File(absPath: string): string | null {
  try {
    const buf = fs.readFileSync(absPath);
    return createHash("sha256").update(buf).digest("hex");
  } catch {
    return null;
  }
}

function normalizeRelPath(cwd: string, targetPath: string): string {
  const abs = path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(cwd, targetPath);
  const rel = path.relative(path.resolve(cwd), abs);
  return rel.split(path.sep).join("/");
}

function snapshotWorkspaceHashes(cwd: string): Map<string, string> {
  const out = new Map<string, string>();
  const ignored = new Set([".git", "node_modules", ".next", "dist", "build", "vendor", ".omp", "states"]);

  function walk(dir: string, depth: number) {
    if (depth > 5 || out.size > 1200) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (ignored.has(e.name) || (e.name.startsWith(".") && e.name !== ".env.example")) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (e.isFile()) {
        try {
          const st = fs.statSync(full);
          if (st.size > 512_000) continue;
          const rel = normalizeRelPath(cwd, full);
          const h = sha256File(full);
          if (h) out.set(rel, h);
        } catch {
          // skip
        }
      }
    }
  }

  // Prefer fast git status in large repos; fall back to bounded walk in non-git fixtures.
  try {
    const inGit = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd,
      encoding: "utf8",
      timeout: 1200,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (inGit === "true") {
      const status = execFileSync("git", ["status", "--porcelain", "-uall"], {
        cwd,
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const line of status.split("\n")) {
        if (!line.trim()) continue;
        const rawPath = line.slice(3).trim().replace(/^"(.*)"$/, "$1");
        const rel = rawPath.includes(" -> ") ? rawPath.split(" -> ").pop()!.trim() : rawPath;
        const abs = path.resolve(cwd, rel);
        const h = sha256File(abs);
        if (h) out.set(normalizeRelPath(cwd, abs), h);
      }
      return out;
    }
  } catch {
    // non-git fallback
  }

  walk(cwd, 0);
  return out;
}

function isOracleCandidatePath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".tla") || lower.endsWith(".cfg")) return true;
  if (/_test\.go$/.test(lower)) return true;
  if (/\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs|py)$/.test(lower)) return true;
  if (/(^|\/)(tests?|__tests__|specs?)\//.test(lower)) return true;
  if (/verify.*\.sh$/.test(lower)) return true;
  return false;
}

function parseOracleManifest(rawText: string): OracleManifest | null {
  const re = /```neon-oracle\s*([\s\S]*?)```/i;
  const match = re.exec(rawText);
  const candidate = match?.[1]?.trim() || "";
  if (!candidate) return null;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    const toArr = (v: unknown): string[] =>
      Array.isArray(v) ? v.map((x) => String(x || "").trim()).filter(Boolean) : [];
    return {
      oracle_files: toArr(parsed.oracle_files),
      verify_commands: toArr(parsed.verify_commands),
      tla_used: Boolean(parsed.tla_used),
      summary: String(parsed.summary || "").trim(),
    };
  } catch {
    return null;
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
    // fresh
  }
  return {
    active_tier: "T1",
    active_model: DEFAULT_EXECUTOR_MODEL,
    active_thinking: DEFAULT_EXECUTOR_THINKING,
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
    // non-fatal
  }
}

export interface RLEventRecord {
  type: string;
  session_id?: string;
  cwd?: string;
  model?: string;
  fallback_model?: string;
  used_fallback?: boolean;
  mode?: string;
  effort?: string;
  tla_used?: boolean;
  loop?: number;
  max_loops?: number;
  passed_checks?: number;
  failed_checks?: number;
  tampered_files?: number;
  locked_files_count?: number;
  verify_commands_count?: number;
  duration_ms?: number;
  ok?: boolean;
  error?: string;
  summary?: string;
}

export function resolveRlEventsPath(env: Record<string, string | undefined> = process.env): string {
  const explicit = env.OMP_RL_EVENTS_PATH?.trim();
  if (explicit) return explicit;
  return path.join(os.homedir(), ".omp", "rl", "events.jsonl");
}

export function appendRlEvent(
  event: RLEventRecord,
  opts?: { eventsPath?: string; env?: Record<string, string | undefined> }
): void {
  try {
    const target = opts?.eventsPath?.trim() || resolveRlEventsPath(opts?.env || process.env);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const record = { ts: Date.now(), ...event };
    fs.appendFileSync(target, JSON.stringify(record) + "\n", "utf8");
  } catch {
    // Fail-safe: RL telemetry must never break a session.
  }
}

function resolveSessionId(ctx: any): string {
  try {
    if (typeof ctx?.sessionManager?.getSessionId === "function") {
      const id = ctx.sessionManager.getSessionId();
      if (id) return String(id);
    }
  } catch {
    // ignore
  }
  return String(ctx?.sessionId || ctx?.session?.id || "");
}

function notifyUI(ctx: any, message: string, type: "info" | "warning" | "error" = "info"): void {
  try {
    if (ctx?.hasUI && typeof ctx?.ui?.notify === "function") {
      ctx.ui.notify(message, type);
    }
  } catch {
    // ignore
  }
}

interface OmpMessage {
  role?: unknown;
  content?: unknown;
  stopReason?: unknown;
  errorMessage?: unknown;
}

function assistantText(message: OmpMessage | undefined): string {
  if (!message || !Array.isArray(message.content)) return "";
  const parts: string[] = [];
  for (const part of message.content) {
    if (typeof part === "object" && part !== null && "type" in part && part.type === "text" && "text" in part && typeof part.text === "string") {
      parts.push(part.text);
    }
  }
  return parts.join("\n").trim();
}

function parseOmpJsonResult(stdout: string, sessionId: string): { response: string; conversationId: string; aborted: boolean; error?: string } {
  let conversationId = sessionId;
  let response = "";
  let aborted = false;
  let lastError = "";
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    const ev = (() => {
      try {
        return JSON.parse(trimmed) as unknown;
      } catch {
        return undefined;
      }
    })();
    if (typeof ev !== "object" || ev === null || !("type" in ev)) continue;
    if (ev.type === "session" && "id" in ev && typeof ev.id === "string") {
      conversationId = ev.id;
      continue;
    }
    if (ev.type === "message_end" && "message" in ev) {
      const message = ev.message as OmpMessage | undefined;
      if (message?.role !== "assistant") continue;
      const text = assistantText(message);
      if (message.stopReason === "aborted" || message.errorMessage) {
        aborted = message.stopReason === "aborted";
        lastError = String(message.errorMessage || lastError || "aborted");
      } else if (text) {
        response = text;
      }
      continue;
    }
    if (ev.type === "agent_end" && "messages" in ev && Array.isArray(ev.messages)) {
      const messages = ev.messages as OmpMessage[];
      const last = [...messages].reverse().find((m) => m?.role === "assistant");
      const text = assistantText(last);
      if (text && !response) response = text;
      if (last && (last.stopReason === "aborted" || last.errorMessage)) {
        aborted = last.stopReason === "aborted";
        lastError = String(last.errorMessage || lastError || "aborted");
      }
    }
  }
  return { response, conversationId, aborted, error: lastError || undefined };
}

function runAgyArchitect(
  cwd: string,
  prompt: string,
  opts: {
    model: string;
    effort: string;
    conversationId?: string;
    signal?: AbortSignal;
    onProgress?: (msg: string) => void;
  }
): Promise<AgyRunResult> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const bin = resolveOmpBinary();
    const sessionId = (opts.conversationId || randomUUID()).toLowerCase();
    const model = opts.model.startsWith("cliproxy/") ? opts.model : `cliproxy/${opts.model}`;
    const effort = opts.effort?.trim() || DEFAULT_ARCHITECT_EFFORT;
    const args = [
      "--mode",
      "json",
      "--model",
      model,
      "--thinking",
      effort,
      "--print",
      opts.conversationId ? "--resume" : "--session-id",
      sessionId,
      "--allow-home",
      "--auto-approve",
      prompt,
    ];

    // Always use real user HOME for credentials even inside omp-bench temp sandboxes.
    const realHome = fs.existsSync("/home/mjxoro/.gemini") ? "/home/mjxoro" : os.homedir();
    const env: Record<string, string> = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([, v]) => typeof v === "string") as [string, string][]
      ),
      HOME: realHome,
      PATH: buildRichPath(),
      NEON_VERIFY_ENABLED: "0", // prevent recursive architect invocation in child OMP runs
    };

    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (res: AgyRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      resolve(res);
    };

    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      finish({
        ok: false,
        response: "",
        durationSec: (Date.now() - t0) / 1000,
        error: "aborted",
      });
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      finish({
        ok: false,
        response: stdout.slice(-2000),
        durationSec: (Date.now() - t0) / 1000,
        error: `timeout_${Math.round(AGY_TIMEOUT_MS / 1000)}s`,
      });
    }, AGY_TIMEOUT_MS);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      finish({
        ok: false,
        response: "",
        durationSec: (Date.now() - t0) / 1000,
        error: `spawn_error: ${err.message}`,
      });
    });

    child.on("close", (code) => {
      const durationSec = (Date.now() - t0) / 1000;
      const parsed = parseOmpJsonResult(stdout, sessionId);
      const ok = code === 0 && !parsed.aborted && parsed.response.length > 0;
      finish({
        ok,
        conversationId: parsed.conversationId,
        response: parsed.response || stdout.trim(),
        durationSec,
        error: ok
          ? undefined
          : parsed.error || `exit_${code}: ${truncateText(stderr || stdout || "no output", 240)}`,
        modelUsed: model,
      });
    });
  });
}

function runShellVerification(
  cmd: string,
  cwd: string,
  timeoutMs: number
): { ok: boolean; exitCode: number; output: string; durationMs: number } {
  const t0 = Date.now();
  try {
    const stdout = execFileSync("bash", ["-lc", cmd], {
      cwd,
      timeout: timeoutMs,
      encoding: "utf8",
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, PATH: buildRichPath() },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return {
      ok: true,
      exitCode: 0,
      output: stdout.trim(),
      durationMs: Date.now() - t0,
    };
  } catch (err: any) {
    const out = [err?.stdout, err?.stderr]
      .map((x) => (typeof x === "string" ? x : Buffer.isBuffer(x) ? x.toString("utf8") : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
    return {
      ok: false,
      exitCode: typeof err?.status === "number" ? err.status : 1,
      output: out || String(err?.message || "command failed"),
      durationMs: Date.now() - t0,
    };
  }
}

function extractEditedPathsFromToolInput(toolName: string, input: any): string[] {
  if (!input || typeof input !== "object") return [];
  const paths: string[] = [];
  if (typeof input.path === "string") paths.push(input.path);
  if (typeof input.file_path === "string") paths.push(input.file_path);
  if (Array.isArray(input.paths)) {
    for (const p of input.paths) {
      if (typeof p === "string") paths.push(p);
    }
  }
  if (toolName === "apply_patch" && typeof input.patch === "string") {
    const re = /^\*\*\* (?:Update|Delete|Add) File:\s*(.+)$/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(input.patch)) !== null) {
      if (m[1]) paths.push(m[1].trim());
    }
  }
  return paths;
}

export default function neonArchitectOracleExtension(pi: ExtensionAPI) {
  const neonModel = readEnv("NEON_ARCHITECT_MODEL", readEnv("NEON_VERIFY_MODEL", DEFAULT_NEON_MODEL));
  const fallbackModel = readEnv("NEON_ARCHITECT_FALLBACK_MODEL", DEFAULT_FALLBACK_NEON_MODEL);
  let enabled = readEnv("NEON_VERIFY_ENABLED", "1") !== "0";
  let architectEffort = readEnv("NEON_ARCHITECT_EFFORT", DEFAULT_ARCHITECT_EFFORT);
  let tlaPolicy: "auto" | "always" | "never" = ((): "auto" | "always" | "never" => {
    const raw = readEnv("NEON_TLA_POLICY", DEFAULT_TLA_POLICY).toLowerCase();
    return raw === "always" || raw === "never" ? raw : "auto";
  })();

  let currentPrompt = "";
  let architectRequiredThisPrompt = false;
  let architectCalledThisPrompt = false;
  let neonConversationId: string | undefined;
  let lockedOracleFiles = new Map<string, string>(); // normalized relPath -> sha256
  let verifyCommands: string[] = [];
  let tlaUsedThisTask = false;
  let oracleSummary = "";
  let failedGateLoops = 0;
  let promptCounter = 0;
  let lastWarmCacheTokens = 0;

  function recordTrace(decision: RoutingDecision): void {
    const explicit = process.env.JEV_ROUTER_STATE_FILE?.trim();
    if (!explicit) return;
    const trace = loadTraceFile(explicit);
    trace.active_model = DEFAULT_EXECUTOR_MODEL;
    trace.active_thinking = readEnv("DEEPSEEK_THINKING_LABEL", DEFAULT_EXECUTOR_THINKING);
    trace.cached_context_tokens = Math.max(trace.cached_context_tokens, lastWarmCacheTokens);
    trace.last_turn_ts = Date.now();
    trace.decisions.push(decision);
    saveTraceFile(explicit, trace);
  }

  function clearOracleLock(): void {
    lockedOracleFiles = new Map();
    verifyCommands = [];
    tlaUsedThisTask = false;
    oracleSummary = "";
    failedGateLoops = 0;
    neonConversationId = undefined;
    architectRequiredThisPrompt = false;
    architectCalledThisPrompt = false;
  }

  // Interactive slash command
  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("neon-verify", {
      description:
        "Manage Neon TLA+/Oracle Architect (on|off|status|unlock|effort low|medium|high|xhigh|tla auto|always|never)",
      handler: (args: string, ctx: any) => {
        const parts = String(args || "").trim().split(/\s+/).filter(Boolean);
        const sub = (parts[0] || "status").toLowerCase();
        if (sub === "on") {
          enabled = true;
          notifyUI(
            ctx,
            `Neon TLA+/Oracle Architect ON (${neonModel}:${architectEffort}, fallback ${fallbackModel}, tla=${tlaPolicy})`,
            "info"
          );
        } else if (sub === "off") {
          enabled = false;
          clearOracleLock();
          notifyUI(ctx, "Neon TLA+/Oracle Architect OFF for this session", "warning");
        } else if (sub === "unlock") {
          const n = lockedOracleFiles.size;
          clearOracleLock();
          notifyUI(ctx, `Unlocked ${n} oracle file(s) and cleared deterministic gate`, "warning");
        } else if (sub === "effort" && parts[1]) {
          const eff = parts[1].toLowerCase();
          if (eff === "low" || eff === "medium" || eff === "high" || eff === "xhigh") {
            architectEffort = eff;
            notifyUI(ctx, `Neon Architect effort set to ${eff}`, "info");
          } else {
            notifyUI(ctx, "Usage: /neon-verify effort <low|medium|high|xhigh>", "warning");
          }
        } else if (sub === "tla" && parts[1]) {
          const pol = parts[1].toLowerCase();
          if (pol === "auto" || pol === "always" || pol === "never") {
            tlaPolicy = pol;
            notifyUI(ctx, `Neon TLA+ policy set to ${pol}`, "info");
          } else {
            notifyUI(ctx, "Usage: /neon-verify tla <auto|always|never>", "warning");
          }
        } else {
          const tlcAvail = resolveTlcBinary() ? "tlc=ready" : "tlc=missing";
          notifyUI(
            ctx,
            `Neon TLA+/Oracle: ${enabled ? "ON" : "OFF"} · model=${neonModel}:${architectEffort} (fallback ${fallbackModel}) · tla=${tlaPolicy} (${tlcAvail}) · locked=${lockedOracleFiles.size} files · checks=${verifyCommands.length}`,
            "info"
          );
        }
      },
    });
  }

  // Register the first-class `neon_architect` tool powered by real tool-using Gemini 4 Neon (OMP harness via the hub Ultra plan, agy fallback).
  if (typeof pi.registerTool === "function" && pi.zod) {
    const z = pi.zod;
    pi.registerTool({
      name: "neon_architect",
      label: "Neon Architect & TLA+ Oracle",
      description:
        "Invoke Gemini 4 Neon (frontier architect with full local repo tools and TLC TLA+ model checker) side-by-side. " +
        `Primary model: ${neonModel} at ${architectEffort} via the OMP harness; falls back to ${fallbackModel} at the same effort on failure. ` +
        "Use mode='plan_and_oracle' BEFORE implementing non-trivial features/bugfixes/stateful logic so Neon explores the repo, " +
        "writes & model-checks a TLA+ spec when stateful/concurrent/payment/auth invariants apply, writes failing executable tests, " +
        "and locks the verification oracle. Use mode='revise_oracle' if a locked oracle test/spec has a genuine bug, mode='unblock' " +
        "if stuck after failed test attempts, or mode='visual_qa' to inspect UI screenshots.",
      loadMode: "essential",
      approval: "exec",
      parameters: z.object({
        mode: z
          .enum(["plan_and_oracle", "revise_oracle", "unblock", "visual_qa"])
          .default("plan_and_oracle")
          .describe("Architect action: plan_and_oracle (before coding), revise_oracle (fix spec/test bug), unblock (diagnose deadlock/failure), visual_qa (UI review)"),
        task: z.string().describe("Concrete task description, failure trace, or revision reason for Gemini 4 Neon"),
        use_tla: z
          .enum(["auto", "always", "never"])
          .default("auto")
          .describe("Whether Neon should author and TLC-verify a TLA+ spec (auto = stateful/concurrent/payment/auth tasks)"),
        focus_files: z
          .array(z.string())
          .optional()
          .describe("Optional repo-relative paths Neon should inspect first"),
      }),

      async execute(
        _toolCallId: string,
        params: {
          mode?: "plan_and_oracle" | "revise_oracle" | "unblock" | "visual_qa";
          task: string;
          use_tla?: "auto" | "always" | "never";
          focus_files?: string[];
        },
        signal: AbortSignal | undefined,
        onUpdate: ((update: any) => void) | undefined,
        ctx: any
      ) {
        const cwd = String(ctx?.cwd || process.cwd());
        architectCalledThisPrompt = true;
        const mode = params.mode || "plan_and_oracle";
        const effectiveTla = tlaPolicy !== "auto" ? tlaPolicy : params.use_tla || "auto";
        const tlcBin = resolveTlcBinary();
        const focusNote =
          Array.isArray(params.focus_files) && params.focus_files.length > 0
            ? `\nFocus files requested by executor:\n${params.focus_files.map((f) => `- ${f}`).join("\n")}\n`
            : "";

        const shouldSuggestTla =
          Boolean(tlcBin) &&
          (effectiveTla === "always" ||
            (effectiveTla === "auto" && STATEFUL_HINT_RE.test(`${currentPrompt}\n${params.task}`)));

        const beforeHashes = snapshotWorkspaceHashes(cwd);
        const eff = architectEffort;

        notifyUI(
          ctx,
          `Neon Architect (${mode}${shouldSuggestTla ? " + TLA+" : ""}, ${eff}) working...`,
          "info"
        );
        if (typeof onUpdate === "function") {
          onUpdate({
            content: [
              {
                type: "text",
                text: `Running Gemini 4 Neon (${mode}, effort=${eff}${shouldSuggestTla ? ", TLA+ TLC enabled" : ""}) in ${cwd}...`,
              },
            ],
          });
        }

        let agyPrompt = "";
        if (mode === "plan_and_oracle") {
          const tlaInstructions = shouldSuggestTla
            ? [
                "TLA+ FORMAL VERIFICATION (REQUIRED FOR THIS STATEFUL/CONCURRENT TASK):",
                `- TLC model checker is installed at \`tlc\` (run: \`tlc -workers auto -cleanup -metadir /tmp/tlc-check -config <spec.cfg> <spec.tla>\`).`,
                "- Write a concise, bounded, finite-state TLA+ specification (`specs/<topic>.tla` + `specs/<topic>.cfg`, or `<pkg>/<topic>.tla` + `.cfg` if small single-pkg repo) capturing the key state transitions and safety invariants (e.g. no double-spend, no race/lost-update, bounded capacity, single-use nonces, no deadlock).",
                "- Run `tlc` on it and iterate until TLC reports `Model checking completed. No error has been found.` Keep constants tiny (e.g., 2-3 actors/items, <10,000 distinct states) so `tlc` always finishes in <3 seconds!",
                "- Then translate those EXACT proven invariants into concise, high-signal failing tests (~100-220 lines, e.g. Go `-race` concurrency/state-machine tests) so DeepSeek must implement code satisfying them.",
              ].join("\n")
            : effectiveTla === "never" || !tlcBin
              ? "TLA+ is skipped for this task — focus directly on crisp executable failing tests and architectural plan."
              : "TLA+ (`tlc`) is available if you discover non-trivial state-machine/concurrency/payment/auth invariants; otherwise skip TLA+ and write crisp executable failing tests directly.";

          agyPrompt = [
            "You are the Principal Architect & Verification Oracle Author working SIDE BY SIDE with DeepSeek Ultrafast (who will execute the implementation right after you).",
            "Do NOT write the production implementation yourself (except tiny compile stubs/exported error or interface declarations ONLY if needed so tests compile).",
            "",
            `TASK:\n${params.task}`,
            focusNote,
            "YOUR EXACT DELIVERABLES (use your real file/shell tools):",
            "1. INSPECT THE REAL REPO: Read relevant existing code, `go.mod`/`package.json`/`Makefile`, and git status so every path and command is 100% real.",
            `2. ${tlaInstructions}`,
            "3. WRITE THE EXECUTABLE ORACLE (FAILING TESTS FIRST): Author clean, deterministic automated test file(s) covering core behavior, edge cases, concurrency (`-race` for Go), and security invariants. Run your test command(s) once to verify syntax/compilation and observe the expected failure against the unimplemented/buggy code. Do NOT modify unrelated files or open PRs.",
            "4. WRITE A CRISP EXECUTION PLAN FOR DEEPSEEK (<=6 numbered steps): State exact architectural decisions already resolved, exact files DeepSeek should edit/create, and explicit DO-NOT scope boundaries so DeepSeek builds strictly and fast without spiraling.",
            "5. END YOUR RESPONSE WITH THIS EXACT FENCED JSON BLOCK (every path repo-relative, every verify_command fast enough to run in <=20s):",
            "```neon-oracle",
            "{",
            '  "oracle_files": ["relative/path/to/test_or_tla_file"],',
            '  "verify_commands": ["exact shell command(s) that must exit 0 when implementation is complete"],',
            '  "tla_used": true,',
            '  "summary": "1 concise sentence summarizing invariants & tests"',
            "}",
            "```",
          ].join("\n");
        } else if (mode === "revise_oracle") {
          agyPrompt = [
            "DeepSeek (the executor) reported a conflict or bug in a locked oracle file.",
            `REVISION REQUEST:\n${params.task}`,
            focusNote,
            "Inspect the actual files and test output. If the oracle test/spec genuinely has a bug or wrong assumption, update ONLY the oracle file(s), re-verify `tlc` if a `.tla` file changed, and output the updated ```neon-oracle JSON block with ALL currently active oracle_files and verify_commands.",
            "If the oracle is actually RIGHT and DeepSeek's implementation is wrong, leave the oracle unchanged, explain clearly why the invariant holds, and still emit the unchanged ```neon-oracle block.",
          ].join("\n");
        } else if (mode === "unblock") {
          agyPrompt = [
            "DeepSeek (the executor) is stuck on failing oracle checks and escalated to you side-by-side.",
            `FAILURE / DEADLOCK REPORT:\n${params.task}`,
            focusNote,
            "Inspect the current `git diff`, failing test/TLC output, and implementation files. Diagnose the exact root cause cleanly. Do NOT weaken the oracle invariants unless they are mathematically wrong; give DeepSeek a razor-sharp 1-3 step fix plan.",
            "If you did modify any oracle file, end with the updated ```neon-oracle JSON block; otherwise omit it.",
          ].join("\n");
        } else {
          agyPrompt = [
            "Visual / UX QA pass requested by the executor.",
            `DETAILS:\n${params.task}`,
            focusNote,
            "Inspect the referenced screenshot(s)/UI code and return a concise verdict (PASS or numbered visual fixes).",
          ].join("\n");
        }

        const runOpts = {
          effort: eff,
          conversationId: mode === "plan_and_oracle" ? undefined : neonConversationId,
          signal,
        };
        let res = await runAgyArchitect(cwd, agyPrompt, { model: neonModel, ...runOpts });
        if (!res.ok && fallbackModel && fallbackModel !== neonModel && !String(res.error || "").includes("aborted")) {
          notifyUI(
            ctx,
            `Neon Architect primary (${neonModel}:${eff}) failed (${res.error || "unknown"}) — falling back to ${fallbackModel}:${eff}`,
            "warning"
          );
          const fallbackRes = await runAgyArchitect(cwd, agyPrompt, {
            model: fallbackModel,
            ...runOpts,
          });
          if (fallbackRes.ok) {
            res = { ...fallbackRes, modelUsed: fallbackRes.modelUsed || fallbackModel, usedFallback: true };
          } else {
            res = fallbackRes;
          }
        }

        appendRlEvent({
          type: "architect_run",
          session_id: resolveSessionId(ctx),
          cwd,
          model: res.modelUsed || neonModel,
          fallback_model: res.usedFallback ? fallbackModel : undefined,
          used_fallback: Boolean(res.usedFallback),
          mode,
          effort: eff,
          tla_used: Boolean(shouldSuggestTla),
          ok: Boolean(res.ok),
          duration_ms: Math.round(res.durationSec * 1000),
          error: res.ok ? undefined : res.error,
          locked_files_count: lockedOracleFiles.size,
          verify_commands_count: verifyCommands.length,
        });

        if (!res.ok) {
          notifyUI(ctx, `Neon Architect failed (${res.error || "unknown"})`, "error");
          return {
            content: [
              {
                type: "text",
                text: `Neon Architect (${mode}) failed after ${res.durationSec.toFixed(1)}s: ${res.error || "unknown error"}. Proceed carefully using local tests and verification.`,
              },
            ],
            isError: true,
          };
        }

        if (res.conversationId) {
          neonConversationId = res.conversationId;
        }

        // Update locked oracle hashes & verify commands on plan_and_oracle / revise_oracle (or if manifest emitted)
        const manifest = parseOracleManifest(res.response);
        const afterHashes = snapshotWorkspaceHashes(cwd);

        const changedByNeon: string[] = [];
        for (const [rel, hash] of afterHashes.entries()) {
          if (beforeHashes.get(rel) !== hash) {
            changedByNeon.push(rel);
          }
        }

        if (mode === "plan_and_oracle" || mode === "revise_oracle" || manifest) {
          if (mode === "plan_and_oracle") {
            lockedOracleFiles = new Map();
            verifyCommands = [];
            failedGateLoops = 0;
          }

          const candidateFiles = new Set<string>();
          if (manifest) {
            for (const f of manifest.oracle_files) {
              const rel = normalizeRelPath(cwd, f);
              if (!rel.startsWith("..")) candidateFiles.add(rel);
            }
            if (manifest.verify_commands.length > 0) {
              verifyCommands = manifest.verify_commands;
            }
            if (manifest.tla_used) tlaUsedThisTask = true;
            if (manifest.summary) oracleSummary = manifest.summary;
          }
          // Also auto-lock any *.tla / *.cfg / test file that Neon created or modified!
          for (const rel of changedByNeon) {
            if (isOracleCandidatePath(rel)) {
              candidateFiles.add(rel);
              if (rel.endsWith(".tla")) tlaUsedThisTask = true;
            }
          }

          for (const rel of candidateFiles) {
            const abs = path.resolve(cwd, rel);
            const h = sha256File(abs);
            if (h) {
              lockedOracleFiles.set(rel, h);
            }
          }
        }

        const pIdx = Math.max(0, promptCounter - 1);
        recordTrace({
          prompt_index: pIdx,
          prompt_preview: `Neon Architect (${mode}${tlaUsedThisTask ? " + TLA+" : ""})`,
          difficulty_score: tlaUsedThisTask ? 4.5 : 3.5,
          difficulty_tier: tlaUsedThisTask ? "T2" : "T1",
          confidence: 0.96,
          cache_strategy: "sticky",
          decision: "initial_route",
          prev_model: res.modelUsed || neonModel,
          selected_model: "cliproxy/deepseek/deepseek-v4.1-flash-ultrafast",
          warm_cache_tokens: lastWarmCacheTokens,
          reason: `Neon (${res.modelUsed || neonModel}:${eff}${res.usedFallback ? " fallback" : ""}) ${mode} in ${res.durationSec.toFixed(1)}s: locked ${lockedOracleFiles.size} oracle file(s), ${verifyCommands.length} deterministic check(s)${tlaUsedThisTask ? " [TLA+ TLC verified]" : ""}`,
        });

        notifyUI(
          ctx,
          `Neon Architect (${mode}) done in ${res.durationSec.toFixed(1)}s (${res.modelUsed || neonModel}:${eff}${res.usedFallback ? " fallback" : ""}) · locked ${lockedOracleFiles.size} file(s) · ${verifyCommands.length} check(s)${tlaUsedThisTask ? " · TLA+ OK" : ""}`,
          "info"
        );

        const lockedList = [...lockedOracleFiles.keys()];
        const header = [
          `[NEON ARCHITECT COMPLETED (${mode} · ${res.durationSec.toFixed(1)}s${tlaUsedThisTask ? " · TLA+ TLC VERIFIED" : ""})]`,
          lockedList.length > 0
            ? `LOCKED ORACLE FILES (DO NOT EDIT — enforced by guard):\n${lockedList.map((f) => `- ${f}`).join("\n")}`
            : "LOCKED ORACLE FILES: (none)",
          verifyCommands.length > 0
            ? `DETERMINISTIC GATE COMMANDS (must all exit 0 before stopping):\n${verifyCommands.map((c) => `- ${c}`).join("\n")}`
            : "DETERMINISTIC GATE COMMANDS: (none specified)",
          "",
          "--- NEON ARCHITECT PLAN & NOTES ---",
          res.response,
        ].join("\n");

        return {
          content: [{ type: "text", text: header }],
          details: {
            mode,
            durationSec: res.durationSec,
            conversationId: neonConversationId,
            tlaUsed: tlaUsedThisTask,
            lockedFiles: lockedList,
            verifyCommands,
          },
        };
      },
    });
  }

  // Track warm KV cache tokens without switching main model.
  pi.on("message_end", (ev: any, ctx: any) => {
    if (ctx?.agent && ctx.agent.kind !== "main") return;
    const usage = ev?.message?.usage;
    if (!usage) return;
    const est = Number(usage.cacheRead || 0) + Number(usage.input || 0);
    if (est > lastWarmCacheTokens) lastWarmCacheTokens = est;
  });

  // Frontier gate + anti-reward-hacking guard.
  pi.on("tool_call", (ev: any, ctx: any) => {
    if (!enabled) return;
    if (ctx?.agent && ctx.agent.kind !== "main") return;

    const toolName = String(ev?.toolName || "").toLowerCase();
    const cwd = String(ctx?.cwd || process.cwd());

    // Deterministic pre-architect hard gate: block mutating, shell, eval, and subagent tools
    // until neon_architect has been consulted for this prompt. Read-only tools stay allowed.
    if (architectRequiredThisPrompt && !architectCalledThisPrompt) {
      if (!Object.hasOwn(PRE_ARCHITECT_BLOCKED_TOOLS, toolName)) return;
      appendRlEvent({
        type: "architect_skipped_blocked",
        session_id: resolveSessionId(ctx),
        cwd,
        model: String(ctx?.model?.id || ctx?.model?.name || ""),
        summary: `blocked ${toolName} until neon_architect runs`,
        locked_files_count: lockedOracleFiles.size,
      });
      notifyUI(ctx, `Blocked ${toolName}: call neon_architect first`, "warning");
      return {
        block: true,
        reason:
          'FRONTIER ARCHITECT REQUIRED: call `neon_architect(mode="plan_and_oracle", task="...")` FIRST before editing files or running shell/eval/subagent tools for this task, ' +
          "then follow its plan and locked oracle files. edit/write/bash/eval/task are blocked until Neon has been consulted for this prompt (only read-only tools are allowed beforehand).",
      };
    }

    if (!EDIT_TOOL_NAMES.has(toolName)) return;
    if (lockedOracleFiles.size === 0) return;
    const targets = extractEditedPathsFromToolInput(toolName, ev?.input);
    for (const raw of targets) {
      const rel = normalizeRelPath(cwd, raw);
      if (lockedOracleFiles.has(rel)) {
        notifyUI(ctx, `Blocked edit to Neon-locked oracle file: ${rel}`, "warning");
        appendRlEvent({
          type: "oracle_edit_blocked",
          session_id: resolveSessionId(ctx),
          cwd,
          model: String(ctx?.model?.id || ctx?.model?.name || ""),
          summary: `blocked edit to ${rel}`,
          locked_files_count: lockedOracleFiles.size,
        });
        return {
          block: true,
          reason:
            `ORACLE LOCKED: "${rel}" was authored by Gemini 4 Neon as part of the verification oracle (TLA+ spec or test suite) and cannot be edited directly. ` +
            `Fix the production implementation to satisfy it — or if you found a genuine bug in the oracle itself, call neon_architect(mode="revise_oracle", task="...") so Neon reviews and updates it.`,
        };
      }
    }
  });

  // Phase 1 (0ms): Instant directive for DeepSeek to invoke `neon_architect` FIRST on non-trivial work.
  pi.on("before_agent_start", (ev: any, ctx: any) => {
    if (!enabled) return;
    if (ctx?.agent && ctx.agent.kind !== "main") return;
    // Never wipe active oracle locks on async job wakeups / revives!
    if (ev?.reason && ev.reason !== "prompt") return;

    const promptText = String(ev?.prompt || "").trim();
    if (!promptText) return;

    currentPrompt = promptText;
    // Fresh user prompt starts a fresh oracle lock lifecycle
    clearOracleLock();
    architectRequiredThisPrompt = false;
    architectCalledThisPrompt = false;

    if (!shouldPromptUseArchitect(promptText)) {
      return;
    }

    architectRequiredThisPrompt = true;
    promptCounter++;
    const statefulHint = STATEFUL_HINT_RE.test(promptText);

    return {
      message: {
        customType: "neon-architect-protocol",
        display: false,
        content: [
          `[SIDE-BY-SIDE FRONTIER PROTOCOL: NEON ARCHITECT (${architectEffort}) + DEEPSEEK EXECUTOR (${readEnv("DEEPSEEK_THINKING_LABEL", DEFAULT_EXECUTOR_THINKING)})]`,
          `You have the \`neon_architect\` tool backed by Gemini 4 Neon at ${architectEffort} effort (frontier model with full repo tools + TLC TLA+ model checker); you execute at ${readEnv("DEEPSEEK_THINKING_LABEL", DEFAULT_EXECUTOR_THINKING)} reasoning for fast, cheap loops.`,
          "1. MANDATORY FIRST ACTION: call `neon_architect(mode=\"plan_and_oracle\", task=...)` as your FIRST tool call, before bash/read/edit — it inspects the repo itself." +
            (statefulHint ? " (this task looks stateful/concurrent — pass `use_tla=\"auto\"` so Neon writes & TLC-verifies TLA+ invariants + failing tests!)" : ""),
          "   edit/write/bash/eval/task are hard-blocked until `neon_architect` has been invoked for this prompt (only read-only tools work beforehand; only a trivial 1-line typo/copy tweak may skip it).",
          "2. Obey Neon's plan strictly. Do NOT edit locked oracle files (`*.tla`, `*.cfg`, Neon's tests) — fix the implementation instead.",
          "3. Keep reasoning concise and action-oriented; use `read`/`grep`/`edit` directly and batch shell checks.",
          "4. If Neon's oracle has a genuine spec bug, call `neon_architect(mode=\"revise_oracle\", ...)`. If stuck after 2-3 failing test passes, call `neon_architect(mode=\"unblock\", ...)`.",
        ].join("\n"),
      },
    };
  });

  // Phase 4: 100% Deterministic Oracle Gate on `session_stop` (SHA-256 lock check + real command execution — NO LLM reviewer!)
  pi.on("session_stop", async (ev: any, ctx: any) => {
    if (!enabled) return;
    if (ctx?.agent && ctx.agent.kind !== "main") return;
    if (lockedOracleFiles.size === 0 && verifyCommands.length === 0) return;
    if (failedGateLoops >= MAX_GATE_LOOPS) return;

    const cwd = String(ctx?.cwd || process.cwd());

    // 1. Deterministic SHA-256 Integrity Check (catches bash/sed tampering of locked oracle files!)
    const tampered: string[] = [];
    for (const [rel, expectedHash] of lockedOracleFiles.entries()) {
      const actualHash = sha256File(path.resolve(cwd, rel));
      if (actualHash !== expectedHash) {
        tampered.push(`${rel} (${actualHash ? "modified" : "deleted"})`);
      }
    }

    if (tampered.length > 0) {
      failedGateLoops++;
      notifyUI(ctx, `Oracle Integrity FAIL: ${tampered.length} locked file(s) tampered`, "error");
      appendRlEvent({
        type: "oracle_gate_fail",
        session_id: resolveSessionId(ctx),
        cwd,
        model: String(ctx?.model?.id || ctx?.model?.name || ""),
        loop: failedGateLoops,
        max_loops: MAX_GATE_LOOPS,
        failed_checks: tampered.length,
        tampered_files: tampered.length,
        passed_checks: 0,
        ok: false,
      });
      const msg = [
        `[DETERMINISTIC ORACLE INTEGRITY FAILED (Attempt ${failedGateLoops}/${MAX_GATE_LOOPS})]`,
        "The following Neon-authored oracle file(s) were modified or deleted outside `neon_architect`:",
        ...tampered.map((t) => `- ${t}`),
        "",
        "Restore them immediately (`git checkout -- <file>`) OR call `neon_architect(mode=\"revise_oracle\", task=\"...\")` if the oracle genuinely needs updating. Do NOT weaken verification tests or TLA+ specs.",
      ].join("\n");
      return {
        continue: true,
        decision: "block",
        reason: msg,
        additionalContext: msg,
      };
    }

    // 2. Deterministic Execution of Locked Verification Commands (`tlc`, `go test -race`, `npm test`, etc.)
    if (verifyCommands.length === 0) {
      notifyUI(ctx, `Neon Oracle Gate PASS (${lockedOracleFiles.size} locked file(s) intact)`, "info");
      appendRlEvent({
        type: "oracle_gate_pass",
        session_id: resolveSessionId(ctx),
        cwd,
        model: String(ctx?.model?.id || ctx?.model?.name || ""),
        passed_checks: 0,
        failed_checks: 0,
        locked_files_count: lockedOracleFiles.size,
        ok: true,
      });
      return;
    }

    // Give each command the remaining gate budget instead of dividing it: a warm
    // `go build` alone takes ~11s and the old 24s/2 split timed out under load.
    const perCmdTimeout = GATE_CMD_BUDGET_MS;
    const failures: { cmd: string; exitCode: number; output: string }[] = [];
    const passed: string[] = [];
    const t0 = Date.now();

    for (const cmd of verifyCommands) {
      if (ev?.signal?.aborted) return;
      const remaining = GATE_CMD_BUDGET_MS - (Date.now() - t0);
      if (remaining < 2000) break;
      const res = runShellVerification(cmd, cwd, Math.min(perCmdTimeout, remaining));
      if (res.ok) {
        passed.push(`${cmd} (${(res.durationMs / 1000).toFixed(1)}s)`);
      } else {
        failures.push({
          cmd,
          exitCode: res.exitCode,
          output: res.output.slice(-2_200),
        });
      }
    }

    const pIdx = Math.max(0, promptCounter - 1);
    if (failures.length === 0) {
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      notifyUI(
        ctx,
        `Neon Oracle Gate PASS: ${passed.length}/${verifyCommands.length} deterministic check(s) green (${elapsed}s) · ${lockedOracleFiles.size} oracle file(s) intact`,
        "info"
      );
      appendRlEvent({
        type: "oracle_gate_pass",
        session_id: resolveSessionId(ctx),
        cwd,
        model: String(ctx?.model?.id || ctx?.model?.name || ""),
        passed_checks: passed.length,
        failed_checks: 0,
        locked_files_count: lockedOracleFiles.size,
        verify_commands_count: verifyCommands.length,
        duration_ms: Date.now() - t0,
        ok: true,
      });
      recordTrace({
        prompt_index: pIdx,
        prompt_preview: `Deterministic Oracle Gate PASS (${passed.length}/${verifyCommands.length})`,
        difficulty_score: tlaUsedThisTask ? 5.0 : 4.5,
        difficulty_tier: tlaUsedThisTask ? "T2" : "T1",
        confidence: 1.0,
        cache_strategy: "sticky",
        decision: "kept_warm_cache",
        selected_model: "cliproxy/deepseek/deepseek-v4.1-flash-ultrafast",
        warm_cache_tokens: lastWarmCacheTokens,
        reason: `Deterministic Oracle Gate PASSED in ${elapsed}s (${passed.join("; ")}) — ${lockedOracleFiles.size} locked oracle file(s) verified intact`,
      });
      return;
    }

    failedGateLoops++;
    notifyUI(
      ctx,
      `Neon Oracle Gate FAIL (${failures.length}/${verifyCommands.length} failed · loop ${failedGateLoops}/${MAX_GATE_LOOPS})`,
      "warning"
    );
    appendRlEvent({
      type: "oracle_gate_fail",
      session_id: resolveSessionId(ctx),
      cwd,
      model: String(ctx?.model?.id || ctx?.model?.name || ""),
      loop: failedGateLoops,
      max_loops: MAX_GATE_LOOPS,
      passed_checks: passed.length,
      failed_checks: failures.length,
      locked_files_count: lockedOracleFiles.size,
      verify_commands_count: verifyCommands.length,
      duration_ms: Date.now() - t0,
      ok: false,
    });

    recordTrace({
      prompt_index: pIdx,
      prompt_preview: `Deterministic Oracle Gate FAIL (loop ${failedGateLoops}/${MAX_GATE_LOOPS})`,
      difficulty_score: 4.0,
      difficulty_tier: "T2",
      confidence: 1.0,
      cache_strategy: "sticky",
      decision: "ratchet_up",
      selected_model: "cliproxy/deepseek/deepseek-v4.1-flash-ultrafast",
      warm_cache_tokens: lastWarmCacheTokens,
      reason: `Deterministic Oracle Gate BLOCKED (${failures.map((f) => `${f.cmd} exit=${f.exitCode}`).join("; ")})`,
    });

    const escalateNote =
      failedGateLoops >= 3
        ? "\nESCALATION REQUIRED: You have failed 3 deterministic gate attempts. Call `neon_architect(mode=\"unblock\", task=\"...\")` right now with the error output below so Gemini 4 Neon diagnoses the root cause side-by-side!"
        : "\nFix the implementation cleanly (do NOT modify locked oracle files), re-run the failing check(s), and confirm exit 0.";

    const failureDetails = failures
      .map(
        (f, i) =>
          `### Failure ${i + 1}: \`${f.cmd}\` (exit ${f.exitCode})\n\`\`\`\n${f.output || "(no output)"}\n\`\`\``
      )
      .join("\n\n");

    const feedback = [
      `[DETERMINISTIC ORACLE GATE FAILED — LOOP ${failedGateLoops}/${MAX_GATE_LOOPS}]`,
      oracleSummary ? `Oracle goal: ${oracleSummary}` : "",
      passed.length > 0 ? `Passed: ${passed.join(", ")}` : "",
      "",
      failureDetails,
      escalateNote,
    ]
      .filter(Boolean)
      .join("\n");

    return {
      continue: true,
      decision: "block",
      reason: feedback,
      additionalContext: feedback,
    };
  });
}
