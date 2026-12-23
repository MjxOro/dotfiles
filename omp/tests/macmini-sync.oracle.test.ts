import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");
const SSH_HOST = "macmini";
const OLD_GATEWAY_PID = 16676;
const DEFAULT_MODEL = "cliproxy/deepseek/deepseek-v4.1-flash-ultrafast:high";
const AGY_RE = /(?:^|\/)agy(?:\/|$)/i;
const GEMINI_ULTRA_RE = /gemini-ultra/i;

const DIRECT_COPY_FILES = [
  ".gitignore",
  "agents/skills/cliproxy-hub/SKILL.md",
  "factory/settings.json",
  "omo/agent/models.json",
  "omp/.gitignore",
  "omp/agent/extensions/agy.ts",
  "omp/agent/extensions/neon-verifier-loop.ts",
  "omp/agent/models.yml",
  "omp/pstack/models.md",
  "zsh/cliproxy.zsh",
] as const;

const PRESERVED_MACMINI_FILES = [
  "omp/agent/agents/browser.md",
  "omp/agent/agents/coder.md",
  "omp/agent/agents/general.md",
  "omp/agent/agents/ops.md",
  "omp/agent/agents/researcher.md",
  "omp/agent/agents/skill-finder.md",
  "omp/agent/agents/vision.md",
  "omp/agent/extensions/macmini-ops.ts",
  "omp/agent/mcp.json",
  "omp/rules/aside-macmini.md",
  "omp/rules/go-scripts.md",
  "omp/rules/wg-client-no-touch.md",
  "agents/rules/go-scripts.md",
] as const;

const EXCLUDED_SKILLS = new Set([".system", "agent-demo-recording", "aside-browser"]);

const EXPECTED_SESSION_KEYS = [
  "-1004428680899:1",
  "-1004428680899:1147",
  "-1004428680899:1878",
  "-1004428680899:325",
  "-1004428680899:4272",
  "-1004428680899:509",
  "-1004428680899:934",
];

const EXPECTED_CRON_ENABLED: Record<string, boolean> = {
  "03c32d0ad43a": true,
  "18e8502233f8": true,
  "1d3deb61d716": true,
  "288dc6809fcc": true,
  "29571b20d8eb": true,
  "5330a2fa8f7f": false,
  "69e69cb43924": true,
  "7032772e04f6": true,
  "812b19f875a0": false,
  "938d025ba04d": true,
  "a05f5591fb7f": true,
  "a38fd0cd5ac5": true,
  "d8b1ee747a68": true,
  "e1bd0c96b1ff": false,
  "f0325e2c17d3": true,
  "ff398a61eab2": true,
};

const EXPECTED_FAVORITES = [
  "cliproxy/deepseek/deepseek-v4.1-flash-ultrafast:high",
  "cliproxy/stencil/deepseek/deepseek-v4.1-flash",
  "cliproxy/claude-opus-5-6:high",
  "cliproxy/claude-opus-5-5:high",
  "cliproxy/claude-sonnet-5-5",
];

