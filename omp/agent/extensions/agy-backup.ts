// agy-backup: makes OMP's Gemini 4 Neon backup run through the antigravity-acp-provider plugin
// in hub mode (the hub owns the Google login; the plugin tunnels agy-acp to it).
//
// The plugin lives outside OMP's plugin discovery (~/.local/share/omp-antigravity-acp-provider)
// and is imported here, so it registers exactly once and only when both its entry point and the
// agy-acp client binary are installed. On a machine without them (macmini) this returns before
// touching the environment, and agy stays the planner-only tool.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PLUGIN_ENTRY =
  process.env.AGY_ACP_PLUGIN_ENTRY ?? join(homedir(), ".local/share/omp-antigravity-acp-provider/extension/index.ts");
const DEFAULT_ACP_BIN = join(homedir(), ".local/bin/agy-acp");

export default async function agyBackupExtension(pi: ExtensionAPI) {
  const acpBin = process.env.AGY_ACP_BIN || DEFAULT_ACP_BIN;
  if (!existsSync(PLUGIN_ENTRY) || !existsSync(acpBin)) return;
  if (process.env.OMP_ACP_HUB === undefined) process.env.OMP_ACP_HUB = "1";
  if (!process.env.AGY_ACP_BIN) process.env.AGY_ACP_BIN = acpBin;
  const plugin = await import(pathToFileURL(PLUGIN_ENTRY).href);
  const factory = typeof plugin.default === "function" ? plugin.default : plugin.default?.default;
  if (typeof factory === "function") await factory(pi);
}
