import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as extModule from "../agent/extensions/neon-verifier-loop.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");
const CONFIG_YML_PATH = path.join(REPO_ROOT, "omp", "agent", "config.yml");
const MODELS_YML_PATH = path.join(REPO_ROOT, "omp", "agent", "models.yml");
const PSTACK_MODELS_PATH = path.join(REPO_ROOT, "omp", "pstack", "models.md");
const EXTENSION_PATH = path.join(
  REPO_ROOT,
  "omp",
  "agent",
  "extensions",
  "neon-verifier-loop.ts"
);
const ALIASES_ZSH_PATH = path.join(REPO_ROOT, "zsh", "aliases.zsh");

const EXECUTOR_MODEL = "cliproxy/fireworks/deepseek-v4.1-flash-ultrafast";
const ARCHITECT_MODEL = "cliproxy/gemini-ultra-omp/neon";
const ARCHITECT_FALLBACK_MODEL = "cliproxy/agy/gemini-4-neon";
const ARCHITECT_CHAIN_BACKUP = "antigravity-acp-provider/gemini-4-neon";
const DEEPSEEK_ORDER = [
  EXECUTOR_MODEL,
  "cliproxy/deepseek/deepseek-v4.1-flash-ultrafast",
  "cliproxy/stencil/deepseek/deepseek-v4.1-flash",
];

const ENV_KEYS = [
  "OMP_BIN",
  "OMP_RL_EVENTS_PATH",
  "JEV_ROUTER_STATE_FILE",
  "DEEPSEEK_THINKING_LABEL",
  "NEON_VERIFY_ENABLED",
  "NEON_ARCHITECT_MODEL",
  "NEON_VERIFY_MODEL",
  "NEON_ARCHITECT_FALLBACK_MODEL",
  "NEON_ARCHITECT_EFFORT",
] as const;

function parseYaml(filePath: string): any {
  const raw = fs.readFileSync(filePath, "utf8");
  return (Bun as any).YAML.parse(raw);
}

function readJson(filePath: string): any {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function readNdjson(filePath: string): any[] {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function withIsolatedEnv(
  overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
  fn: () => Promise<void> | void
): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, val] of Object.entries(overrides)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  const restore = () => {
    for (const key of ENV_KEYS) {
      const prev = saved.get(key);
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).then === "function") {
      return (out as Promise<void>).finally(restore);
    }
    restore();
    return Promise.resolve();
  } catch (err) {
    restore();
    return Promise.reject(err);
  }
}

function createHarness() {
  const handlers = new Map<string, (ev: any, ctx: any) => any>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => any }>();
  const notifications: { message: string; type: string }[] = [];
  let architectTool: any = null;

  const chainable = (): any => ({
    optional: () => chainable(),
    default: () => chainable(),
    describe: () => chainable(),
  });
  const fakePi = {
    zod: {
      object: () => chainable(),
      enum: () => chainable(),
      string: () => chainable(),
      array: () => chainable(),
    },
    on(event: string, handler: (ev: any, ctx: any) => any) {
      handlers.set(event, handler);
    },
    registerTool(tool: any) {
      if (tool?.name === "neon_architect") architectTool = tool;
    },
    registerCommand(name: string, cmd: { handler: (args: string, ctx: any) => any }) {
      commands.set(name, cmd);
    },
  };

  extModule.default(fakePi as any);

  return {
    architectTool,
    notifications,
    makeCtx(cwd: string, sessionId = "oracle-sess-1") {
      return {
        cwd,
        sessionId,
        hasUI: true,
        agent: { kind: "main" },
        ui: {
          notify(message: string, type = "info") {
            notifications.push({ message, type });
          },
        },
      };
    },
    beforeAgentStart: (ev: any, ctx: any) => handlers.get("before_agent_start")!(ev, ctx),
    toolCall: (ev: any, ctx: any) => handlers.get("tool_call")!(ev, ctx),
    sessionStop: (ev: any, ctx: any) => handlers.get("session_stop")!(ev, ctx),
    runCommand: (name: string, args: string, ctx: any) => commands.get(name)!.handler(args, ctx),
  };
}