const EXPECTED_FALLBACK_CASES: Array<{ input: string; expected: string[] }> = [
  {
    input: "cliproxy/fireworks/deepseek-v4.1-flash-ultrafast:max",
    expected: [
      "cliproxy/deepseek/deepseek-v4.1-flash-ultrafast",
      "cliproxy/stencil/deepseek/deepseek-v4.1-flash",
    ],
  },
  {
    input: "cliproxy/fireworks/deepseek-v4.1-flash",
    expected: [
      "cliproxy/stencil/deepseek/deepseek-v4.1-flash",
      "cliproxy/deepseek/deepseek-v4.1-flash-eco",
      "cliproxy/claude-sonnet-5-5",
    ],
  },
  {
    input: "cliproxy/fireworks/deepseek-v4.1-flash-flex",
    expected: [
      "cliproxy/stencil/deepseek/deepseek-v4.1-flash",
      "cliproxy/deepseek/deepseek-v4.1-flash-eco",
      "cliproxy/claude-sonnet-5-5",
    ],
  },
  {
    input: "cliproxy/stencil/deepseek/deepseek-v4.1-flash",
    expected: [
      "cliproxy/deepseek/deepseek-v4.1-flash-ultrafast",
      "cliproxy/deepseek/deepseek-v4.1-flash-eco",
      "cliproxy/claude-sonnet-5-5",
    ],
  },
  {
    input: "cliproxy/deepseek/deepseek-v4.1-flash-ultrafast",
    expected: [
      "cliproxy/stencil/deepseek/deepseek-v4.1-flash",
      "cliproxy/deepseek/deepseek-v4.1-flash-eco",
      "cliproxy/claude-sonnet-5-5",
    ],
  },
  {
    input: "cliproxy/deepseek/deepseek-v4.1-flash-eco",
    expected: [
      "cliproxy/stencil/deepseek/deepseek-v4.1-flash",
      "cliproxy/claude-sonnet-5-5",
    ],
  },
  {
    input: "cliproxy/gemini-ultra-omp/neon:xhigh",
    expected: [],
  },
  {
    input: "cliproxy/gemini-ultra-omp/hydrogen:xhigh",
    expected: [],
  },
  {
    input: "cliproxy/gemini-ultra-omp/helium:high",
    expected: [],
  },
  {
    input: "cliproxy/claude-sonnet-5-5:high",
    expected: [
      "cliproxy/deepseek/deepseek-v4.1-flash-ultrafast",
      "cliproxy/deepseek/deepseek-v4-pro",
    ],
  },
  {
    input: "cliproxy/claude-opus-5-5:high",
    expected: [
      "cliproxy/claude-sonnet-5-5:high",
      "cliproxy/deepseek/deepseek-v4-pro",
    ],
  },
  {
    input: "cliproxy/claude-haiku-5-5:low",
    expected: [
      "cliproxy/claude-sonnet-5-5:low",
      "cliproxy/deepseek/deepseek-v4.1-flash-ultrafast",
    ],
  },
  {
    input: "cliproxy/agy/gemini-4-neon",
    expected: [],
  },
];

function sha256File(absPath: string): string {
  return createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
}

function splitThinkingBase(model: string): string {
  const m = /^(.+?)(:[a-z]+)?$/i.exec(model.trim());
  return m?.[1] ?? model;
}

const PRESERVED_INSTALLED_PLUGINS_SHA =
  "6eb3875e5de58e62e3299d5b0a6bfda3d6dd98014633625f37e95e031f7dd1f5";
const PRESERVED_KNOWN_MARKETPLACES_SHA =
  "64c20bba3807fa5a04f37460174eefbf684a3703087131bb5a73bf8b76a76446";

interface MacminiSnapshot {
  fileHashes: Record<string, string | null>;
  preservedExists: Record<string, { exists: boolean; size: number }>;
  configYml: string;
  visionMd: string;
  mcpJson: string;
  opencodeJson: string;
  claudeSettingsJson: string;
  omoSettingsJson: string;
  omoJsonc: string;
  codexToml: string;
  knownMarketplacesJson: string;
  knownMarketplacesSha: string | null;
  installedPluginsSha: string | null;
  stateJson: string;
  cronJson: string;
  healthRaw: string;
  healthOk: boolean;
  gatewaySrc: string;
  gatewayBackups: string[];
  cronBackups: string[];
  agSkills: string[];
  ompSkillTargets: Record<string, string>;
  brokenOmpSkills: string[];
  dryCheckExit: number;
  dryCheckOut: string;
  gatewayEval: {
    chain: Record<string, string[]>;
    cases: Record<string, string[]>;
    allKeyChecks: Record<string, string[]>;
  };
}

