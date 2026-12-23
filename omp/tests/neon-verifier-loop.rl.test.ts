import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as extModule from "../agent/extensions/neon-verifier-loop.ts";

function readNdjson(filePath: string): any[] {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

describe("neon-verifier-loop RL events hook", () => {
  test("exports resolveRlEventsPath and appendRlEvent with env override and fail-safe writes", () => {
    const resolveFn = (extModule as any).resolveRlEventsPath;
    const appendFn = (extModule as any).appendRlEvent;
    expect(typeof resolveFn).toBe("function");
    expect(typeof appendFn).toBe("function");

    const defaultPath = resolveFn({});
    expect(defaultPath).toBe(path.join(os.homedir(), ".omp", "rl", "events.jsonl"));

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rl-ext-"));
    try {
      const customPath = path.join(tmpDir, "nested", "rl", "events.jsonl");
      expect(resolveFn({ OMP_RL_EVENTS_PATH: customPath })).toBe(customPath);

      appendFn(
        {
          type: "oracle_gate_pass",
          session_id: "sess-unit-1",
          cwd: tmpDir,
          model: "fireworks/deepseek-v4.1-flash-ultrafast",
          passed_checks: 2,
          failed_checks: 0,
          ok: true,
        },
        { eventsPath: customPath }
      );

      const rows = readNdjson(customPath);
      expect(rows.length).toBe(1);
      expect(rows[0].type).toBe("oracle_gate_pass");
      expect(rows[0].session_id).toBe("sess-unit-1");
      expect(typeof rows[0].ts).toBe("number");
      expect(rows[0].ts).toBeGreaterThan(0);

      // Fail-safe invariant: unwritable path (directory instead of file) must NEVER throw.
      expect(() =>
        appendFn(
          { type: "oracle_gate_fail", session_id: "sess-unit-2" },
          { eventsPath: tmpDir }
        )
      ).not.toThrow();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("appends architect_run (with fallback), oracle_edit_blocked, oracle_gate_fail, and oracle_gate_pass to OMP_RL_EVENTS_PATH", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rl-e2e-"));
    const eventsPath = path.join(tmpDir, "rl", "events.jsonl");
    const repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });

    const oracleFile = path.join(repoDir, "oracle_test.txt");
    fs.writeFileSync(oracleFile, "immutable oracle\n", "utf8");
    const sentinelFile = path.join(repoDir, "pass.flag");

    // Fake OMP binary that fails on the primary model (triggering fallback!) and
    // succeeds on the fallback model with a valid neon-oracle JSON block.
    const fakeOmp = path.join(tmpDir, "fake-omp.sh");
    const manifestJson = JSON.stringify({
      oracle_files: ["oracle_test.txt"],
      verify_commands: [`test -f ${sentinelFile}`],
      tla_used: false,
      summary: "Sentinel file must exist",
    });
    const fakeScript = [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      'model=""',
      'while [[ $# -gt 0 ]]; do',
      '  if [[ "$1" == "--model" ]]; then model="$2"; shift 2; else shift; fi',
      "done",
      'if [[ "$model" == *"gemini-ultra-omp/neon"* ]]; then',
      '  echo "simulated primary failure" >&2',
      "  exit 1",
      "fi",
      `cat <<'EOF'`,
      JSON.stringify({
        type: "session",
        id: "neon-conv-123",
      }),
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
    fs.writeFileSync(fakeOmp, fakeScript, { mode: 0o755 });

    const prevOmpBin = process.env.OMP_BIN;
    const prevEventsPath = process.env.OMP_RL_EVENTS_PATH;
    const prevEnabled = process.env.NEON_VERIFY_ENABLED;
    process.env.OMP_BIN = fakeOmp;
    process.env.OMP_RL_EVENTS_PATH = eventsPath;
    process.env.NEON_VERIFY_ENABLED = "1";

    try {
      const handlers = new Map<string, (ev: any, ctx: any) => any>();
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
        registerCommand() {},
      };

      extModule.default(fakePi as any);
      expect(architectTool).toBeTruthy();

      const ctx = {
        cwd: repoDir,
        sessionId: "live-sess-42",
        agent: { kind: "main" },
        ui: { notify() {} },
      };

      // 1. Run neon_architect -> primary fails -> fallback succeeds -> emits architect_run with used_fallback=true
      const archRes = await architectTool.execute(
        "tc-1",
        { mode: "plan_and_oracle", task: "Build deterministic RL loop" },
        undefined,
        undefined,
        ctx
      );
      expect(archRes?.isError).not.toBe(true);

      // 2. Attempt to edit locked oracle file -> blocked -> emits oracle_edit_blocked
      const toolCallHandler = handlers.get("tool_call")!;
      const blockRes = toolCallHandler(
        { toolName: "edit", input: { path: "oracle_test.txt" } },
        ctx
      );
      expect(blockRes?.block).toBe(true);

      // 3. session_stop before sentinelFile exists -> FAIL -> emits oracle_gate_fail
      const stopHandler = handlers.get("session_stop")!;
      const failStop = await stopHandler({}, ctx);
      expect(failStop?.decision).toBe("block");

      // 4. Create sentinelFile and run session_stop -> PASS -> emits oracle_gate_pass
      fs.writeFileSync(sentinelFile, "ok\n", "utf8");
      const passStop = await stopHandler({}, ctx);
      expect(passStop).toBeUndefined();

      const rows = readNdjson(eventsPath);
      const types = rows.map((r) => r.type);
      expect(types).toContain("architect_run");
      expect(types).toContain("oracle_edit_blocked");
      expect(types).toContain("oracle_gate_fail");
      expect(types).toContain("oracle_gate_pass");

      const archEv = rows.find((r) => r.type === "architect_run");
      expect(archEv.used_fallback).toBe(true);
      expect(archEv.ok).toBe(true);
      expect(String(archEv.model || "")).toContain("cliproxy/agy/gemini-4-neon");
      expect(String(archEv.model || "")).not.toContain("helium");

      const failEv = rows.find((r) => r.type === "oracle_gate_fail");
      expect(failEv.failed_checks).toBeGreaterThanOrEqual(1);
      expect(failEv.loop).toBe(1);

      const passEv = rows.find((r) => r.type === "oracle_gate_pass");
      expect(passEv.passed_checks).toBe(1);
      expect(passEv.failed_checks).toBe(0);
      expect(passEv.ok).toBe(true);
    } finally {
      if (prevOmpBin === undefined) delete process.env.OMP_BIN;
      else process.env.OMP_BIN = prevOmpBin;
      if (prevEventsPath === undefined) delete process.env.OMP_RL_EVENTS_PATH;
      else process.env.OMP_RL_EVENTS_PATH = prevEventsPath;
      if (prevEnabled === undefined) delete process.env.NEON_VERIFY_ENABLED;
      else process.env.NEON_VERIFY_ENABLED = prevEnabled;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

function createHarness() {
  const handlers = new Map<string, (ev: any, ctx: any) => any>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => any }>();
  let architectTool: any = null;
  const chainable = (): any => ({
    optional: () => chainable(),
    default: () => chainable(),
    describe: () => chainable(),
  });
  const notifications: { message: string; type: string }[] = [];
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
    handlers,
    commands,
    architectTool,
    beforeAgentStart: (ev: any, ctx: any) => handlers.get("before_agent_start")!(ev, ctx),
    toolCall: (ev: any, ctx: any) => handlers.get("tool_call")!(ev, ctx),
    toolResult: (ev: any, ctx: any) => handlers.get("tool_result")!(ev, ctx),
    messageEnd: (ev: any, ctx: any) => handlers.get("message_end")!(ev, ctx),
    sessionStart: (ev: any, ctx: any) => handlers.get("session_start")!(ev, ctx),
    sessionStop: (ev: any, ctx: any) => handlers.get("session_stop")!(ev, ctx),
    runCommand: (name: string, args: string, ctx: any) => commands.get(name)!.handler(args, ctx),
    notifications,
  };
}

describe("neon-verifier-loop loop guards", () => {
  test("blocks repeated identical calls, aborts after repeated blocks, and resets on a new prompt", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-loop-guard-"));
    const prevEnabled = process.env.NEON_VERIFY_ENABLED;
    process.env.NEON_VERIFY_ENABLED = "1";

    try {
      const h = createHarness();
      const ctx = {
        cwd: tmpDir,
        sessionId: "loop-guard-1",
        agent: { kind: "main" },
        hasUI: true,
        ui: { notify: (message: string, type = "info") => h.notifications.push({ message, type }) },
      };
      const call = { toolName: "bash", input: { command: "cat foo" } };

      h.beforeAgentStart({ reason: "prompt", prompt: "Inspect foo" }, ctx);
      for (let i = 0; i < 3; i++) {
        expect(h.toolCall(call, ctx)).toBeUndefined();
        h.toolResult({ ...call, content: [{ type: "text", text: "same output" }] }, ctx);
      }
      expect(h.toolCall(call, ctx)?.block).toBe(true);
      h.toolResult({ ...call, content: [{ type: "text", text: "same output" }] }, ctx);
      expect(h.toolCall(call, ctx)?.block).toBe(true);
      expect(h.notifications.some((n) => n.message.includes("repeated_no_progress"))).toBe(true);

      h.beforeAgentStart({ reason: "prompt", prompt: "Now do something else" }, ctx);
      expect(h.toolCall(call, ctx)).toBeUndefined();
    } finally {
      if (prevEnabled === undefined) delete process.env.NEON_VERIFY_ENABLED;
      else process.env.NEON_VERIFY_ENABLED = prevEnabled;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a successful edit clears repeat history, while polling and subagents are exempt", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-loop-edit-"));
    const prevEnabled = process.env.NEON_VERIFY_ENABLED;
    process.env.NEON_VERIFY_ENABLED = "1";

    try {
      const h = createHarness();
      const ctx = {
        cwd: tmpDir,
        sessionId: "loop-guard-2",
        agent: { kind: "main" },
        ui: { notify() {} },
      };
      const subCtx = { ...ctx, agent: { kind: "subagent" } };
      const call = { toolName: "read", input: { path: "foo.ts" } };

      h.beforeAgentStart({ reason: "prompt", prompt: "Inspect foo" }, ctx);
      for (let i = 0; i < 3; i++) {
        expect(h.toolCall(call, ctx)).toBeUndefined();
        h.toolResult({ ...call, content: [{ type: "text", text: "same" }] }, ctx);
      }
      expect(h.toolCall(call, ctx)?.block).toBe(true);

      h.toolResult({ toolName: "edit", input: { path: "foo.ts" }, content: [] }, ctx);
      expect(h.toolCall(call, ctx)).toBeUndefined();

      // Subagent repeated calls are ignored by the main guard.
      for (let i = 0; i < 5; i++) {
        expect(h.toolCall(call, subCtx)).toBeUndefined();
      }
      // Polling proc:// is exempt.
      const poll = { toolName: "read", input: { path: "proc://abc" } };
      for (let i = 0; i < 5; i++) {
        expect(h.toolCall(poll, ctx)).toBeUndefined();
        h.toolResult({ ...poll, content: [{ type: "text", text: "running" }] }, ctx);
      }
    } finally {
      if (prevEnabled === undefined) delete process.env.NEON_VERIFY_ENABLED;
      else process.env.NEON_VERIFY_ENABLED = prevEnabled;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("caps neon_architect calls per prompt and keeps the gate unlocked after a failure", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-architect-cap-"));
    const eventsPath = path.join(tmpDir, "rl", "events.jsonl");
    const fakeOmp = path.join(tmpDir, "fake-omp-fail.sh");
    fs.writeFileSync(fakeOmp, "#!/usr/bin/env bash\necho 'upstream 503' >&2\nexit 1\n", {
      mode: 0o755,
    });
    const prevOmpBin = process.env.OMP_BIN;
    const prevEventsPath = process.env.OMP_RL_EVENTS_PATH;
    const prevEnabled = process.env.NEON_VERIFY_ENABLED;
    const prevMax = process.env.NEON_MAX_ARCHITECT_CALLS;
    process.env.OMP_BIN = fakeOmp;
    process.env.OMP_RL_EVENTS_PATH = eventsPath;
    process.env.NEON_VERIFY_ENABLED = "1";
    process.env.NEON_MAX_ARCHITECT_CALLS = "2";

    try {
      const h = createHarness();
      const ctx = {
        cwd: tmpDir,
        sessionId: "architect-cap-1",
        agent: { kind: "main" },
        ui: { notify() {} },
      };
      h.beforeAgentStart({ reason: "prompt", prompt: "Fix race condition in ledger.go" }, ctx);

      const first = await h.architectTool.execute(
        "tc-cap-1",
        { mode: "plan_and_oracle", task: "Fix race condition in ledger.go" },
        undefined,
        undefined,
        ctx
      );
      expect(first?.isError).toBe(true);
      expect(h.toolCall({ toolName: "bash", input: { command: "ls" } }, ctx)).toBeUndefined();

      const second = await h.architectTool.execute(
        "tc-cap-2",
        { mode: "unblock", task: "Try again" },
        undefined,
        undefined,
        ctx
      );
      expect(second?.isError).toBe(true);

      const third = await h.architectTool.execute(
        "tc-cap-3",
        { mode: "unblock", task: "Try again" },
        undefined,
        undefined,
        ctx
      );
      expect(third?.isError).toBe(true);
      expect(String(third?.content?.[0]?.text || "")).toContain("Architect limit (2)");
      expect(readNdjson(eventsPath).some((r) => r.type === "loop_guard_block")).toBe(true);

      h.beforeAgentStart({ reason: "prompt", prompt: "Fix another bug in ledger.go" }, ctx);
      const fresh = await h.architectTool.execute(
        "tc-cap-4",
        { mode: "plan_and_oracle", task: "Fresh prompt" },
        undefined,
        undefined,
        ctx
      );
      expect(fresh?.isError).toBe(true);
      expect(String(fresh?.content?.[0]?.text || "")).not.toContain("Architect limit");
    } finally {
      if (prevOmpBin === undefined) delete process.env.OMP_BIN;
      else process.env.OMP_BIN = prevOmpBin;
      if (prevEventsPath === undefined) delete process.env.OMP_RL_EVENTS_PATH;
      else process.env.OMP_RL_EVENTS_PATH = prevEventsPath;
      if (prevEnabled === undefined) delete process.env.NEON_VERIFY_ENABLED;
      else process.env.NEON_VERIFY_ENABLED = prevEnabled;
      if (prevMax === undefined) delete process.env.NEON_MAX_ARCHITECT_CALLS;
      else process.env.NEON_MAX_ARCHITECT_CALLS = prevMax;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("hard request budget aborts the run and a new prompt resets it", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-request-budget-"));
    const eventsPath = path.join(tmpDir, "rl", "events.jsonl");
    const prevEnabled = process.env.NEON_VERIFY_ENABLED;
    const prevEvents = process.env.OMP_RL_EVENTS_PATH;
    const prevHard = process.env.NEON_LOOP_HARD_REQUESTS;
    const prevSoft = process.env.NEON_LOOP_SOFT_REQUESTS;
    process.env.NEON_VERIFY_ENABLED = "1";
    process.env.OMP_RL_EVENTS_PATH = eventsPath;
    process.env.NEON_LOOP_SOFT_REQUESTS = "2";
    process.env.NEON_LOOP_HARD_REQUESTS = "3";

    try {
      const h = createHarness();
      let aborted = 0;
      const ctx = {
        cwd: tmpDir,
        sessionId: "budget-sess-1",
        agent: { kind: "main" },
        ui: { notify() {} },
        abort: () => {
          aborted++;
        },
      };
      h.beforeAgentStart({ reason: "prompt", prompt: "Inspect things" }, ctx);
      for (let i = 0; i < 3; i++) {
        h.messageEnd({ message: { role: "assistant", usage: {} } }, ctx);
      }
      expect(aborted).toBe(1);
      expect(readNdjson(eventsPath).some((r) => r.type === "loop_guard_trip")).toBe(true);

      h.beforeAgentStart({ reason: "prompt", prompt: "Inspect other things" }, ctx);
      h.messageEnd({ message: { role: "assistant", usage: {} } }, ctx);
      expect(aborted).toBe(1);
      expect(h.toolCall({ toolName: "bash", input: { command: "ls" } }, ctx)).toBeUndefined();
    } finally {
      if (prevEnabled === undefined) delete process.env.NEON_VERIFY_ENABLED;
      else process.env.NEON_VERIFY_ENABLED = prevEnabled;
      if (prevEvents === undefined) delete process.env.OMP_RL_EVENTS_PATH;
      else process.env.OMP_RL_EVENTS_PATH = prevEvents;
      if (prevHard === undefined) delete process.env.NEON_LOOP_HARD_REQUESTS;
      else process.env.NEON_LOOP_HARD_REQUESTS = prevHard;
      if (prevSoft === undefined) delete process.env.NEON_LOOP_SOFT_REQUESTS;
      else process.env.NEON_LOOP_SOFT_REQUESTS = prevSoft;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("neon-verifier-loop pre-architect hard gate", () => {
  test("blocks edit, bash, eval, and task before neon_architect while allowing read-only tools", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-prearch-gate-"));
    const eventsPath = path.join(tmpDir, "rl", "events.jsonl");
    const prevEventsPath = process.env.OMP_RL_EVENTS_PATH;
    const prevEnabled = process.env.NEON_VERIFY_ENABLED;
    process.env.OMP_RL_EVENTS_PATH = eventsPath;
    process.env.NEON_VERIFY_ENABLED = "1";

    try {
      const h = createHarness();
      const ctx = {
        cwd: tmpDir,
        sessionId: "gate-sess-1",
        agent: { kind: "main" },
        ui: { notify() {} },
      };

      const startRes = h.beforeAgentStart(
        { reason: "prompt", prompt: "Implement rate limiting in server/auth.go" },
        ctx
      );
      expect(startRes?.message?.customType).toBe("neon-architect-protocol");

      // All mutating, shell, eval, and subagent-spawning tools must be blocked pre-architect.
      const blockedCases = [
        { toolName: "edit", input: { path: "server/auth.go" } },
        { toolName: "write", input: { path: "server/new.go" } },
        { toolName: "ast_edit", input: { path: "server/auth.go" } },
        { toolName: "apply_patch", input: { patch: "*** Update File: server/auth.go\n" } },
        { toolName: "delete", input: { path: "server/old.go" } },
        { toolName: "bash", input: { command: "sed -i 's/a/b/' server/auth.go" } },
        { toolName: "bash", input: { command: "git status" } },
        { toolName: "Bash", input: { command: "ls -la" } },
        { toolName: "eval", input: { code: "fs.writeFileSync('x', 'y')" } },
        { toolName: "task", input: { prompt: "investigate repo and edit files" } },
      ];

      for (const tc of blockedCases) {
        const res = h.toolCall(tc, ctx);
        expect(res?.block).toBe(true);
        expect(String(res?.reason || "")).toContain("neon_architect");
      }

      // Read-only tools and neon_architect itself must remain allowed.
      const allowedTools = [
        "read",
        "grep",
        "glob",
        "todo",
        "todo_write",
        "web_search",
        "ask",
        "neon_architect",
      ];
      for (const toolName of allowedTools) {
        const res = h.toolCall({ toolName, input: {} }, ctx);
        expect(res).toBeUndefined();
      }

      const rows = readNdjson(eventsPath).filter((r) => r.type === "architect_skipped_blocked");
      expect(rows.length).toBe(blockedCases.length);
    } finally {
      if (prevEventsPath === undefined) delete process.env.OMP_RL_EVENTS_PATH;
      else process.env.OMP_RL_EVENTS_PATH = prevEventsPath;
      if (prevEnabled === undefined) delete process.env.NEON_VERIFY_ENABLED;
      else process.env.NEON_VERIFY_ENABLED = prevEnabled;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("NEON_ARCHITECT=0 drops the architect tool and gate but keeps the loop guard", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-architect-off-"));
    const keys = ["OMP_RL_EVENTS_PATH", "NEON_VERIFY_ENABLED", "NEON_ARCHITECT"] as const;
    const prev = keys.map((k) => process.env[k]);
    process.env.OMP_RL_EVENTS_PATH = path.join(tmpDir, "events.jsonl");
    process.env.NEON_VERIFY_ENABLED = "1";
    process.env.NEON_ARCHITECT = "0";

    try {
      const h = createHarness();
      const ctx = {
        cwd: tmpDir,
        sessionId: "architect-off",
        agent: { kind: "main" },
        model: { id: "deepseek/deepseek-v4.1-flash-ultrafast" },
        ui: { notify() {} },
      };
      const call = { toolName: "bash", input: { command: "cat foo" } };

      expect(h.architectTool).toBeFalsy();
      expect(h.beforeAgentStart({ reason: "prompt", prompt: "Implement rate limiting in server/auth.go" }, ctx)).toBeUndefined();
      for (let i = 0; i < 3; i++) {
        expect(h.toolCall(call, ctx)).toBeUndefined();
        h.toolResult({ ...call, content: [{ type: "text", text: "same output" }] }, ctx);
      }
      expect(h.toolCall(call, ctx)?.block).toBe(true);
    } finally {
      keys.forEach((k, i) => {
        if (prev[i] === undefined) delete process.env[k];
        else process.env[k] = prev[i];
      });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("frontier main models skip the architect gate while a DeepSeek main model keeps it", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-frontier-gate-"));
    const prevEventsPath = process.env.OMP_RL_EVENTS_PATH;
    const prevEnabled = process.env.NEON_VERIFY_ENABLED;
    process.env.OMP_RL_EVENTS_PATH = path.join(tmpDir, "events.jsonl");
    process.env.NEON_VERIFY_ENABLED = "1";

    try {
      const h = createHarness();
      const start = (id: string) => {
        const ctx = { cwd: tmpDir, sessionId: "frontier-1", agent: { kind: "main" }, model: { id }, ui: { notify() {} } };
        const res = h.beforeAgentStart(
          { reason: "prompt", prompt: "Implement rate limiting in server/auth.go" },
          ctx
        );
        const blocked = h.toolCall({ toolName: "task", input: { prompt: "do it" } }, ctx)?.block === true;
        return { type: res?.message?.customType, blocked };
      };

      for (const id of ["gemini-ultra-omp/neon", "agy/gemini-4-neon", "claude-opus-5-6"]) {
        expect(start(id)).toEqual({ type: "frontier-orchestrator", blocked: false });
      }
      expect(start("fireworks/deepseek-v4.1-flash-ultrafast")).toEqual({
        type: "neon-architect-protocol",
        blocked: true,
      });
    } finally {
      if (prevEventsPath === undefined) delete process.env.OMP_RL_EVENTS_PATH;
      else process.env.OMP_RL_EVENTS_PATH = prevEventsPath;
      if (prevEnabled === undefined) delete process.env.NEON_VERIFY_ENABLED;
      else process.env.NEON_VERIFY_ENABLED = prevEnabled;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("does not deadlock when neon_architect fails on both primary and fallback models", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-prearch-err-"));
    const eventsPath = path.join(tmpDir, "rl", "events.jsonl");
    const fakeOmp = path.join(tmpDir, "fake-omp-fail.sh");
    fs.writeFileSync(fakeOmp, "#!/usr/bin/env bash\necho 'upstream 503' >&2\nexit 1\n", {
      mode: 0o755,
    });

    const prevOmpBin = process.env.OMP_BIN;
    const prevEventsPath = process.env.OMP_RL_EVENTS_PATH;
    const prevEnabled = process.env.NEON_VERIFY_ENABLED;
    process.env.OMP_BIN = fakeOmp;
    process.env.OMP_RL_EVENTS_PATH = eventsPath;
    process.env.NEON_VERIFY_ENABLED = "1";

    try {
      const h = createHarness();
      const ctx = {
        cwd: tmpDir,
        sessionId: "gate-sess-err",
        agent: { kind: "main" },
        ui: { notify() {} },
      };

      h.beforeAgentStart(
        { reason: "prompt", prompt: "Fix race condition in ledger.go" },
        ctx
      );

      // Blocked before neon_architect is called
      expect(h.toolCall({ toolName: "bash", input: { command: "go test ./..." } }, ctx)?.block).toBe(true);
      expect(h.toolCall({ toolName: "eval", input: { code: "1+1" } }, ctx)?.block).toBe(true);
      expect(h.toolCall({ toolName: "task", input: { prompt: "check" } }, ctx)?.block).toBe(true);

      // Call neon_architect -> fails on both primary and fallback
      const archRes = await h.architectTool.execute(
        "tc-err-1",
        { mode: "plan_and_oracle", task: "Fix race condition in ledger.go" },
        undefined,
        undefined,
        ctx
      );
      expect(archRes?.isError).toBe(true);

      // Must NOT deadlock: bash, eval, task, and edit are now unblocked
      expect(h.toolCall({ toolName: "bash", input: { command: "go test ./..." } }, ctx)).toBeUndefined();
      expect(h.toolCall({ toolName: "eval", input: { code: "1+1" } }, ctx)).toBeUndefined();
      expect(h.toolCall({ toolName: "task", input: { prompt: "check" } }, ctx)).toBeUndefined();
      expect(h.toolCall({ toolName: "edit", input: { path: "ledger.go" } }, ctx)).toBeUndefined();
    } finally {
      if (prevOmpBin === undefined) delete process.env.OMP_BIN;
      else process.env.OMP_BIN = prevOmpBin;
      if (prevEventsPath === undefined) delete process.env.OMP_RL_EVENTS_PATH;
      else process.env.OMP_RL_EVENTS_PATH = prevEventsPath;
      if (prevEnabled === undefined) delete process.env.NEON_VERIFY_ENABLED;
      else process.env.NEON_VERIFY_ENABLED = prevEnabled;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("flags do not leak across prompts and async/revive wakes preserve gate and oracle lock state", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-prearch-lifecycle-"));
    const eventsPath = path.join(tmpDir, "rl", "events.jsonl");
    const repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "oracle_test.txt"), "locked\n", "utf8");

    const fakeOmp = path.join(tmpDir, "fake-omp-ok.sh");
    const manifestJson = JSON.stringify({
      oracle_files: ["oracle_test.txt"],
      verify_commands: ["true"],
      tla_used: false,
      summary: "Lock oracle_test.txt",
    });
    fs.writeFileSync(
      fakeOmp,
      [
        "#!/usr/bin/env bash",
        "cat <<'EOF'",
        JSON.stringify({ type: "session", id: "neon-life-1" }),
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "```neon-oracle\n" + manifestJson + "\n```" }],
          },
        }),
        "EOF",
      ].join("\n"),
      { mode: 0o755 }
    );

    const prevOmpBin = process.env.OMP_BIN;
    const prevEventsPath = process.env.OMP_RL_EVENTS_PATH;
    const prevEnabled = process.env.NEON_VERIFY_ENABLED;
    process.env.OMP_BIN = fakeOmp;
    process.env.OMP_RL_EVENTS_PATH = eventsPath;
    process.env.NEON_VERIFY_ENABLED = "1";

    try {
      const h = createHarness();
      const ctx = {
        cwd: repoDir,
        sessionId: "gate-sess-life",
        agent: { kind: "main" },
        ui: { notify() {} },
      };

      // 1. Non-trivial prompt activates gate
      h.beforeAgentStart(
        { reason: "prompt", prompt: "Refactor payment handler in pay.go" },
        ctx
      );
      expect(h.toolCall({ toolName: "bash", input: { command: "ls" } }, ctx)?.block).toBe(true);

      // 2. Async/revive wake BEFORE architect must NOT clear architectRequiredThisPrompt
      h.beforeAgentStart({ reason: "async", prompt: "background task complete" }, ctx);
      h.beforeAgentStart({ reason: "revive", prompt: "session resumed" }, ctx);
      expect(h.toolCall({ toolName: "bash", input: { command: "ls" } }, ctx)?.block).toBe(true);

      // 3. Call neon_architect -> unblocks bash/task/eval, locks oracle_test.txt
      const archRes = await h.architectTool.execute(
        "tc-life-1",
        { mode: "plan_and_oracle", task: "Refactor payment handler in pay.go" },
        undefined,
        undefined,
        ctx
      );
      expect(archRes?.isError).not.toBe(true);
      expect(h.toolCall({ toolName: "bash", input: { command: "ls" } }, ctx)).toBeUndefined();
      expect(h.toolCall({ toolName: "edit", input: { path: "oracle_test.txt" } }, ctx)?.block).toBe(true);

      // 4. Async/revive wake AFTER architect must NOT re-block bash or clear oracle lock
      h.beforeAgentStart({ reason: "revive", prompt: "async wake" }, ctx);
      expect(h.toolCall({ toolName: "bash", input: { command: "ls" } }, ctx)).toBeUndefined();
      expect(h.toolCall({ toolName: "edit", input: { path: "oracle_test.txt" } }, ctx)?.block).toBe(true);

      // 5. Fresh read-only prompt clears gate flags AND previous oracle lock (no leakage)
      const qRes = h.beforeAgentStart(
        { reason: "prompt", prompt: "What does pay.go do?" },
        ctx
      );
      expect(qRes).toBeUndefined();
      expect(h.toolCall({ toolName: "bash", input: { command: "ls" } }, ctx)).toBeUndefined();
      expect(h.toolCall({ toolName: "eval", input: { code: "1" } }, ctx)).toBeUndefined();
      expect(h.toolCall({ toolName: "task", input: { prompt: "hi" } }, ctx)).toBeUndefined();
      expect(h.toolCall({ toolName: "edit", input: { path: "oracle_test.txt" } }, ctx)).toBeUndefined();
    } finally {
      if (prevOmpBin === undefined) delete process.env.OMP_BIN;
      else process.env.OMP_BIN = prevOmpBin;
      if (prevEventsPath === undefined) delete process.env.OMP_RL_EVENTS_PATH;
      else process.env.OMP_RL_EVENTS_PATH = prevEventsPath;
      if (prevEnabled === undefined) delete process.env.NEON_VERIFY_ENABLED;
      else process.env.NEON_VERIFY_ENABLED = prevEnabled;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("ignores subagent tool_call events and releases pre-architect gate on /neon-verify unlock", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-prearch-sub-"));
    const prevEnabled = process.env.NEON_VERIFY_ENABLED;
    process.env.NEON_VERIFY_ENABLED = "1";

    try {
      const h = createHarness();
      const mainCtx = {
        cwd: tmpDir,
        sessionId: "gate-sess-sub",
        agent: { kind: "main" },
        ui: { notify() {} },
      };
      const subCtx = {
        cwd: tmpDir,
        sessionId: "gate-sess-sub",
        agent: { kind: "subagent" },
        ui: { notify() {} },
      };

      h.beforeAgentStart(
        { reason: "prompt", prompt: "Add retry logic to worker.go" },
        mainCtx
      );

      // Main agent is blocked
      expect(h.toolCall({ toolName: "bash", input: { command: "ls" } }, mainCtx)?.block).toBe(true);
      // Subagent context is ignored by main's hook
      expect(h.toolCall({ toolName: "bash", input: { command: "ls" } }, subCtx)).toBeUndefined();
      expect(h.toolCall({ toolName: "edit", input: { path: "worker.go" } }, subCtx)).toBeUndefined();

      // /neon-verify unlock must also release the pre-architect gate
      h.runCommand("neon-verify", "unlock", mainCtx);
      expect(h.toolCall({ toolName: "bash", input: { command: "ls" } }, mainCtx)).toBeUndefined();
      expect(h.toolCall({ toolName: "edit", input: { path: "worker.go" } }, mainCtx)).toBeUndefined();
    } finally {
      if (prevEnabled === undefined) delete process.env.NEON_VERIFY_ENABLED;
      else process.env.NEON_VERIFY_ENABLED = prevEnabled;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("neon-verifier-loop prompt triage", () => {
  const classify = extModule.classifyPromptTier;

  test("T0: slash commands, read-only questions, and tiny prompts skip the gate", () => {
    expect(classify("/plan do the thing").tier).toBe("T0");
    expect(classify("/neon-verify status").tier).toBe("T0");
    expect(classify("What does pay.go do?").tier).toBe("T0");
    expect(classify("how does the scheduler work").tier).toBe("T0");
    expect(classify("hi").tier).toBe("T0");
  });

  test("T1: light single-target actions get an advisory hint, not a hard block", () => {
    const rename = classify("rename the foo helper to bar");
    expect(rename.tier).toBe("T1");
    expect(rename.reasons).toContain("light_action");

    const addFlag = classify("add a --verbose flag to the CLI");
    expect(addFlag.tier).toBe("T1");

    const ambiguous = classify("please handle the remaining items over there");
    expect(ambiguous.tier).toBe("T1");
  });

  test("T2: heavy actions, bug reports, stateful domains, multi-file, and long prompts hard-gate", () => {
    expect(classify("Implement rate limiting in server/auth.go").tier).toBe("T2");
    expect(classify("fix the crash in scheduler.go").tier).toBe("T2");
    expect(classify("the checkout is double-charging users").tier).toBe("T2");
    expect(classify("add a retry queue worker for the payment ledger").tier).toBe("T2");

    const multiFile = classify("wire the handler in server/auth.go and client/auth.ts");
    expect(multiFile.tier).toBe("T2");
    expect(multiFile.reasons).toContain("multi_file");

    const long = classify("update the docs " + "x".repeat(260));
    expect(long.tier).toBe("T2");
    expect(long.reasons).toContain("long_prompt");
  });

  test("classifier avoids false T2 escalations on common homographs, prose slashes, and pasted copy", () => {
    // Dead regex fix: concurrent/idempotent must match stateful hint.
    expect(classify("Make the concurrent upload path idempotent").tier).toBe("T2");
    expect(classify("Make the concurrent upload path idempotent").reasons).toContain("stateful_hint");

    // Bare `fix` on a trivial single-target edit stays T1.
    expect(classify("Fix typo in README.md").tier).toBe("T1");
    expect(classify("Fix button padding in Header.tsx").tier).toBe("T1");

    // Prose slash pairs, framework names, and repeated single-file mentions are not multi-file.
    expect(classify("Update the UI/UX copy for yes/no buttons").tier).toBe("T1");
    expect(classify("Update the Node.js and Next.js versions in README.md").tier).toBe("T1");
    const repeated = classify("Rename foo to bar in src/utils.ts (only edit src/utils.ts)");
    expect(repeated.reasons).not.toContain("multi_file");

    // Homographs and chit-chat do not trigger bug/stateful signals.
    expect(classify("Update package-lock.json").tier).toBe("T1");
    expect(classify("Add a lock icon to the header").tier).toBe("T1");
    expect(classify("Change the color of the split button").tier).toBe("T1");
    expect(classify("Update the CSS color token in theme.css").tier).toBe("T1");
    expect(classify("Thanks, I can't believe how clean that was!").tier).not.toBe("T2");
    expect(classify("Update the error string to 'Cannot find file'").tier).toBe("T1");

    // Pasted replacement copy in a single-target edit is not a long prompt.
    const pasted = `Update the welcome banner in Hero.tsx to: "${"lorem ipsum ".repeat(30)}"`;
    expect(classify(pasted).reasons).not.toContain("long_prompt");
    expect(classify(pasted).tier).toBe("T1");

    // Polite prefixes still read as questions.
    expect(classify("Please explain how the scheduler works").tier).toBe("T0");
    expect(classify("Hey, what does pay.go do?").tier).toBe("T0");

    // Advisory/opinion questions mentioning stateful words stay T0 (no edit requested).
    expect(classify("Do you think it would be better to use workers here.").tier).toBe("T0");
    expect(classify("Should we use a queue for the retry workers?").tier).toBe("T0");
    expect(classify("Would it be better to keep payments synchronous").tier).toBe("T0");
    const advice = classify("Any thoughts on using retry workers for payments");
    expect(advice.tier).toBe("T0");
    expect(advice.reasons).toContain("advisory_question");
    // But an actual action still escalates even with advisory phrasing.
    expect(classify("Do you think we should refactor the payment ledger").tier).toBe("T2");
  });

  test("oracle candidate detection includes *.tla.ts outside specs/", () => {
    const isCandidate = (extModule as any).isOracleCandidatePath;
    expect(typeof isCandidate).toBe("function");
    expect(isCandidate("specs/PasskeyHandoff.tla.ts")).toBe(true);
    expect(isCandidate("pkg/ledger/Handoff.tla.ts")).toBe(true);
    expect(isCandidate("pkg/ledger/Handoff.tla")).toBe(true);
    expect(isCandidate("pkg/ledger/Handoff.cfg")).toBe(true);
    expect(isCandidate("pkg/ledger/handoff.go")).toBe(false);
  });

  test("coach hints are bounded, repo-scoped, and tolerant of missing/malformed files", () => {
    const loadHints = (extModule as any).loadCoachHints;
    expect(typeof loadHints).toBe("function");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-coach-hints-"));
    try {
      expect(loadHints(tmpDir, { hintsPath: path.join(tmpDir, "missing.json") })).toEqual([]);

      const hintsPath = path.join(tmpDir, "coach-hints.json");
      fs.writeFileSync(hintsPath, "{not json", "utf8");
      expect(loadHints(tmpDir, { hintsPath })).toEqual([]);

      const many = Array.from({ length: 20 }, (_, i) => `Global lesson ${i} ` + "x".repeat(300));
      fs.writeFileSync(
        hintsPath,
        JSON.stringify({
          global: many,
          repos: {
            [tmpDir]: ["Repo lesson: keep the oracle test focused on the handoff invariant"],
            "/some/other/repo": ["Should not leak"],
          },
        }),
        "utf8"
      );
      const hints = loadHints(tmpDir, { hintsPath });
      expect(hints.length).toBeLessThanOrEqual(8);
      expect(hints.join(" ").length).toBeLessThanOrEqual(1024);
      expect(hints.join(" ")).not.toContain("Should not leak");
      expect(hints.some((h: string) => h.includes("Repo lesson"))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("reflect proposal summarizes events and never writes files", () => {
    const buildProposal = (extModule as any).buildReflectProposal;
    expect(typeof buildProposal).toBe("function");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-reflect-"));
    try {
      const eventsPath = path.join(tmpDir, "events.jsonl");
      fs.writeFileSync(
        eventsPath,
        [
          JSON.stringify({ type: "prompt_triaged", tier: "T2" }),
          JSON.stringify({ type: "oracle_gate_fail" }),
          JSON.stringify({ type: "oracle_edit_blocked" }),
        ].join("\n") + "\n",
        "utf8"
      );
      const before = fs.readFileSync(eventsPath, "utf8");
      const proposal = buildProposal(eventsPath, { brief: "Avg reward: +0.4" });
      expect(proposal).toContain("oracle_gate_fail=1");
      expect(proposal).toContain("Proposed edits for your approval");
      expect(proposal).toContain("Nothing was written");
      expect(fs.readFileSync(eventsPath, "utf8")).toBe(before);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("empty prompt resets tier and gate state instead of leaking the previous prompt", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tier-empty-"));
    const prevEnabled = process.env.NEON_VERIFY_ENABLED;
    process.env.NEON_VERIFY_ENABLED = "1";

    try {
      const h = createHarness();
      const ctx = {
        cwd: tmpDir,
        sessionId: "tier-empty-sess",
        agent: { kind: "main" },
        ui: { notify() {} },
      };

      h.beforeAgentStart(
        { reason: "prompt", prompt: "Implement rate limiting in server/auth.go" },
        ctx
      );
      expect(h.toolCall({ toolName: "edit", input: { path: "server/auth.go" } }, ctx)?.block).toBe(true);

      // Attachment-only prompt (empty text) must clear the T2 gate.
      h.beforeAgentStart({ reason: "prompt", prompt: "" }, ctx);
      expect(h.toolCall({ toolName: "edit", input: { path: "server/auth.go" } }, ctx)).toBeUndefined();
    } finally {
      if (prevEnabled === undefined) delete process.env.NEON_VERIFY_ENABLED;
      else process.env.NEON_VERIFY_ENABLED = prevEnabled;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("T1 hint leaves tools unblocked while T2 blocks until neon_architect", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tier-gate-"));
    const prevEnabled = process.env.NEON_VERIFY_ENABLED;
    process.env.NEON_VERIFY_ENABLED = "1";

    try {
      const h = createHarness();
      const ctx = {
        cwd: tmpDir,
        sessionId: "tier-sess-1",
        agent: { kind: "main" },
        ui: { notify() {} },
      };

      const hintRes = h.beforeAgentStart(
        { reason: "prompt", prompt: "rename the foo helper to bar" },
        ctx
      );
      expect(hintRes?.message?.customType).toBe("neon-architect-hint");
      expect(h.toolCall({ toolName: "edit", input: { path: "foo.ts" } }, ctx)).toBeUndefined();

      const gateRes = h.beforeAgentStart(
        { reason: "prompt", prompt: "Implement rate limiting in server/auth.go" },
        ctx
      );
      expect(gateRes?.message?.customType).toBe("neon-architect-protocol");
      expect(h.toolCall({ toolName: "edit", input: { path: "server/auth.go" } }, ctx)?.block).toBe(true);
    } finally {
      if (prevEnabled === undefined) delete process.env.NEON_VERIFY_ENABLED;
      else process.env.NEON_VERIFY_ENABLED = prevEnabled;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("before_agent_start emits prompt_triaged and coach hints are injected only into Neon's prompt", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-coach-e2e-"));
    const eventsPath = path.join(tmpDir, "rl", "events.jsonl");
    const hintsPath = path.join(tmpDir, "coach-hints.json");
    const promptOut = path.join(tmpDir, "architect-prompt.txt");
    fs.writeFileSync(
      hintsPath,
      JSON.stringify({ global: ["Use the real failing test as the oracle."], repos: { [tmpDir]: ["Check handoff lock order."] } }),
      "utf8"
    );
    const manifestJson = JSON.stringify({
      oracle_files: ["oracle.tla.ts"],
      verify_commands: ["true"],
      tla_used: true,
      summary: "tla.ts oracle",
    });
    const fakeOmp = path.join(tmpDir, "fake-omp-coach.sh");
    fs.writeFileSync(
      fakeOmp,
      [
        "#!/usr/bin/env bash",
        `printf '%s\\n' "$@" > "${promptOut}"`,
        "cat <<'EOF'",
        JSON.stringify({ type: "session", id: "neon-coach-1" }),
        JSON.stringify({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "Plan.\n```neon-oracle\n" + manifestJson + "\n```" }] },
        }),
        "EOF",
      ].join("\n"),
      { mode: 0o755 }
    );

    const prevOmpBin = process.env.OMP_BIN;
    const prevEventsPath = process.env.OMP_RL_EVENTS_PATH;
    const prevHintsPath = process.env.OMP_RL_COACH_HINTS_PATH;
    const prevEnabled = process.env.NEON_VERIFY_ENABLED;
    process.env.OMP_BIN = fakeOmp;
    process.env.OMP_RL_EVENTS_PATH = eventsPath;
    process.env.OMP_RL_COACH_HINTS_PATH = hintsPath;
    process.env.NEON_VERIFY_ENABLED = "1";

    try {
      const h = createHarness();
      const ctx = {
        cwd: tmpDir,
        sessionId: "coach-sess-1",
        agent: { kind: "main" },
        ui: { notify() {} },
      };

      const res = h.beforeAgentStart(
        { reason: "prompt", prompt: "Implement rate limiting in server/auth.go" },
        ctx
      );
      expect(res?.message?.content).not.toContain("Use the real failing test as the oracle.");

      const triaged = readNdjson(eventsPath).filter((r) => r.type === "prompt_triaged");
      expect(triaged.length).toBe(1);
      expect(triaged[0].tier).toBe("T2");
      expect(Array.isArray(triaged[0].reasons)).toBe(true);

      // Lock .tla.ts oracle file via manifest even outside specs/.
      fs.writeFileSync(path.join(tmpDir, "oracle.tla.ts"), "export const spec = 1;\n", "utf8");
      await h.architectTool.execute(
        "tc-coach-1",
        { mode: "plan_and_oracle", task: "Implement rate limiting in server/auth.go" },
        undefined,
        undefined,
        ctx
      );
      const captured = fs.readFileSync(promptOut, "utf8");
      expect(captured).toContain("APPROVED COACH HINTS");
      expect(captured).toContain("Use the real failing test as the oracle.");
      expect(captured).toContain("Check handoff lock order.");

      // Locked .tla.ts file cannot be edited by the executor.
      expect(h.toolCall({ toolName: "edit", input: { path: "oracle.tla.ts" } }, ctx)?.block).toBe(true);
    } finally {
      if (prevOmpBin === undefined) delete process.env.OMP_BIN;
      else process.env.OMP_BIN = prevOmpBin;
      if (prevEventsPath === undefined) delete process.env.OMP_RL_EVENTS_PATH;
      else process.env.OMP_RL_EVENTS_PATH = prevEventsPath;
      if (prevHintsPath === undefined) delete process.env.OMP_RL_COACH_HINTS_PATH;
      else process.env.OMP_RL_COACH_HINTS_PATH = prevHintsPath;
      if (prevEnabled === undefined) delete process.env.NEON_VERIFY_ENABLED;
      else process.env.NEON_VERIFY_ENABLED = prevEnabled;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