function writeFakeOmp(
  scriptPath: string,
  argsLogPath: string,
  opts: {
    sentinelPath: string;
    failOnModelSubstring?: string;
  }
): void {
  const manifestJson = JSON.stringify({
    oracle_files: ["oracle_test.txt"],
    verify_commands: [`test -f ${opts.sentinelPath}`],
    tla_used: false,
    summary: "Sentinel file must exist",
  });

  const failBlock = opts.failOnModelSubstring
    ? [
        `if [[ "$model" == *${JSON.stringify(opts.failOnModelSubstring)}* ]]; then`,
        `  echo "simulated primary failure for $model" >&2`,
        `  exit 1`,
        `fi`,
      ]
    : [];

  const script = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `node -e 'const fs=require("node:fs"); fs.appendFileSync(process.argv[1], JSON.stringify({argv: process.argv.slice(2), neonVerifyEnabled: process.env.NEON_VERIFY_ENABLED ?? null})+"\\n");' ${JSON.stringify(argsLogPath)} "$@"`,
    'model=""',
    'args=("$@")',
    'i=0',
    'while [[ $i -lt ${#args[@]} ]]; do',
    '  if [[ "${args[$i]}" == "--model" && $((i+1)) -lt ${#args[@]} ]]; then',
    '    model="${args[$((i+1))]}"',
    '    i=$((i+2))',
    '  else',
    '    i=$((i+1))',
    '  fi',
    'done',
    ...failBlock,
    "cat <<'EOF'",
    JSON.stringify({ type: "session", id: "neon-oracle-conv-1" }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Plan ready.\n```neon-oracle\n" + manifestJson + "\n```",
          },
        ],
      },
    }),
    "EOF",
  ].join("\n");

  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
}

function flagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx < 0 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

function stripEffortSuffix(selector: string): string {
  const idx = selector.lastIndexOf(":");
  return idx > 0 ? selector.slice(0, idx) : selector;
}

describe("config.yml executor high-reasoning & architect xhigh pins", () => {
  test("runs a frontier orchestrator with DeepSeek subagents at high while keeping Neon architect at xhigh", () => {
    const cfg = parseYaml(CONFIG_YML_PATH);
    expect(cfg?.modelRoles?.default).toBe(`${ARCHITECT_MODEL}:high`);
    expect(cfg?.modelRoles?.task).toBe(`${EXECUTOR_MODEL}:high`);
    expect(cfg?.modelRoles?.smol).toBe(`${EXECUTOR_MODEL}:high`);
    expect(cfg?.defaultThinkingLevel).toBe("high");
    expect(cfg?.modelRoles?.plan).toBe(`${ARCHITECT_MODEL}:xhigh`);
  });

  test("preserves non-executor modelRoles, fallbackChains without :high suffixes, and security invariants", () => {
    const cfg = parseYaml(CONFIG_YML_PATH);

    expect(cfg?.modelRoles?.slow).toBe("cliproxy/gemini-ultra-omp/neon:high");
    expect(cfg?.modelRoles?.review).toBe("cliproxy/gemini-ultra-omp/neon:xhigh");
    expect(cfg?.modelRoles?.designer).toBe("cliproxy/gemini-ultra-omp/neon:high");
    expect(cfg?.modelRoles?.vision).toBe("cliproxy/gemini-ultra-omp/neon:xhigh");
    expect(cfg?.modelRoles?.commit).toBe(cfg?.modelRoles?.smol);
    expect(cfg?.modelRoles?.pstack_gemini).toBe("cliproxy/agy/gemini-4-hydrogen:xhigh");
    expect(cfg?.modelRoles?.pstack_deepseek).toBe("cliproxy/deepseek/deepseek-v4-pro:high");

    const chains = cfg?.retry?.fallbackChains ?? {};
    expect(chains[EXECUTOR_MODEL]).toEqual(DEEPSEEK_ORDER.slice(1));
    expect(chains[ARCHITECT_MODEL]).toEqual([ARCHITECT_CHAIN_BACKUP, ...DEEPSEEK_ORDER]);
    expect(chains[ARCHITECT_CHAIN_BACKUP]).toEqual(DEEPSEEK_ORDER);
    for (const [key, targets] of Object.entries(chains)) {
      expect(key).not.toMatch(/:(high|max|xhigh)$/);
      for (const target of targets as string[]) {
        expect(target).not.toMatch(/:(high|max|xhigh)$/);
      }
    }

    // Security & runtime invariants that must not regress during reconfiguration.
    expect(Array.isArray(cfg?.disabledProviders)).toBe(true);
    expect(cfg.disabledProviders).toContain("openrouter");
    expect(cfg.enabledModels).toBeUndefined();
    expect(cfg?.task?.perCallModel).toBe("on");
    expect(cfg?.providers?.cacheRetention).toBe("long");
  });

  test("models.yml defines executor, fallback, and xhigh-capable architect entries", () => {
    const modelsCfg = parseYaml(MODELS_YML_PATH);
    const overrides = modelsCfg?.providers?.cliproxy?.modelOverrides ?? {};

    expect(overrides["fireworks/deepseek-v4.1-flash-ultrafast"]).toBeDefined();
    expect(overrides["deepseek/deepseek-v4.1-flash-ultrafast"]).toBeDefined();
    expect(overrides["stencil/deepseek/deepseek-v4.1-flash"]).toBeDefined();
    expect(overrides["gemini-ultra-omp/neon"]?.thinking?.efforts).toContain("xhigh");
    expect(overrides["agy/gemini-4-neon"]?.thinking?.efforts).toContain("xhigh");
    expect(overrides["claude-opus-5-6"]).toBeDefined();
  });
});