const REMOTE_SCRIPT = `
import hashlib, json, pathlib, subprocess, urllib.request

home = pathlib.Path.home()
dot = home / "dotfiles"
gw = home / ".omp-gateway"

direct_files = ${JSON.stringify(DIRECT_COPY_FILES)}
preserved_files = ${JSON.stringify(PRESERVED_MACMINI_FILES)}
fallback_inputs = ${JSON.stringify(EXPECTED_FALLBACK_CASES.map((c) => c.input))}

def sha(p):
    return hashlib.sha256(p.read_bytes()).hexdigest() if p.is_file() else None

def read_text(p):
    return p.read_text(encoding="utf-8") if p.is_file() else ""

file_hashes = {rel: sha(dot / rel) for rel in direct_files}
preserved_exists = {}
for rel in preserved_files:
    fp = dot / rel
    preserved_exists[rel] = {"exists": fp.is_file(), "size": fp.stat().st_size if fp.is_file() else 0}

ag_dir = dot / "agents/skills"
omp_dir = dot / "omp/agent/skills"
ag_skills = sorted(p.name for p in ag_dir.iterdir() if p.is_dir()) if ag_dir.exists() else []
omp_targets = {}
broken = []
if omp_dir.exists():
    for p in omp_dir.iterdir():
        if p.is_symlink():
            omp_targets[p.name] = str(p.readlink())
            if not p.exists():
                broken.append(p.name)
        else:
            omp_targets[p.name] = "NOT_SYMLINK"

health_ok = False
health_raw = ""
try:
    with urllib.request.urlopen("http://127.0.0.1:18790/health", timeout=5) as resp:
        health_raw = resp.read().decode("utf-8")
        health_ok = resp.status == 200
except Exception as e:
    health_raw = str(e)

bun = "/opt/homebrew/bin/bun"
gw_ts = str(gw / "gateway.ts")

dry = subprocess.run([bun, gw_ts, "--dry-check"], capture_output=True, text=True, timeout=10)

eval_js = f"""
process.argv.push("--dry-check");
const mod = await import({json.dumps("file://" + gw_ts)});
const inputs = {json.dumps(fallback_inputs)};
const cases = {{}};
for (const inp of inputs) cases[inp] = mod.hubFallbackChain(inp);
const allKeyChecks = {{}};
for (const k of Object.keys(mod.HUB_FALLBACK_CHAIN)) {{
  const sample = k.endsWith("/*") ? "cliproxy/deepseek/deepseek-v4-pro" : k;
  for (const sfx of ["", ":low", ":high", ":xhigh", ":max"]) {{
    allKeyChecks[sample + sfx] = mod.hubFallbackChain(sample + sfx);
  }}
}}
console.log(JSON.stringify({{ chain: mod.HUB_FALLBACK_CHAIN, cases, allKeyChecks }}));
"""
ev = subprocess.run([bun, "-e", eval_js], capture_output=True, text=True, timeout=10)
if ev.returncode != 0:
    raise RuntimeError(f"gateway eval failed: {ev.stderr or ev.stdout}")

snap = {
    "fileHashes": file_hashes,
    "preservedExists": preserved_exists,
    "configYml": read_text(dot / "omp/agent/config.yml"),
    "visionMd": read_text(dot / "omp/agent/agents/vision.md"),
    "mcpJson": read_text(dot / "omp/agent/mcp.json"),
    "opencodeJson": read_text(dot / "opencode/opencode.json"),
    "claudeSettingsJson": read_text(dot / "claude/.claude/settings.json"),
    "omoSettingsJson": read_text(dot / "omo/agent/settings.json"),
    "omoJsonc": read_text(dot / "omo/omo.jsonc"),
    "codexToml": read_text(dot / "codex/.codex/config.toml"),
    "knownMarketplacesJson": read_text(dot / "claude/.claude/plugins/known_marketplaces.json"),
    "knownMarketplacesSha": sha(dot / "claude/.claude/plugins/known_marketplaces.json"),
    "installedPluginsSha": sha(dot / "claude/.claude/plugins/installed_plugins.json"),
    "stateJson": read_text(gw / "state.json"),
    "cronJson": read_text(gw / "cron.json"),
    "healthRaw": health_raw,
    "healthOk": health_ok,
    "gatewaySrc": read_text(gw / "gateway.ts"),
    "gatewayBackups": sorted(p.name for p in gw.glob("gateway.ts.bak-20261221*")),
    "cronBackups": sorted(p.name for p in gw.glob("cron.json.bak-20261221*")),
    "agSkills": ag_skills,
    "ompSkillTargets": omp_targets,
    "brokenOmpSkills": sorted(broken),
    "dryCheckExit": dry.returncode,
    "dryCheckOut": (dry.stdout + dry.stderr).strip(),
    "gatewayEval": json.loads(ev.stdout),
}
print(json.dumps(snap))
`;

const SNAP: MacminiSnapshot = JSON.parse(
  execFileSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", SSH_HOST, "python3", "-"], {
    input: REMOTE_SCRIPT,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  }),
);

const KITCHEN_EXPECTED_SKILLS = fs
  .readdirSync(path.join(REPO_ROOT, "agents/skills"), { withFileTypes: true })
  .filter((d) => d.isDirectory() && !EXCLUDED_SKILLS.has(d.name))
  .map((d) => d.name)
  .sort();

