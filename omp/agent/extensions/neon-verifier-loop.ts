/**
 * Neon Verifier → DeepSeek Implementation Loop (OMP Extension)
 *
 * Implements the Frontier-Verify + Fast-Implementer architecture while keeping
 * the main thread 100% sticky on DeepSeek Ultrafast (95%+ KV cache hit rate):
 *
 *   Phase 1 (`before_agent_start`, out-of-band Neon call):
 *     Gemini 4 Neon analyzes the prompt + compact repo snapshot and emits an
 *     executable Verification & Security Contract injected into Turn 0 (without
 *     mutating the system prompt or switching the main thread's model).
 *     Automatically skipped on trivial conversational / read-only Q&A prompts.
 *
 *   Phase 2 (Main thread, 100% sticky DeepSeek Ultrafast :max):
 *     DeepSeek implements verification tests + code and loops at 300+ tok/s on
 *     warm Fireworks KV cache until its checks pass.
 *
 *   Phase 3 (`session_stop`, out-of-band Neon Audit Gate, up to NEON_VERIFY_MAX_LOOPS):
 *     Before OMP exits (when mutating/coding tools ran or a contract was active),
 *     Gemini 4 Neon inspects the actual workspace files and tool/test outputs for
 *     functionality, security, edge cases, and UI/UX blockers. If Neon returns FAIL,
 *     `session_stop` blocks exit and feeds numbered fixes straight back into
 *     DeepSeek's warm session.
 *
 * Interactive slash command:
 *   /neon-verify [on|off|status|loops <0-4>|effort <low|medium|high>]
 */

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
const DEFAULT_SPEC_EFFORT = "low";
const DEFAULT_AUDIT_EFFORT = "low";
const DEFAULT_MAX_LOOPS = 2;
const DEFAULT_TIMEOUT_MS = 26000; // safely below OMP's 30s EXTENSION_HANDLER_TIMEOUT_MS