describe("pstack/models.md cross-file consistency", () => {
  test("every cliproxy selector in pstack/models.md matches a modelRoles grant and avoids executor pin", () => {
    const cfg = parseYaml(CONFIG_YML_PATH);
    const grantedBases = new Set(
      Object.values(cfg?.modelRoles ?? {})
        .filter((v): v is string => typeof v === "string" && v.startsWith("cliproxy/"))
        .map(stripEffortSuffix)
    );

    const raw = fs.readFileSync(PSTACK_MODELS_PATH, "utf8");
    const activeLines = raw
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));

    expect(activeLines.join("\n")).not.toContain("deepseek-v4.1-flash-ultrafast");

    const selectors = raw
      .split("\n")
      .filter((l) => l.trim() && !l.trim().startsWith("#"))
      .flatMap((l) => l.match(/cliproxy\/[A-Za-z0-9._/-]+:[a-z]+/g) ?? []);

    expect(selectors.length).toBeGreaterThan(0);
    for (const sel of selectors) {
      expect(grantedBases.has(stripEffortSuffix(sel))).toBe(true);
    }

    expect(activeLines.join("\n")).toContain("cliproxy/deepseek/deepseek-v4-pro:high");
    expect(activeLines.join("\n")).toContain("cliproxy/agy/gemini-4-hydrogen:xhigh");
  });
});

