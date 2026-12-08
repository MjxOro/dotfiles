// agy: hands a task to Google's Antigravity CLI (agy) as a subagent tool, at the session's
// reasoning level.
//
// The effort follows the session's thinking level (Ctrl+T / `:level`), clamped to what the
// agy model offers, unless the call names one. agy works in the session's directory with its
// own tools and returns one answer; the conversation id resumes it. Google's Antigravity terms
// (section 6, Dec 1 2026) allow this and forbid serving agy as a chat model, which is why agy
// is a tool here and not a provider in the model picker.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { homedir } from "node:os";
import { join } from "node:path";

const AGY = process.env.AGY_BIN ?? join(homedir(), ".local/bin/agy");
const DEFAULT_MODEL = "gemini-4-hydrogen";
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

// `agy models` lists "<base>-<effort>\t<name>" per effort; read once per process.
let efforts: Promise<Map<string, string[]>> | undefined;

function loadEfforts(): Promise<Map<string, string[]>> {
	efforts ??= (async () => {
		const proc = Bun.spawn([AGY, "models"], { stdout: "pipe", stderr: "ignore" });
		const out = await new Response(proc.stdout).text();
		const byModel = new Map<string, string[]>();
		for (const line of out.split("\n")) {
			const id = line.split("\t")[0]?.trim() ?? "";
			const match = /^(.+)-(low|medium|high|xhigh|max)$/.exec(id);
			if (!match) continue;
			const list = byModel.get(match[1]) ?? [];
			list.push(match[2]);
			byModel.set(match[1], list);
		}
		if (byModel.size === 0) efforts = undefined; // signed out or offline: retry next call
		return byModel;
	})();
	return efforts;
}

// Session thinking levels to agy efforts: agy has no minimal, and xhigh is its usual top.
function fromThinking(level: string | undefined): string {
	switch (level) {
		case "minimal":
		case "low":
			return "low";
		case "medium":
			return "medium";
		case "xhigh":
		case "max":
			return "xhigh";
		default:
			return "high";
	}
}

// The highest effort the model offers at or below the wanted one, else its lowest.
function clamp(wanted: string, offered: string[] | undefined): string {
	if (!offered?.length) return wanted;
	const rank = (e: string) => EFFORTS.indexOf(e as (typeof EFFORTS)[number]);
	const sorted = [...offered].sort((a, b) => rank(a) - rank(b));
	return sorted.filter(e => rank(e) <= rank(wanted)).pop() ?? sorted[0];
}

export default function (pi: ExtensionAPI) {
	const z = pi.zod;
	pi.registerTool({
		name: "agy",
		label: "agy",
		description:
			"Run a task with Google's Antigravity CLI (agy) in the current directory: Gemini 4 (gemini-4-hydrogen, gemini-4-neon, gemini-4-carbon) or Claude through the user's Google AI plan. agy reads, edits and runs commands with its own tools and returns its final answer. Use for a second-vendor review or opinion, an independent attempt, or when the user asks for Gemini, agy or Antigravity. The task must be self-contained: agy sees the files, not this conversation or local:// / agent:// URLs. Effort follows the session's thinking level unless given.",
		parameters: z.object({
			task: z.string().describe("Complete instructions for agy, naming files by path."),
			model: z.string().optional().describe(`Base model id from \`agy models\`, without the effort suffix. Default ${DEFAULT_MODEL}.`),
			effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional().describe("Override the session's thinking level."),
			conversation: z.string().optional().describe("conversation_id of an earlier agy run to continue."),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const model = params.model?.trim() || DEFAULT_MODEL;
			const effort = clamp(params.effort ?? fromThinking(pi.getThinkingLevel()), (await loadEfforts()).get(model));
			onUpdate?.({ content: [{ type: "text", text: `agy ${model} (${effort}) working…` }], details: { model, effort } });

			const args = [AGY, "--model", model, "--effort", effort, "--dangerously-skip-permissions", "--output-format", "json"];
			if (params.conversation) args.push("--conversation", params.conversation);
			args.push("-p", params.task);
			const proc = Bun.spawn(args, { cwd: ctx.cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", signal });
			const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
			await proc.exited;

			let result: { status?: string; response?: string; error?: string; conversation_id?: string; denied_actions?: unknown[] };
			try {
				result = JSON.parse(stdout);
			} catch {
				throw new Error(`agy exited ${proc.exitCode}: ${(stderr || stdout).trim().slice(-2000)}`);
			}
			if (result.status !== "SUCCESS") {
				throw new Error(`agy ${result.status ?? "failed"}: ${result.error ?? stderr.trim().slice(-2000)}`);
			}
			const footer = `\n\n[agy ${model} (${effort}), conversation ${result.conversation_id}]`;
			return {
				content: [{ type: "text", text: (result.response ?? "").trim() + footer }],
				details: { model, effort, conversation: result.conversation_id },
			};
		},
	});
}