const NO_TOOLS_DIRECTIVE = [
  "IMPORTANT RULES FOR THIS REQUEST (STRICTLY REQUIRED):",
  "1. Do NOT call any tools, do NOT inspect any local filesystem or workspace, do NOT run shell commands, do NOT write file links.",
  "2. Use ONLY the task prompt and inline code/output provided in this message.",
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

const MUTATING_TOOLS = new Set([
  "write",
  "edit",
  "ast_edit",
  "apply_patch",
  "bash",
  "python",
  "task",
  "notebook_edit",
  "delete",
]);

const IMPL_VERB_RE =
  /\b(fix|add|build|create|implement|refactor|update|change|write|make|edit|debug|migrate|setup|configure|install|deploy|audit|verify|test|design|redesign|convert|optimize|remove|delete|rename|patch)\b/i;

const READONLY_QUESTION_RE =
  /^\s*(what|who|where|when|why|how|which|does|do|is|are|can you explain|explain|tell me|show me|list|summarize)\b/i;

function isTrivialOrPureQuestion(promptText: string): boolean {
  const clean = promptText.trim();
  if (!clean) return true;
  if (clean.startsWith("/")) return true;
  // Tiny conversational replies ("yes", "ok", "thanks", "continue", "looks good")
  if (clean.length < 24 && !IMPL_VERB_RE.test(clean) && !/[./\\`]/.test(clean)) {
    return true;
  }
  // Short pure questions with no implementation/modification verbs
  if (clean.length < 140 && READONLY_QUESTION_RE.test(clean) && !IMPL_VERB_RE.test(clean)) {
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
    active_thinking: "max",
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

function collectWorkspaceFiles(
  rootDir: string,
  maxFiles = 40
): { relPath: string; absPath: string; mtimeMs: number; size: number }[] {
  const found: { relPath: string; absPath: string; mtimeMs: number; size: number }[] = [];

  function walk(dir: string, depth: number) {
    if (depth > 4 || found.length >= maxFiles * 3) return;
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
          // ignore unreadable
        }
      }
    }
  }

  walk(rootDir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, maxFiles);
}

function isReadableSourceFile(relPath: string, size: number): boolean {
  if (size <= 0 || size > 48_000) return false;
  const base = path.basename(relPath).toLowerCase();
  if (
    base === "package-lock.json" ||
    base === "bun.lock" ||
    base === "pnpm-lock.yaml" ||
    base === "yarn.lock" ||
    base === "go.sum"
  ) {
    return false;
  }
  const ext = path.extname(relPath).toLowerCase();
  return TEXT_EXTENSIONS.has(ext) || base === "makefile" || base === "dockerfile";
}

function buildRepoSnapshot(cwd: string, maxTotalChars = 14_000): string {
  const files = collectWorkspaceFiles(cwd, 45);
  if (files.length === 0) {
    return "(Empty greenfield workspace — no starter files yet)";
  }

  const lines: string[] = [];
  lines.push("Workspace files (newest first):");
  for (const f of files.slice(0, 30)) {
    lines.push(`- ${f.relPath} (${f.size} B)`);
  }

  let used = lines.join("\n").length;
  for (const f of files) {
    if (used >= maxTotalChars) break;
    if (!isReadableSourceFile(f.relPath, f.size)) continue;
    try {
      const content = fs.readFileSync(f.absPath, "utf8");
      const budget = Math.min(3_200, maxTotalChars - used);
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

function extractMessageText(msg: any): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part: any) => {
        if (typeof part === "string") return part;
        if (part && typeof part.text === "string") return part.text;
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
  const timeoutMs = readIntEnv("NEON_VERIFY_TIMEOUT_MS", DEFAULT_TIMEOUT_MS, 5000, 27000);

  let currentPrompt = "";
  let currentContract = "";
  let specGeneratedForPrompt = false;
  let sawMutatingTool = false;
  let auditLoopsForCurrentPrompt = 0;
  let promptCounter = 0;
  let lastWarmCacheTokens = 0;

  function recordTrace(decision: RoutingDecision): void {
    const explicit = process.env.JEV_ROUTER_STATE_FILE?.trim();
    if (!explicit) return; // Only emit bench trace file when explicitly requested
    const trace = loadTraceFile(explicit);
    trace.active_model = "cliproxy/fireworks/deepseek-v4.1-flash-ultrafast";
    trace.active_thinking = "max";
    trace.cached_context_tokens = Math.max(trace.cached_context_tokens, lastWarmCacheTokens);
    trace.last_turn_ts = Date.now();
    trace.decisions.push(decision);
    saveTraceFile(explicit, trace);
  }

  // Interactive command to toggle or tune Neon Verifier Loop on the fly.
  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("neon-verify", {
      description: "Toggle or configure Neon Verify -> DeepSeek Loop (on|off|status|loops N|effort low|medium|high)",
      handler: (args: string, ctx: any) => {
        const parts = String(args || "").trim().split(/\s+/).filter(Boolean);
        const sub = (parts[0] || "status").toLowerCase();
        if (sub === "on") {
          enabled = true;
          notifyUI(ctx, `Neon Verifier Loop ON (${neonModel}, maxLoops=${maxLoops}, effort=${auditEffort})`, "info");
        } else if (sub === "off") {
          enabled = false;
          notifyUI(ctx, "Neon Verifier Loop OFF for this session", "warning");
        } else if (sub === "loops" && parts[1]) {
          const n = Number.parseInt(parts[1], 10);
          if (Number.isFinite(n) && n >= 0 && n <= 4) {
            maxLoops = n;
            notifyUI(ctx, `Neon Verifier max audit loops set to ${maxLoops}`, "info");
          } else {
            notifyUI(ctx, "Usage: /neon-verify loops <0-4>", "warning");
          }
        } else if (sub === "effort" && parts[1]) {
          const eff = parts[1].toLowerCase();
          if (eff === "low" || eff === "medium" || eff === "high") {
            specEffort = eff;
            auditEffort = eff;
            notifyUI(ctx, `Neon Verifier effort set to ${eff}`, "info");
          } else {
            notifyUI(ctx, "Usage: /neon-verify effort <low|medium|high>", "warning");
          }
        } else {
          notifyUI(
            ctx,
            `Neon Verifier Loop: ${enabled ? "ON" : "OFF"} · model=${neonModel} · spec=${specEffort} · audit=${auditEffort} · maxLoops=${maxLoops}`,
            "info"
          );
        }
      },
    });
  }

  // Track mutating tool usage so pure Q&A turns skip the stop audit cleanly.
  pi.on("tool_execution_start", (ev: any, ctx: any) => {
    if (ctx?.agent && ctx.agent.kind !== "main") return;
    const toolName = String(ev?.toolName || "").toLowerCase();
    if (MUTATING_TOOLS.has(toolName)) {
      sawMutatingTool = true;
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

  // Phase 1: Out-of-band Neon writes the concrete Verification & Security Contract before Turn 0.
  pi.on("before_agent_start", async (ev: any, ctx: any) => {
    if (!enabled) return;
    if (ctx?.agent && ctx.agent.kind !== "main") return;
    const promptText = String(ev?.prompt || "").trim();
    if (!promptText) return;

    currentPrompt = promptText;
    currentContract = "";
    specGeneratedForPrompt = false;
    sawMutatingTool = false;
    auditLoopsForCurrentPrompt = 0;

    if (isTrivialOrPureQuestion(promptText)) {
      return;
    }

    const cwd = String(ctx?.cwd || process.cwd());
    const pIdx = promptCounter++;

    const repoSnap = buildRepoSnapshot(cwd, 8_000);
    const specSystem = [
      NO_TOOLS_DIRECTIVE,
      "You are a Staff Security & Quality Verification Architect.",
      "A super-fast coding agent will implement the task below.",
      "Your ONLY job is to write a concise, high-signal VERIFICATION CONTRACT before it starts coding.",
      "Keep output under 280 words, structured into exactly 3 crisp sections:",
      "1. EXECUTABLE VERIFICATION CHECKS: concrete test cases, edge cases, exact expected outputs/status codes, and commands to run (e.g. `go test -race -v ./...`, CLI smoke tests, HTTP assertions, or browser/mobile 390px overflow & zero console error checks).",
      "2. SECURITY, CONCURRENCY & CORRECTNESS INVARIANTS: exact subtle bugs, races, input validation, XSS/injection, rounding/negative-number, or empty-state traps to prevent.",
      "3. DEFINITION OF DONE: strict pass criteria so the implementer loops until 100% green.",
      "Do NOT write full implementation code. Be direct, concrete, and ruthless about edge cases.",
    ].join("\n");

    const specUser = `TASK PROMPT:\n${promptText.slice(0, 4500)}\n\nINLINE WORKSPACE SNAPSHOT (already read for you — do not call tools):\n${repoSnap}`;
    const specRes = await callNeon(specSystem, specUser, {
      model: neonModel,
      effort: specEffort,
      maxTokens: 2048,
      timeoutMs,
    });
    const contract = specRes.text;

    if (!contract) {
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
        reason: `Neon upfront verification spec skipped (${specRes.error || "unknown"} in ${(specRes.latencyMs / 1000).toFixed(1)}s) — running sticky DeepSeek :max`,
      });
      return;
    }

    currentContract = contract;
    specGeneratedForPrompt = true;
    notifyUI(ctx, `Neon Verifier authored contract (${(specRes.latencyMs / 1000).toFixed(1)}s)`, "info");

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
      reason: `Neon (${neonModel}) authored upfront Verification & Security Contract in ${(specRes.latencyMs / 1000).toFixed(1)}s -> sticky DeepSeek :max implements & loops until passing`,
    });

    return {
      message: {
        customType: "neon-verify-contract",
        display: false,
        content: [
          "[FRONTIER VERIFICATION CONTRACT — AUTHORED BY VERIFIER]",
          "Follow this workflow strictly:",
          "1. Write or update the automated verification tests/checks covering every case below.",
          "2. Implement the solution cleanly and run the verification commands.",
          "3. Loop and fix EVERY failure, race condition, edge case, or UI/security issue before finishing.",
          "4. Include the exact command output proving verification passed in your final summary.",
          "",
          contract,
        ].join("\n"),
      },
    };
  });

  // Phase 3: Out-of-band Neon Security, Quality & Functionality Audit Gate before exit.
  pi.on("session_stop", async (ev: any, ctx: any) => {
    if (!enabled) return;
    if (ctx?.agent && ctx.agent.kind !== "main") return;
    if (maxLoops <= 0) return;
    if (auditLoopsForCurrentPrompt >= maxLoops) return;
    if (!currentPrompt) return;
    // Skip auditing pure conversational / read-only Q&A turns with zero edits or execution
    if (!sawMutatingTool && !specGeneratedForPrompt) return;

    const cwd = String(ctx?.cwd || process.cwd());
    const loopNum = auditLoopsForCurrentPrompt + 1;

    const repoSnap = buildRepoSnapshot(cwd, 13_000);
    const lastAssistant = extractMessageText(ev?.last_assistant_message).slice(0, 2_200);
    const toolEvidence = extractRecentToolEvidence(ev?.messages || [], 4_000);

    const auditSystem = [
      NO_TOOLS_DIRECTIVE,
      "You are an independent Staff Security, QA & Functionality Verifier auditing work produced by a fast implementation agent.",
      "Inspect the INLINE workspace code and tool/test outputs below — do NOT blindly trust claims without evidence.",
      "Evaluate strictly on: (1) all task requirements met, (2) automated tests/verification actually executed & passing, (3) security/concurrency/edge-case correctness, (4) for visual/UI/web tasks: polish, responsiveness, interactivity, and zero runtime errors.",
      "Only return FAIL for REAL functional bugs, missing requirements, unverified/failing tests, security flaws, or glaring UI/UX breaks. Do NOT fail for trivial style nitpicks.",
      "Return ONLY valid JSON matching this schema (no markdown prose outside JSON):",
      '{"verdict":"PASS"|"FAIL","score":1-10,"summary":"1 concise sentence","blockers":["..."],"security_issues":["..."],"missing_requirements":["..."],"fix_instructions":"exact numbered fixes + verification command to re-run"}',
    ].join("\n");

    const auditUser = [
      `ORIGINAL TASK:\n${currentPrompt.slice(0, 3500)}`,
      currentContract ? `\nUPFRONT VERIFICATION CONTRACT:\n${currentContract.slice(0, 2200)}` : "",
      `\nINLINE WORKSPACE SNAPSHOT (already read for you — do not call tools):\n${repoSnap}`,
      toolEvidence ? `\nRECENT TOOL & TEST OUTPUTS:\n${toolEvidence}` : "",
      lastAssistant ? `\nAGENT FINAL CLAIM:\n${lastAssistant}` : "",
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
      recordTrace({
        prompt_index: pIdx,
        prompt_preview: `Neon Audit Gate #${loopNum} skipped (${auditRes.error || "unknown"})`,
        difficulty_score: 3.0,
        difficulty_tier: "T1",
        confidence: 0.5,
        cache_strategy: "sticky",
        decision: "kept_warm_cache",
        selected_model: "cliproxy/fireworks/deepseek-v4.1-flash-ultrafast",
        warm_cache_tokens: lastWarmCacheTokens,
        reason: `Neon Audit Gate #${loopNum} skipped (${auditRes.error || "unknown"} in ${(auditRes.latencyMs / 1000).toFixed(1)}s) — allowing session to settle`,
      });
      return;
    }

    const audit = parseNeonAuditJSON(auditRes.text);
    if (!audit) {
      recordTrace({
        prompt_index: pIdx,
        prompt_preview: `Neon Audit Gate #${loopNum} non-JSON response`,
        difficulty_score: 3.0,
        difficulty_tier: "T1",
        confidence: 0.5,
        cache_strategy: "sticky",
        decision: "kept_warm_cache",
        selected_model: "cliproxy/fireworks/deepseek-v4.1-flash-ultrafast",
        warm_cache_tokens: lastWarmCacheTokens,
        reason: `Neon Audit Gate #${loopNum} returned non-JSON in ${(auditRes.latencyMs / 1000).toFixed(1)}s: ${truncateText(auditRes.text, 140)}`,
      });
      return;
    }

    auditLoopsForCurrentPrompt = loopNum;

    if (audit.verdict === "PASS") {
      notifyUI(
        ctx,
        `Neon Audit #${loopNum} PASS (${audit.score}/10 · ${(auditRes.latencyMs / 1000).toFixed(1)}s)`,
        "info"
      );
      recordTrace({
        prompt_index: pIdx,
        prompt_preview: `Neon Audit Gate #${loopNum} -> PASS (${audit.score}/10)`,
        difficulty_score: Math.max(1, Math.min(5, Number((audit.score / 2).toFixed(2)))),
        difficulty_tier: specGeneratedForPrompt ? "T1" : "T0",
        confidence: 0.95,
        cache_strategy: "sticky",
        decision: "kept_warm_cache",
        prev_model: `cliproxy/${neonModel}`,
        selected_model: "cliproxy/fireworks/deepseek-v4.1-flash-ultrafast",
        warm_cache_tokens: lastWarmCacheTokens,
        reason: `Neon Audit Gate #${loopNum} PASSED (${audit.score}/10 in ${(auditRes.latencyMs / 1000).toFixed(1)}s): ${audit.summary || "all functionality, quality & security checks verified"}`,
      });
      return;
    }

    // FAIL -> block session exit and loop DeepSeek on its STILL-WARM Fireworks KV cache!
    const allIssues = [
      ...audit.missing_requirements.map((s) => `[Missing] ${s}`),
      ...audit.security_issues.map((s) => `[Security/Bug] ${s}`),
      ...audit.blockers.map((s) => `[Blocker] ${s}`),
    ];
    const issueSummary =
      allIssues.length > 0 ? allIssues.join("; ") : audit.summary || "verification blockers found";

    notifyUI(
      ctx,
      `Neon Audit #${loopNum} found ${Math.max(1, allIssues.length)} issue(s) — looping DeepSeek`,
      "warning"
    );

    recordTrace({
      prompt_index: pIdx,
      prompt_preview: `Neon Audit Gate #${loopNum} -> FAIL (${audit.score}/10), looping DeepSeek`,
      difficulty_score: 4.0,
      difficulty_tier: "T2",
      confidence: 0.92,
      cache_strategy: "sticky",
      decision: "ratchet_up",
      prev_model: `cliproxy/${neonModel}`,
      selected_model: "cliproxy/fireworks/deepseek-v4.1-flash-ultrafast",
      warm_cache_tokens: lastWarmCacheTokens,
      reason: `Neon Audit Gate #${loopNum} BLOCKED (${audit.score}/10, keeping DeepSeek warm cache): ${truncateText(issueSummary, 240)}`,
    });

    const feedbackLines = [
      `[VERIFICATION AUDIT FAILED — LOOP ${loopNum}/${maxLoops} (Score ${audit.score}/10)]`,
      audit.summary ? `Summary: ${audit.summary}` : "",
      allIssues.length > 0 ? "\nIssues found:\n" + allIssues.map((x, i) => `${i + 1}. ${x}`).join("\n") : "",
      audit.fix_instructions ? `\nRequired fixes:\n${audit.fix_instructions}` : "",
      "\nFix every item above now, re-run all verification tests/checks to confirm they pass with zero errors, and report the updated test output.",
    ]
      .filter(Boolean)
      .join("\n");

    return {
      continue: true,
      decision: "block",
      reason: `Verification gate #${loopNum} found ${Math.max(1, allIssues.length)} issue(s)`,
      additionalContext: feedbackLines,
    };
  });
}