describe("macmini gateway.ts fallback chain, favorites, and security guards", () => {
  test("dry-check parses cleanly and backups exist", () => {
    expect(SNAP.dryCheckExit).toBe(0);
    expect(SNAP.gatewayBackups.length).toBeGreaterThan(0);
    expect(SNAP.cronBackups.length).toBeGreaterThan(0);
  });

  test("HUB_FALLBACK_CHAIN covers fireworks, stencil, deepseek, and claude with zero agy/* or Gemini Ultra", () => {
    const chain = SNAP.gatewayEval.chain;
    expect(Object.keys(chain)).toContain("cliproxy/fireworks/deepseek-v4.1-flash-ultrafast");
    expect(Object.keys(chain)).toContain("cliproxy/stencil/deepseek/deepseek-v4.1-flash");
    expect(Object.keys(chain)).toContain("cliproxy/deepseek/*");
    expect(Object.keys(chain)).toContain("cliproxy/claude-sonnet-5-5");
    expect(Object.keys(chain)).toContain("cliproxy/claude-opus-5-6");
    expect(Object.keys(chain)).toContain("cliproxy/claude-opus-5-5");
    expect(Object.keys(chain)).toContain("cliproxy/claude-haiku-5-5");

    for (const [k, vals] of Object.entries(chain)) {
      expect(AGY_RE.test(k)).toBe(false);
      expect(k).not.toMatch(GEMINI_ULTRA_RE);
      for (const v of vals) {
        expect(AGY_RE.test(v)).toBe(false);
        expect(v).not.toMatch(GEMINI_ULTRA_RE);
        expect(v).not.toContain("opus");
      }
    }
  });

  test("hubFallbackChain returns exact ordered targets without self-loops, agy/*, or effort leakage", () => {
    for (const { input, expected } of EXPECTED_FALLBACK_CASES) {
      expect(SNAP.gatewayEval.cases[input]).toEqual(expected);
    }

    for (const [input, out] of Object.entries(SNAP.gatewayEval.allKeyChecks)) {
      const inBase = splitThinkingBase(input);
      const inIsClaude = /(?:^|\/)claude-/i.test(inBase);
      for (const cand of out) {
        expect(AGY_RE.test(cand)).toBe(false);
        expect(splitThinkingBase(cand)).not.toBe(inBase);
        if (!inIsClaude && /(?:^|\/)claude-/i.test(cand)) {
          expect(cand).not.toMatch(/:(max|xhigh)$/);
        }
      }
      expect(new Set(out).size).toBe(out.length);
    }
  });

  test("FAVORITE_MODELS matches resolved list, avoids agy/*, and fits Telegram 64-byte callback_data limit", () => {
    const match = SNAP.gatewaySrc.match(/const FAVORITE_MODELS\s*=\s*\[([\s\S]*?)\];/);
    expect(match).not.toBeNull();
    const items = Array.from((match?.[1] ?? "").matchAll(/"([^"]+)"/g), (m) => m[1]);
    expect(items).toEqual(EXPECTED_FAVORITES);
    for (const id of items) {
      expect(AGY_RE.test(id)).toBe(false);
      expect(Buffer.byteLength(`m:${id}`, "utf8")).toBeLessThanOrEqual(64);
    }
  });

  test("shortLabel strips minimal and max effort suffixes alongside low/medium/high/xhigh", () => {
    const fnMatch = SNAP.gatewaySrc.match(/function shortLabel[\s\S]*?\n\}/);
    expect(fnMatch).not.toBeNull();
    expect(fnMatch?.[0]).toContain("max");
    expect(fnMatch?.[0]).toContain("minimal");
  });

  test("isDisallowedRemoteModel guard remains enforced on all ingress/routing paths", () => {
    const calls = (SNAP.gatewaySrc.match(/\bisDisallowedRemoteModel\s*\(/g) || []).length;
    // Definition + resolveLocalModel (2) + hubFallbackChain + loadState + runOmpTurn + hubModels + handleCallback + handleMessage + /admin/set-model
    expect(calls).toBeGreaterThanOrEqual(9);
    expect(SNAP.gatewaySrc).toContain("REMOTE_AGENT_MODEL_RE = /(?:^|\\/)agy(?:\\/|$)/i");
  });
});

