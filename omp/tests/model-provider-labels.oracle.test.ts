import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");
const SUBSCRIPTION_OPUS = "claude-opus-5-6";
const DEFAULT_MODEL = "gemini-ultra-omp/neon";

// How a hub model is billed and who serves it, by id prefix. Every picker name starts with this label.
// Sub: flat fee with usage limits. PAYG: every token is charged.
const ROUTE_LABELS: Array<[prefix: string, label: string]> = [
  ["claude-", "Sub Claude"],
  ["agy/", "Sub agy"],
  ["gemini-ultra-omp/", "Sub Ultra"],
  ["stencil/", "Sub OMP Pass"],
  ["muse-", "PAYG Meta"],
  ["deepseek/", "PAYG OpenGW"],
  ["openrouter/", "PAYG OpenRtr"],
  ["fireworks/", "Sub Nexus"],
];

// Stands between label and model. Not a colon: OMP drops a leading "Sub Claude: " from model names.
const SEPARATOR = " · ";

// The phone picker cuts names after about this many characters.
const PHONE_WIDTH = 28;

// Vendor words a name may drop because the rest still identifies the model.
const VENDOR_WORDS = /claude|deepseek|muse|kimi|gemini(-pro(?=-orchestrator))?/;

// Hub ids OMP discovers without billing or provider in the name, so models.yml has to supply it.
const HUB_IDS = [
  "claude-opus-5-6",
  "claude-opus-5-5",
  "claude-sonnet-5-6",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "claude-fable-5-2",
  "muse-ember-1.0",
  "muse-ember-1.1",
  "muse-spark-1.1",
  "muse-spark-1.2",
  "muse-spark-1.2-contributor",
  "muse-spark-1.3",
  "muse-spark-1.3-contributor",
  "muse-wonder-1.0",
  "muse-wonder-1.0-contributor",
  "muse-wonder-full-1.0",
  "muse-wonder-full-1.0-contributor",
  "agy/claude-opus-5-5",
  "agy/claude-sonnet-5-5",
  "agy/gemini-4-carbon",
  "agy/gemini-4-hydrogen",
  "agy/gemini-4-neon",
  "agy/gemini-helium",
  "agy/gemini-pro-orchestrator",
  "agy/gemini-pro-orchestrator-neon",
  "gemini-ultra-omp/3.5-flash-lite",
  "gemini-ultra-omp/carbon",
  "gemini-ultra-omp/helium",
  "gemini-ultra-omp/hydrogen",
  "gemini-ultra-omp/neon",
  "deepseek/deepseek-flash",
  "deepseek/deepseek-v4-pro",
  "deepseek/deepseek-v4.1-flash-eco",
  "deepseek/deepseek-v4.1-flash-ultrafast",
  "fireworks/auto",
  "fireworks/deepseek-v4.1-flash",
  "fireworks/deepseek-v4.1-flash-flex",
  "fireworks/deepseek-v4.1-flash-ultrafast",
  "fireworks/glm-5.3",
  "fireworks/glm-5.3-fast",
  "fireworks/glm-5.3-flash",
  "fireworks/gpt-oss-120b",
  "fireworks/kimi-k3-fast",
  "fireworks/kimi-k3.1-pro",
  "fireworks/kimi-k3.1-pro-ultrafast",
  "fireworks/minimax-m3.1-flash",
  "fireworks/minimax-m4",
  "fireworks/qwen4-max",
  "openrouter/deepseek-v4.1-flash-ultrafast",
  "stencil/anthropic/claude-fable-5-2",
  "stencil/anthropic/claude-haiku-5-5",
  "stencil/anthropic/claude-opus-5-5",
  "stencil/anthropic/claude-opus-5-6",
  "stencil/anthropic/claude-sonnet-5-5",
  "stencil/anthropic/claude-sonnet-5-6",
  "stencil/deepseek/deepseek-v4.1-flash",
  "stencil/google/gemini-4-carbon",
  "stencil/google/gemini-4-helium",
  "stencil/google/gemini-4-hydrogen",
  "stencil/google/gemini-4-neon",
  "stencil/meta/muse-glimmer-1.5",
  "stencil/openai/gpt-6-astra",
  "stencil/openai/gpt-6-luna",
  "stencil/openai/gpt-6.1-terra",
  "stencil/openai/gpt-6.2-astra",
  "stencil/openai/gpt-6.2-sol",
  "stencil/openai/gpt-6.3-astra",
];

type NamedModel = { id: string; name?: string };

interface OmpModels {
  providers: { cliproxy: { modelOverrides: Record<string, { name?: string }> } };
}
interface OmpConfig {
  modelRoles: Record<string, string>;
  retry: { fallbackChains: Record<string, string[]> };
}
interface OmoModels {
  providers: { cliproxy: { models: NamedModel[] } };
}
interface OmoConfig {
  model_profile: string;
  model_profiles: Record<string, { display_name: string; models: Array<{ model: string; variant: string }> }>;
}
interface OpenCodeConfig {
  model: string;
  provider: { cliproxy: { models: Record<string, { name?: string }> } };
}
interface FactorySettings {
  customModels: Array<{ model: string; displayName?: string }>;
}
interface ClaudeSettings {
  model: string;
  modelPicker: { options: Array<{ model: string; label?: string; behavesAs?: string }> };
  modelSettings: Record<string, { effortLevel?: string }>;
}
interface ResolvedModel extends NamedModel {
  contextWindow: number;
  cost: { input: number; output: number };
}

