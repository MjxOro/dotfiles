// image-refetch: re-send a reply's images to the Tern app after they failed.
//
// omp fetches each <img>/![]() in a reply and ships the bytes to Tern; the
// phone gets them over `tern remote serve`. That link drops often on mobile
// ("client output backlog exceeded", "connection lost"), and an image cut off
// in flight stays failed: the app never loads it again. Redrawing the reply
// with a new address for each image (`?r=<n>`) makes omp fetch and send it
// again. This happens:
//   - automatically, when a Tern client logs in again and stays connected for
//     SETTLE_MS (read from Tern's remote log), for the last AUTO_REPLIES
//     replies with images, at most AUTO_LIMIT times each, so a link that drops
//     because of the images themselves cannot loop forever;
//   - on demand, with `/reimg [n]` (the last n image replies, default 1).
//
// Needs the `extensionRenderers.assistantText` setting on: the address change
// is drawn by an assistant text renderer. The session keeps the text as written.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, openSync, readSync, closeSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Override for tests; Tern's own log otherwise.
const TERN_LOG = process.env.IMAGE_REFETCH_TERN_LOG ?? join(homedir(), ".local/state/tern/logs/tern-remote.log");
const SETTLE_MS = 3_000;
const POLL_MS = 1_000;
const AUTO_REPLIES = 3;
const AUTO_LIMIT = 3;
const AUTO_COOLDOWN_MS = 20_000;
const TRACKED = 20;

const IMG_SRC = /(<img\b[^>]*?\bsrc\s*=\s*["']?)(https?:\/\/[^"'\s>]+)/gi;
const MD_IMG = /(!\[[^\]]*\]\()(https?:\/\/[^)\s]+)/g;

/** Give every http(s) image address in `text` the query `r=<gen>`. */
export function withRefetchParam(text: string, gen: number): string {
  if (gen <= 0) return text;
  const bump = (url: string) => {
    const [base, hash = ""] = url.split(/(?=#)/);
    const clean = base.replace(/([?&])r=\d+(&|$)/, (_, lead, tail) => (tail ? lead : "")).replace(/[?&]$/, "");
    return `${clean}${clean.includes("?") ? "&" : "?"}r=${gen}${hash}`;
  };
  return text
    .replace(IMG_SRC, (_, lead, url) => lead + bump(url))
    .replace(MD_IMG, (_, lead, url) => lead + bump(url));
}

export function hasRemoteImage(text: string): boolean {
  IMG_SRC.lastIndex = 0;
  MD_IMG.lastIndex = 0;
  return IMG_SRC.test(text) || MD_IMG.test(text);
}

/** A Tern remote log line as `{ peer, event }`, or undefined. */
export function parseTernLine(line: string): { peer: string; event: "in" | "out" } | undefined {
  const peer = /peer="([^"]+)"/.exec(line)?.[1];
  if (!peer) return undefined;
  if (/ logged in /.test(line)) return { peer, event: "in" };
  if (/ left \(/.test(line)) return { peer, event: "out" };
  return undefined;
}

export default function imageRefetch(pi: ExtensionAPI) {
  // Reply timestamps holding remote images, oldest first, and their state.
  const replies: number[] = [];
  const gen = new Map<number, number>();
  const autoTries = new Map<number, number>();

  // Messages come from omp's session and events; read only the fields used.
  const track = (message: unknown) => {
    if (!message || typeof message !== "object") return;
    if (!("role" in message) || message.role !== "assistant") return;
    if (!("timestamp" in message) || typeof message.timestamp !== "number") return;
    const content = "content" in message ? message.content : undefined;
    const text = Array.isArray(content)
      ? content
          .map((block: unknown) =>
            block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block && typeof block.text === "string"
              ? block.text
              : "",
          )
          .join("\n")
      : typeof content === "string"
        ? content
        : "";
    const ts = message.timestamp;
    if (replies.includes(ts) || !hasRemoteImage(text)) return;
    replies.push(ts);
    while (replies.length > TRACKED) {
      const old = replies.shift();
      if (old === undefined) break;
      gen.delete(old);
      autoTries.delete(old);
    }
  };

  pi.registerAssistantTextRenderer(({ message, text }) => {
    const g = gen.get(message.timestamp) ?? 0;
    return g > 0 ? withRefetchParam(text, g) : undefined;
  });

  let rerender: ((ts: number) => void) | undefined;
  const resend = (timestamps: number[]) => {
    for (const ts of timestamps) {
      gen.set(ts, (gen.get(ts) ?? 0) + 1);
      rerender?.(ts);
    }
  };

  pi.on("message_end", (event) => track(event.message));

  pi.on("session_start", (_event, ctx) => {
    rerender = (ts) => ctx.ui.rerenderMessage(ts);
    replies.length = 0;
    for (const entry of ctx.sessionManager.getBranch()) if (entry.type === "message") track(entry.message);

    if (!existsSync(TERN_LOG)) return;
    let offset = statSync(TERN_LOG).size;
    let pending = "";
    const live = new Map<string, number>(); // peer -> login time, until it settles or leaves
    let lastAuto = 0;

    ctx.setInterval(() => {
      const size = statSync(TERN_LOG).size;
      if (size < offset) offset = 0; // rotated or truncated
      if (size > offset) {
        const buf = Buffer.alloc(size - offset);
        const fd = openSync(TERN_LOG, "r");
        try {
          readSync(fd, buf, 0, buf.length, offset);
        } finally {
          closeSync(fd);
        }
        offset = size;
        const lines = (pending + buf.toString("utf8")).split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          const hit = parseTernLine(line);
          if (hit?.event === "in") live.set(hit.peer, Date.now());
          else if (hit) live.delete(hit.peer);
        }
      }

      const now = Date.now();
      let settled = false;
      for (const [peer, since] of live) {
        if (now - since >= SETTLE_MS) {
          live.delete(peer);
          settled = true;
        }
      }
      if (!settled || now - lastAuto < AUTO_COOLDOWN_MS) return;
      const due = replies.slice(-AUTO_REPLIES).filter((ts) => (autoTries.get(ts) ?? 0) < AUTO_LIMIT);
      if (due.length === 0) return;
      lastAuto = now;
      for (const ts of due) autoTries.set(ts, (autoTries.get(ts) ?? 0) + 1);
      resend(due);
    }, POLL_MS);
  });

  pi.registerCommand("reimg", {
    description: "Send the images of the last reply (or last n image replies) to Tern again",
    handler: async (args, ctx) => {
      const n = Math.max(1, Number.parseInt(String(args ?? "").trim() || "1", 10) || 1);
      const picked = replies.slice(-n);
      if (picked.length === 0) {
        ctx.ui.notify("No replies with images in this session", "info");
        return;
      }
      resend(picked);
      ctx.ui.notify(`Re-sending images in ${picked.length} ${picked.length === 1 ? "reply" : "replies"}`, "info");
    },
  });
}