describe("macmini config.yml, shared dotfiles parity, and preserved host-specific files", () => {
  test("macmini config.yml keeps host-only keys and has no agy/* or Gemini Ultra in modelRoles and fallbackChains", () => {
    const cfg = (Bun as any).YAML.parse(SNAP.configYml);
    expect(cfg?.modelRoles?.default).toBe(DEFAULT_MODEL);
    expect(cfg?.browser?.enabled).toBe(true);
    expect(cfg?.browser?.relay).toBe(true);
    expect(cfg?.computer?.enabled).toBe(false);
    expect(cfg?.tools?.approvalMode).toBe("yolo");
    expect(cfg?.skills?.manualSkills).toContain("*");
    expect(cfg?.disabledExtensions).toContain("pi-autoresearch");

    for (const [role, val] of Object.entries(cfg?.modelRoles ?? {})) {
      expect(AGY_RE.test(String(val))).toBe(false);
      expect(String(val)).not.toMatch(GEMINI_ULTRA_RE);
      expect(String(val)).not.toContain("opus");
      expect(role.length).toBeGreaterThan(0);
    }

    const chains: Record<string, string[]> = cfg?.retry?.fallbackChains ?? {};
    expect(Object.keys(chains)).toContain("cliproxy/fireworks/deepseek-v4.1-flash-ultrafast");
    expect(Object.keys(chains)).toContain("cliproxy/deepseek/deepseek-v4.1-flash-ultrafast");
    for (const [k, vals] of Object.entries(chains)) {
      expect(AGY_RE.test(k)).toBe(false);
      expect(k).not.toMatch(GEMINI_ULTRA_RE);
      for (const v of vals) {
        expect(AGY_RE.test(v)).toBe(false);
        expect(v).not.toMatch(GEMINI_ULTRA_RE);
        expect(v).not.toContain("opus");
      }
    }
  });

  test("kitchen config.yml remains untouched by macmini-only settings", () => {
    const kcfg = (Bun as any).YAML.parse(fs.readFileSync(path.join(REPO_ROOT, "omp/agent/config.yml"), "utf8"));
    expect(kcfg?.browser?.relay).toBeUndefined();
    expect(kcfg?.tools?.approvalMode).toBeUndefined();
    expect(kcfg?.skills?.manualSkills).toBeUndefined();
    expect(kcfg?.disabledExtensions).toBeUndefined();
  });

  test("direct-copy shared dotfiles match kitchen byte-for-byte", () => {
    for (const rel of DIRECT_COPY_FILES) {
      const kHash = sha256File(path.join(REPO_ROOT, rel));
      expect({ rel, sha: SNAP.fileHashes[rel] }).toEqual({ rel, sha: kHash });
    }
  });

  test("Claude Code, OmO and OpenCode start on DeepSeek; Claude settings otherwise match kitchen", () => {
    const start = "deepseek/deepseek-v4.1-flash-ultrafast";
    const kitchen = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "claude/.claude/settings.json"), "utf8"));
    expect(JSON.parse(SNAP.claudeSettingsJson)).toEqual({ ...kitchen, model: start });
    expect(JSON.parse(SNAP.omoSettingsJson).defaultModel).toBe(start);
    const omo = (Bun as any).JSONC.parse(SNAP.omoJsonc);
    expect(omo.model_profiles[omo.model_profile].models).toEqual([{ model: `cliproxy/${start}`, variant: "high" }]);
    expect(JSON.parse(SNAP.opencodeJson).model).toBe(`cliproxy/${start}`);
  });

  test("opencode.json updates models without adding missing rea MCP; codex config omits rea MCP", () => {
    const oc = JSON.parse(SNAP.opencodeJson);
    expect(oc.small_model).toBe("cliproxy/deepseek/deepseek-v4.1-flash-ultrafast");
    const models = oc?.provider?.cliproxy?.models ?? {};
    expect(models["fireworks/deepseek-v4.1-flash-ultrafast"]).toBeDefined();
    expect(models["stencil/deepseek/deepseek-v4.1-flash"]).toBeDefined();
    expect(models["deepseek/deepseek-v4-pro"]?.name).toBe("PAYG OpenGW · V4 Pro");
    expect(oc?.mcp?.rea).toBeUndefined();
    expect(SNAP.codexToml).not.toContain("[mcp_servers.rea]");
  });

  test("macmini-only configs, vision.md, rules, and plugin host paths are preserved", () => {
    for (const rel of PRESERVED_MACMINI_FILES) {
      expect({ rel, ...SNAP.preservedExists[rel] }).toMatchObject({ rel, exists: true });
      expect(SNAP.preservedExists[rel].size).toBeGreaterThan(0);
    }

    // vision.md must keep macmini read-only directives instead of kitchen copy.
    const kitchenVision = fs.readFileSync(path.join(REPO_ROOT, "omp/agent/agents/vision.md"), "utf8");
    expect(SNAP.visionMd).not.toBe(kitchenVision);
    for (const tok of ["browser_exec", "send_message", "cronjob_manage", "memory", "vision_analyze"]) {
      expect(SNAP.visionMd).toContain(tok);
    }

    const mcp = JSON.parse(SNAP.mcpJson);
    expect(mcp?.mcpServers?.aside_computer).toBeDefined();
    expect(mcp?.mcpServers?.bitwarden).toBeDefined();

    expect(SNAP.knownMarketplacesJson).toContain("/Users/americano");
    expect(SNAP.knownMarketplacesJson).not.toContain("/home/mjxoro");
    expect(SNAP.knownMarketplacesSha).toBe(PRESERVED_KNOWN_MARKETPLACES_SHA);
    expect(SNAP.installedPluginsSha).toBe(PRESERVED_INSTALLED_PLUGINS_SHA);
  });
});