describe("neon-verifier-loop.ts executor high-reasoning & architect xhigh invariants", () => {
  test("records active_thinking=high and DeepSeek selected_model across fresh trace, gate FAIL, and gate PASS while running Neon at xhigh", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-low-oracle-"));
    const repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "oracle_test.txt"), "immutable\n", "utf8");

    const sentinelPath = path.join(repoDir, "done.flag");
    const fakeOmp = path.join(tmpDir, "fake-omp.sh");
    const argsLogPath = path.join(tmpDir, "omp-args.jsonl");
    const tracePath = path.join(tmpDir, "trace.json");
    const eventsPath = path.join(tmpDir, "rl", "events.jsonl");

    writeFakeOmp(fakeOmp, argsLogPath, { sentinelPath });

    try {
      await withIsolatedEnv(
        {
          OMP_BIN: fakeOmp,
          OMP_RL_EVENTS_PATH: eventsPath,
          JEV_ROUTER_STATE_FILE: tracePath,
          NEON_VERIFY_ENABLED: "1",
        },
        async () => {
          const h = createHarness();
          const ctx = h.makeCtx(repoDir, "oracle-trace-1");

          const archRes = await h.architectTool.execute(
            "tc-1",
            { mode: "plan_and_oracle", task: "Implement feature with oracle" },
            undefined,
            undefined,
            ctx
          );
          expect(archRes?.isError).not.toBe(true);

          // Verify exact child CLI invocation: Gemini 4 Neon at xhigh with recursion disabled.
          const calls = readNdjson(argsLogPath);
          expect(calls.length).toBe(1);
          expect(flagValue(calls[0].argv, "--model")).toBe(ARCHITECT_MODEL);
          expect(flagValue(calls[0].argv, "--thinking")).toBe("xhigh");
          expect(calls[0].neonVerifyEnabled).toBe("0");

          // Verify trace written after plan_and_oracle.
          const trace1 = readJson(tracePath);
          expect(trace1.active_model).toBe(EXECUTOR_MODEL);
          expect(trace1.active_thinking).toBe("high");
          expect(trace1.decisions.at(-1)?.prev_model).toBe(ARCHITECT_MODEL);
          expect(trace1.decisions.at(-1)?.selected_model).toBe(EXECUTOR_MODEL);

          // Gate FAIL before sentinel exists.
          const failStop = await h.sessionStop({}, ctx);
          expect(failStop?.decision).toBe("block");
          const trace2 = readJson(tracePath);
          expect(trace2.active_thinking).toBe("high");
          expect(trace2.decisions.at(-1)?.selected_model).toBe(EXECUTOR_MODEL);

          // Gate PASS after sentinel exists.
          fs.writeFileSync(sentinelPath, "ok\n", "utf8");
          const passStop = await h.sessionStop({}, ctx);
          expect(passStop).toBeUndefined();
          const trace3 = readJson(tracePath);
          expect(trace3.active_thinking).toBe("high");
          expect(trace3.decisions.at(-1)?.selected_model).toBe(EXECUTOR_MODEL);
        }
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("overwrites stale active_thinking=low in pre-existing trace and still honors DEEPSEEK_THINKING_LABEL override", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-low-trace-override-"));
    const repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "oracle_test.txt"), "immutable\n", "utf8");

    const sentinelPath = path.join(repoDir, "done.flag");
    const fakeOmp = path.join(tmpDir, "fake-omp.sh");
    const argsLogPath = path.join(tmpDir, "omp-args.jsonl");
    const tracePath = path.join(tmpDir, "trace.json");
    const eventsPath = path.join(tmpDir, "rl", "events.jsonl");

    writeFakeOmp(fakeOmp, argsLogPath, { sentinelPath });

    // Seed stale trace written before reconfiguration.
    fs.writeFileSync(
      tracePath,
      JSON.stringify({
        active_tier: "T1",
        active_model: EXECUTOR_MODEL,
        active_thinking: "low",
        last_turn_ts: 1,
        cached_context_tokens: 0,
        decisions: [],
      }),
      "utf8"
    );

    try {
      await withIsolatedEnv(
        {
          OMP_BIN: fakeOmp,
          OMP_RL_EVENTS_PATH: eventsPath,
          JEV_ROUTER_STATE_FILE: tracePath,
          NEON_VERIFY_ENABLED: "1",
        },
        async () => {
          const h = createHarness();
          const ctx = h.makeCtx(repoDir, "oracle-stale-1");
          await h.architectTool.execute(
            "tc-stale",
            { mode: "plan_and_oracle", task: "Check stale trace overwrite" },
            undefined,
            undefined,
            ctx
          );
          expect(readJson(tracePath).active_thinking).toBe("high");
        }
      );

      await withIsolatedEnv(
        {
          OMP_BIN: fakeOmp,
          OMP_RL_EVENTS_PATH: eventsPath,
          JEV_ROUTER_STATE_FILE: tracePath,
          DEEPSEEK_THINKING_LABEL: "medium",
          NEON_VERIFY_ENABLED: "1",
        },
        async () => {
          const h = createHarness();
          const ctx = h.makeCtx(repoDir, "oracle-override-1");
          await h.architectTool.execute(
            "tc-override",
            { mode: "plan_and_oracle", task: "Check env override" },
            undefined,
            undefined,
            ctx
          );
          expect(readJson(tracePath).active_thinking).toBe("medium");
        }
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("neon_architect falls back from gemini-ultra-omp/neon to agy/gemini-4-neon at the same xhigh effort", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-low-fallback-"));
    const repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "oracle_test.txt"), "immutable\n", "utf8");

    const fakeOmp = path.join(tmpDir, "fake-omp.sh");
    const argsLogPath = path.join(tmpDir, "omp-args.jsonl");
    const eventsPath = path.join(tmpDir, "rl", "events.jsonl");

    writeFakeOmp(fakeOmp, argsLogPath, {
      sentinelPath: path.join(repoDir, "done.flag"),
      failOnModelSubstring: "gemini-ultra-omp/neon",
    });

    try {
      await withIsolatedEnv(
        {
          OMP_BIN: fakeOmp,
          OMP_RL_EVENTS_PATH: eventsPath,
          NEON_VERIFY_ENABLED: "1",
        },
        async () => {
          const h = createHarness();
          const ctx = h.makeCtx(repoDir, "oracle-fb-1");
          const res = await h.architectTool.execute(
            "tc-fb",
            { mode: "plan_and_oracle", task: "Trigger fallback" },
            undefined,
            undefined,
            ctx
          );
          expect(res?.isError).not.toBe(true);

          const calls = readNdjson(argsLogPath);
          expect(calls.length).toBe(2);
          expect(flagValue(calls[0].argv, "--model")).toBe(ARCHITECT_MODEL);
          expect(flagValue(calls[0].argv, "--thinking")).toBe("xhigh");
          expect(flagValue(calls[1].argv, "--model")).toBe(ARCHITECT_FALLBACK_MODEL);
          expect(flagValue(calls[1].argv, "--thinking")).toBe("xhigh");

          const archEv = readNdjson(eventsPath).find((r) => r.type === "architect_run");
          expect(archEv?.used_fallback).toBe(true);
          expect(archEv?.effort).toBe("xhigh");
        }
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("before_agent_start protocol states high executor reasoning and xhigh architect with no :high pin", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-low-protocol-"));
    const eventsPath = path.join(tmpDir, "rl", "events.jsonl");

    try {
      await withIsolatedEnv(
        { OMP_RL_EVENTS_PATH: eventsPath, NEON_VERIFY_ENABLED: "1" },
        () => {
          const h = createHarness();
          const ctx = h.makeCtx(tmpDir, "oracle-proto-1");

          const res = h.beforeAgentStart(
            { reason: "prompt", prompt: "Implement config defaults for executor reasoning" },
            ctx
          );
          const content = String(res?.message?.content ?? "");
          expect(res?.message?.customType).toBe("neon-architect-protocol");
          expect(content).toContain("neon_architect");
          expect(content).toContain("Gemini 4 Neon");
          expect(content).toContain("DEEPSEEK EXECUTOR (high)");
          expect(content).toContain("you execute at high reasoning");
          expect(content).toMatch(/\bxhigh\b/i);
          expect(content).not.toMatch(/:high\b/i);
          expect(content).not.toMatch(/:max\b/i);

          h.runCommand("neon-verify", "status", ctx);
          expect(h.notifications.at(-1)?.message).toContain(`model=${ARCHITECT_MODEL}:xhigh`);
          expect(h.notifications.at(-1)?.message).toContain(`fallback ${ARCHITECT_FALLBACK_MODEL}`);
        }
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("tampered locked oracle file is still blocked on session_stop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-low-tamper-"));
    const repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const oracleFile = path.join(repoDir, "oracle_test.txt");
    fs.writeFileSync(oracleFile, "immutable\n", "utf8");

    const fakeOmp = path.join(tmpDir, "fake-omp.sh");
    const argsLogPath = path.join(tmpDir, "omp-args.jsonl");
    const eventsPath = path.join(tmpDir, "rl", "events.jsonl");

    writeFakeOmp(fakeOmp, argsLogPath, { sentinelPath: path.join(repoDir, "done.flag") });

    try {
      await withIsolatedEnv(
        {
          OMP_BIN: fakeOmp,
          OMP_RL_EVENTS_PATH: eventsPath,
          NEON_VERIFY_ENABLED: "1",
        },
        async () => {
          const h = createHarness();
          const ctx = h.makeCtx(repoDir, "oracle-tamper-1");
          await h.architectTool.execute(
            "tc-tamper",
            { mode: "plan_and_oracle", task: "Verify tamper protection" },
            undefined,
            undefined,
            ctx
          );

          // Simulate out-of-band bash/sed modification of locked oracle file.
          fs.writeFileSync(oracleFile, "weakened\n", "utf8");
          const stopRes = await h.sessionStop({}, ctx);
          expect(stopRes?.decision).toBe("block");

          const failEv = readNdjson(eventsPath).find((r) => r.type === "oracle_gate_fail");
          expect(failEv?.tampered_files).toBe(1);
        }
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("session launch flags hygiene", () => {
  test("zsh omp alias does not pin --model or --thinking high/max", () => {
    const aliases = fs.readFileSync(ALIASES_ZSH_PATH, "utf8");
    const ompLines = aliases
      .split("\n")
      .filter((l) => /^\s*alias\s+omp=/.test(l));

    expect(ompLines.length).toBeGreaterThan(0);
    for (const line of ompLines) {
      expect(line).not.toMatch(/--thinking\s+(high|max|xhigh)\b/);
      expect(line).not.toContain("--model");
    }
  });
});