function readText(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

/** T is the shape this repo tracks for the file; a wrong shape fails the assertions that read it. */
function readConfig<T>(rel: string): T {
  const raw = readText(rel);
  if (rel.endsWith(".yml")) return Bun.YAML.parse(raw) as T;
  if (rel.endsWith(".jsonc")) return Bun.JSONC.parse(raw) as T;
  return JSON.parse(raw) as T;
}

/** Model, version and variant without vendor words or punctuation: "claude-opus-5-6" and "Opus 5.6" are both "opus56". */
function modelKey(text: string): string {
  return text
    .toLowerCase()
    .replace(VENDOR_WORDS, "")
    .replace("contributor", "contrib")
    .replace(/[^a-z0-9]/g, "");
}

/** Lists each model whose name lacks its route label, keeps an old suffix, or names another model or variant. */
function badNames(models: NamedModel[]): string[] {
  return models.flatMap(({ id, name }) => {
    const label = ROUTE_LABELS.find(([prefix]) => id.startsWith(prefix))?.[1];
    if (!label) return [`${id}: no route label for this prefix`];
    const start = label + SEPARATOR;
    const model = name?.startsWith(start) ? name.slice(start.length) : "";
    // Some ids omit the version the name shows (gemini-ultra-omp/neon is Gemini 4 Neon).
    const sameModel = modelKey(model).endsWith(modelKey(id.slice(id.lastIndexOf("/") + 1)));
    return sameModel && !/[()]/.test(model)
      ? []
      : [`${id}: ${JSON.stringify(name)} should be "${start}<model and variant from the id>"`];
  });
}

function asShownOnPhone(models: NamedModel[]): NamedModel[] {
  return models.map(({ id, name }) => ({ id, name: name?.slice(0, PHONE_WIDTH).trimEnd() }));
}

function duplicateNames(models: NamedModel[]): string[] {
  const idsByName = new Map<string, string[]>();
  for (const { id, name } of models) idsByName.set(name ?? "", [...(idsByName.get(name ?? "") ?? []), id]);
  return [...idsByName].filter(([, ids]) => ids.length > 1).map(([name, ids]) => `${name}: ${ids.join(", ")}`);
}

function gitGrep(pattern: string, ...pathspecs: string[]): string[] {
  const res = spawnSync("git", ["-C", REPO_ROOT, "grep", "-n", "-I", "-E", "-e", pattern, "--", ...pathspecs], {
    encoding: "utf8",
  });
  if (res.status !== 0 && res.status !== 1) throw new Error(res.stderr);
  return res.stdout.split("\n").filter(Boolean);
}

describe("every picker name starts with how the model is billed and who serves it", () => {
  const pickers: Record<string, () => NamedModel[]> = {
    "omp/agent/models.yml": () =>
      Object.entries(readConfig<OmpModels>("omp/agent/models.yml").providers.cliproxy.modelOverrides).map(
        ([id, o]) => ({ id, name: o.name })
      ),
    "omo/agent/models.json": () => readConfig<OmoModels>("omo/agent/models.json").providers.cliproxy.models,
    "opencode/opencode.json": () =>
      Object.entries(readConfig<OpenCodeConfig>("opencode/opencode.json").provider.cliproxy.models).map(
        ([id, m]) => ({ id, name: m.name })
      ),
    "factory/settings.json": () =>
      readConfig<FactorySettings>("factory/settings.json").customModels.map((m) => ({
        id: m.model,
        name: m.displayName,
      })),
    "claude/.claude/settings.json": () =>
      readConfig<ClaudeSettings>("claude/.claude/settings.json").modelPicker.options.map((o) => ({
        id: o.model,
        name: o.label,
      })),
  };

  for (const [file, load] of Object.entries(pickers)) {
    test(file, () => {
      const models = load();
      expect(models.map((m) => m.id)).toContain(SUBSCRIPTION_OPUS);
      expect(badNames(models)).toEqual([]);
      expect(duplicateNames(models)).toEqual([]);
    });

    test(`${file}: names cut at ${PHONE_WIDTH} characters still show billing and tell models apart`, () => {
      const shown = asShownOnPhone(load());
      expect(shown.filter(({ name }) => !/^(Sub|PAYG|Plan\?) \S.* · \S/.test(name ?? ""))).toEqual([]);
      expect(duplicateNames(shown)).toEqual([]);
    });
  }

  test("models.yml names every hub id OMP discovers", () => {
    const overrides = readConfig<OmpModels>("omp/agent/models.yml").providers.cliproxy.modelOverrides;
    expect(HUB_IDS.filter((id) => !overrides[id]?.name)).toEqual([]);
  });

  test("the cliproxy-hub skill explains the label of every id prefix", () => {
    const documented = readText("agents/skills/cliproxy-hub/SKILL.md")
      .split("\n")
      .map((line) => line.match(/^\| `([^`]+)` \| `([^`]+)` \|/)?.slice(1, 3))
      .filter((row) => row !== undefined);
    expect(Object.fromEntries(documented)).toEqual(Object.fromEntries(ROUTE_LABELS));
  });
});

describe("Opus runs only when the user picks it", () => {
  test("no OMP role or fallback chain leads to Opus", () => {
    const cfg = readConfig<OmpConfig>("omp/agent/config.yml");
    const automatic = [...Object.values(cfg.modelRoles), ...Object.values(cfg.retry.fallbackChains).flat()];
    expect(automatic.filter((s) => s.includes("opus"))).toEqual([]);
  });

  test("no agent, script, extension or pstack role names an Opus selector", () => {
    expect(gitGrep("cliproxy/(agy/|stencil/anthropic/)?claude-opus", "omp/agent/agents", "omp/agent/extensions", "omp/pstack", ":!omp/pstack/upstream")).toEqual([]);
  });

  test("no OMP role, fallback or helper needs the Claude plan or GLM", () => {
    const cfg = readConfig<OmpConfig>("omp/agent/config.yml");
    const automatic = [...Object.values(cfg.modelRoles), ...Object.values(cfg.retry.fallbackChains).flat()];
    expect(automatic.filter((s) => /claude-|glm/.test(s))).toEqual([]);
    expect(gitGrep("^ *(model:|-) .*(claude-|glm)", "omp/agent/agents")).toEqual([]);
  });

  test("poteto-agent and the script that generates it agree on the task role", () => {
    expect(readText("omp/agent/agents/poteto-agent.md")).toMatch(/^model: "@task"$/m);
    expect(readText("omp/pstack/sync.sh")).toContain('model: "@task"\\n');
  });

  test("OmO, OpenCode and Claude Code start on the Google plan and list that model", () => {
    expect(readConfig<{ defaultModel: string }>("omo/agent/settings.json").defaultModel).toBe(DEFAULT_MODEL);
    const omo = readConfig<OmoConfig>("omo/omo.jsonc");
    expect(omo.model_profiles[omo.model_profile].models).toEqual([
      { model: `cliproxy/${DEFAULT_MODEL}`, variant: "high" },
    ]);
    expect(readConfig<OmoModels>("omo/agent/models.json").providers.cliproxy.models.map((m) => m.id)).toContain(DEFAULT_MODEL);
    const opencode = readConfig<OpenCodeConfig>("opencode/opencode.json");
    expect(opencode.model).toBe(`cliproxy/${DEFAULT_MODEL}`);
    expect(Object.keys(opencode.provider.cliproxy.models)).toContain(DEFAULT_MODEL);
    const claude = readConfig<ClaudeSettings>("claude/.claude/settings.json");
    expect(claude.model).toBe(DEFAULT_MODEL);
    expect(claude.modelPicker.options.map((o) => o.model)).toContain(DEFAULT_MODEL);
  });

  test("Claude Code treats Opus 5.6 as itself and gives it the low effort default", () => {
    const settings = readConfig<ClaudeSettings>("claude/.claude/settings.json");
    const row = settings.modelPicker.options.find((o) => o.model === SUBSCRIPTION_OPUS);
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty("behavesAs");
    expect(settings.modelSettings[SUBSCRIPTION_OPUS]).toEqual({ effortLevel: "low" });
  });

  test("setup docs do not describe Opus as a default", () => {
    expect(gitGrep("Opus 5\\.", "omp/pstack/*.md", "omo/omo.jsonc", ":!omp/pstack/upstream")).toEqual([]);
  });
});

// `omp models` reads the cached hub catalog, so this needs a machine where this repo is the live OMP config.
const liveConfig = path.join(os.homedir(), ".omp", "agent", "models.yml");
const isLive =
  Boolean(Bun.which("omp")) &&
  fs.existsSync(liveConfig) &&
  fs.realpathSync(liveConfig) === path.join(REPO_ROOT, "omp", "agent", "models.yml");

describe.skipIf(!isLive)("resolved OMP catalog", () => {
  test("shows the labelled names and full Opus 5.6 metadata", () => {
    const { models }: { models: ResolvedModel[] } = JSON.parse(
      execFileSync("omp", ["models", "cliproxy", "--json"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 15_000,
      })
    );
    const known = models.filter((m) => HUB_IDS.includes(m.id));
    expect(known.length).toBeGreaterThan(0);
    expect(badNames(known)).toEqual([]);
    expect(duplicateNames(asShownOnPhone(known))).toEqual([]);

    const opus = models.find((m) => m.id === SUBSCRIPTION_OPUS);
    expect(opus?.name).toBe("Sub Claude · Opus 5.6");
    expect(opus?.contextWindow).toBe(1_000_000);
    expect(opus?.cost).toMatchObject({ input: 4, output: 20 });
  }, 20_000);
});