describe("macmini skills sync and symlink hygiene", () => {
  test("all non-colliding kitchen skills exist and link properly; .system excluded; collisions preserved; zero broken links", () => {
    expect(SNAP.agSkills).not.toContain(".system");
    expect(SNAP.ompSkillTargets[".system"]).toBeUndefined();

    for (const skill of KITCHEN_EXPECTED_SKILLS) {
      expect(SNAP.agSkills).toContain(skill);
      expect(SNAP.ompSkillTargets[skill]).toBe(`../../../agents/skills/${skill}`);
    }

    expect(SNAP.ompSkillTargets["aside-browser"]).toBe(
      "/Users/americano/.local/share/macmini-skills/aside-browser",
    );
    expect(SNAP.ompSkillTargets["agent-demo-recording"]).toBe(
      "/Users/americano/.omp-gateway/skills/agent-demo-recording",
    );
    expect(SNAP.brokenOmpSkills).toEqual([]);
  });
});

describe("macmini live gateway health, state.json topic pins, and cron.json migration", () => {
  test("health endpoint shows restarted healthy gateway on new default model", () => {
    expect(SNAP.healthOk).toBe(true);
    const h = JSON.parse(SNAP.healthRaw);
    expect(h.ok).toBe(true);
    expect(h.draining).toBe(false);
    expect(typeof h.pid).toBe("number");
    expect(h.pid).toBeGreaterThan(0);
    expect(h.pid).not.toBe(OLD_GATEWAY_PID);
    expect(h.cron_total).toBe(16);
    expect(h.cron_enabled).toBe(13);
    expect(h.default_model).toBe(DEFAULT_MODEL);
    expect(h.last_poll_ok_ms).toBeGreaterThan(0);
  });

  test("state.json unpins all 3 topic overrides while keeping sessions and update_offset intact", () => {
    const st = JSON.parse(SNAP.stateJson);
    expect(st.models).toEqual({});
    expect(st.update_offset).toBeGreaterThan(0);
    for (const key of EXPECTED_SESSION_KEYS) {
      expect(typeof st.sessions?.[key]).toBe("string");
      expect(st.sessions[key].length).toBeGreaterThanOrEqual(32);
    }
  });

  test("cron.json moves all 16 jobs to new default model while preserving IDs and enabled flags", () => {
    const cron = JSON.parse(SNAP.cronJson);
    expect(Array.isArray(cron.jobs)).toBe(true);
    expect(cron.jobs).toHaveLength(16);
    const seen: Record<string, boolean> = {};
    for (const job of cron.jobs) {
      seen[job.id] = Boolean(job.enabled);
      expect(job.model).toBe(DEFAULT_MODEL);
    }
    expect(seen).toEqual(EXPECTED_CRON_ENABLED);
    expect(SNAP.cronJson).not.toContain("claude-sonnet-5-5");
    expect(SNAP.cronJson).not.toContain("cliproxy/fireworks/");
  });
});
