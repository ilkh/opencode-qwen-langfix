// qwen-langfix — OpenCode V2 plugin.
//
// Post-processes Qwen4 answers on the mnemonic provider to strip
// foreign-language fragments (the Qwen4 "language mixing" leak; method and
// measurements: lowvramlab.com/notes/qwen-4-chinese-characters-fix).
//
// Per primary chat-completions response:
//   1. http.request captures the expected language (dominant script of the
//      last user message, system-reminders stripped) and the endpoint URL;
//   2. http.response wraps the SSE stream: content deltas are held until a
//      sentence boundary, checked (foreign CJK/wrong-alphabet characters,
//      non-allowlisted Latin words), and only dirty sentences are rewritten
//      by a direct call to the same model (article parameters: temperature
//      0.2, presence_penalty 0, thinking off, <= 3 attempts, strict/loose
//      validation). Everything else — reasoning, tool calls, keep-alives,
//      usage, [DONE] — passes through verbatim.
//   3. Fail-open everywhere: any anomaly emits the model's original text.
//
// Trade-off (same as the article's proxy): the user sees each sentence with
// a one-sentence delay, and dirty sentences add one rewrite round-trip.

import { Plugin } from "@opencode/plugin";
import { appendFileSync, statSync, writeFileSync } from "node:fs";
import { classifyBit, defaultAllowlist, detectLanguage, foreignBits, lastUserText, type BitType, type ScriptInfo } from "./detect.ts";
import { SseFixer, splitCore, splitSegments, type FixUnit } from "./stream.ts";
import { fixSentence, type RewriteCfg } from "./rewrite.ts";

const PLUGIN_VERSION = "1.1.3";
const LOG = "qwen-langfix";
const LOG_MAX_BYTES = 1_000_000;
let logAppends = 0;

const PROVIDER_ID = "mnemonic";

interface Options {
  enabled?: boolean;
  logFile?: string;
  /** JSONL file with per-response leak-type counts (telemetry). "" disables. */
  telemetryFile?: string;
  /** Extra allowed Latin words (case-insensitive), grown from the log. */
  allowlist?: string[];
  /** Safety cap on rewrite round-trips per response. */
  maxRewritesPerResponse?: number;
  rewriteTimeoutMs?: number;
  /** Rewrite attempts per sentence (article tries twice; default 3 — a real
   *  leak survived two rejected rewrites, so one extra attempt is cheap). */
  maxAttempts?: number;
  /** Override the rewrite endpoint (default: the session's own URL). */
  rewriteURL?: string;
}

const DEFAULTS: Required<Options> = {
  enabled: true,
  logFile: "/tmp/opencode/qwen-langfix.log",
  telemetryFile: "/tmp/opencode/qwen-langfix-telemetry.log",
  allowlist: [],
  maxRewritesPerResponse: 10,
  rewriteTimeoutMs: 10_000,
  maxAttempts: 3,
  rewriteURL: "",
};

function makeLog(logFile: string) {
  return function log(...args: unknown[]) {
    try {
      console.log(LOG, ...args);
    } catch {}
    try {
      if (++logAppends % 200 === 0) {
        try {
          if (statSync(logFile).size > LOG_MAX_BYTES) writeFileSync(logFile, "");
        } catch {}
      }
      const line = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
      appendFileSync(logFile, `${new Date().toISOString()} ${LOG} ${line}\n`);
    } catch {}
  };
}

// --- telemetry: per-response leak-type counts ---------------------------------

type BitCounts = Record<BitType, number>;
const BIT_TYPES: BitType[] = ["cjk", "latin", "cyr", "greek", "arabic", "thai", "hybrid", "other"];

function emptyCounts(): BitCounts {
  const c = {} as BitCounts;
  for (const t of BIT_TYPES) c[t] = 0;
  return c;
}

function addBits(c: BitCounts, bits: string[]): void {
  for (const b of bits) c[classifyBit(b)]++;
}

interface TelemetryRecord {
  lang: string;
  dominant: string;
  segments: number;
  dirty: number;
  rewrites: number;
  fixed: number;
  bits: BitCounts;
  ms: number;
}

function makeTelemetry(file: string) {
  let appends = 0;
  return function write(rec: TelemetryRecord): void {
    try {
      if (++appends % 100 === 0) {
        try {
          if (statSync(file).size > LOG_MAX_BYTES) writeFileSync(file, "");
        } catch {}
      }
      appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...rec }) + "\n");
    } catch {}
  };
}

function short(id: unknown): string {
  return typeof id === "string" ? id.slice(0, 8) : "?";
}

interface Pending {
  info: ScriptInfo;
  url: string;
  modelId: string;
}

interface RespStats {
  rewrites: number;
  fixed: number;
}

export default Plugin.define({
  id: "qwen-langfix",

  async setup(ctx: any) {
    const opts: Required<Options> = { ...DEFAULTS, ...(ctx.options ?? {}) };
    const log = makeLog(opts.logFile);
    log(
      `loaded qwen-langfix ${PLUGIN_VERSION} in OpenCode ${ctx.app?.version ?? "?"} · provider ${PROVIDER_ID} · ` +
        `maxRewrites ${opts.maxRewritesPerResponse} · timeout ${opts.rewriteTimeoutMs}ms · attempts ${opts.maxAttempts}`,
    );
    if (!opts.enabled) {
      log("disabled via options — no hooks registered");
      return;
    }

    const allowlist = new Set([...defaultAllowlist(), ...opts.allowlist.map((w) => w.toLowerCase())]);
    const telemetry = opts.telemetryFile ? makeTelemetry(opts.telemetryFile) : null;

    // sessionID -> captured request context (language + endpoint + model id)
    const pending = new Map<string, Pending>();
    const remember = (sessionID: string, p: Pending) => {
      if (pending.size >= 128) {
        const first = pending.keys().next().value;
        if (first !== undefined) pending.delete(first);
      }
      pending.set(sessionID, p);
    };

    // --- request hook: capture expected language + rewrite endpoint ----------
    await ctx.session.hook(
      "http.request",
      async (event: any) => {
        if (event.kind !== "primary") return;
        const url: string = event.request?.url ?? "";
        if (!url.includes("/chat/completions")) return;
        try {
          // The body is a one-shot stream: clone before reading (docs-sanctioned).
          const clone = event.request.clone();
          const body = JSON.parse(await clone.text());
          const info = detectLanguage(lastUserText(body.messages));
          if (info.dominant === "none") {
            pending.delete(event.sessionID); // too few letters to judge — pass through
            return;
          }
          remember(event.sessionID, {
            info,
            url: opts.rewriteURL || url,
            modelId: typeof event.model?.id === "string" ? event.model.id : "qwen4-35b",
          });
        } catch (e) {
          log(`request hook error (pass-through): ${e instanceof Error ? e.message : String(e)}`);
          pending.delete(event.sessionID);
        }
      },
      { providerID: PROVIDER_ID },
    );

    // --- response hook: wrap the stream / buffer path -------------------------
    await ctx.session.hook(
      "http.response",
      async (event: any) => {
        if (event.kind !== "primary") return;
        const p = pending.get(event.sessionID) as Pending | undefined;
        pending.delete(event.sessionID);
        if (!p) return;
        const resp: Response = event.response;
        if (resp.status !== 200 || !resp.body) return;
        const ct = resp.headers.get("content-type") ?? "";
        const sid = short(event.sessionID);
        const logLine = (m: string) => log(`[${sid}] ${m}`);
        const cfg: RewriteCfg = {
          url: p.url,
          modelId: p.modelId,
          timeoutMs: opts.rewriteTimeoutMs,
          maxAttempts: opts.maxAttempts,
          allowlist,
          log: logLine,
        };

        if (ct.includes("text/event-stream")) {
          const started = Date.now();
          const stats: RespStats = { rewrites: 0, fixed: 0 };
          const counts = emptyCounts();
          const fixer = new SseFixer({
            info: p.info,
            allowlist,
            maxRewrites: opts.maxRewritesPerResponse,
            log: logLine,
            fallbackModelId: p.modelId,
          });
          const enc = new TextEncoder();
          const dec = new TextDecoder();

          const emitUnits = async (units: FixUnit[], controller: ReadableStreamDefaultController<Uint8Array>) => {
            for (const u of units) {
              if (u.t === "raw") {
                controller.enqueue(enc.encode(u.sse));
                continue;
              }
              let out = u.text;
              if (u.bits.length > 0) {
                addBits(counts, u.bits);
                const { lead, trail, core } = splitCore(u.text);
                if (core.length > 0) {
                  stats.rewrites++;
                  const res = await fixSentence(core, u.bits, p.info, cfg);
                  if (res.changed) {
                    stats.fixed++;
                    logLine(
                      `fix: ${JSON.stringify(core)} -> ${JSON.stringify(res.text)} ` +
                        `(bits: ${u.bits.join(", ")}; attempts ${res.attempts})`,
                    );
                  }
                  out = lead + res.text + trail;
                }
              }
              controller.enqueue(enc.encode(deltaSse(fixer, out)));
            }
          };

          const ts = new TransformStream<Uint8Array, Uint8Array>({
            async transform(chunk: Uint8Array, controller: ReadableStreamDefaultController<Uint8Array>) {
              try {
                const units = fixer.feed(dec.decode(chunk, { stream: true }));
                await emitUnits(units, controller);
              } catch (e) {
                // fail-open: log and keep the stream alive (remaining input passes raw)
                logLine(`transform error: ${e instanceof Error ? e.message : String(e)}`);
              }
            },
            async flush(controller: ReadableStreamDefaultController<Uint8Array>) {
              try {
                const units = fixer.finish();
                await emitUnits(units, controller);
                const tail = dec.decode();
                if (tail) controller.enqueue(enc.encode(tail));
              } catch (e) {
                logLine(`flush error: ${e instanceof Error ? e.message : String(e)}`);
              }
            },
          });

          // Pump the provider's response into the transform. NOTE: the consumer
          // typically CANCELS the readable side right after [DONE] (TransformStream
          // then skips flush), so the summary is logged from the pump's
          // completion handler, which always runs.
          const reader = resp.body.getReader();
          const writer = ts.writable.getWriter();
          void (async () => {
            try {
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                await writer.write(value);
              }
              await writer.close();
            } catch {
              try {
                await writer.abort();
              } catch {}
              try {
                await reader.cancel();
              } catch {}
            }
            logLine(
              `resp lang=${p.info.lang}/${p.info.dominant} segments=${fixer.stats.segments} dirty=${fixer.stats.dirty} ` +
                `rewrites=${stats.rewrites} fixed=${stats.fixed} ms=${Date.now() - started}`,
            );
            if (telemetry && fixer.stats.dirty > 0) {
              telemetry({
                lang: p.info.lang,
                dominant: p.info.dominant,
                segments: fixer.stats.segments,
                dirty: fixer.stats.dirty,
                rewrites: stats.rewrites,
                fixed: stats.fixed,
                bits: counts,
                ms: Date.now() - started,
              });
            }
          })();

          event.response = new Response(ts.readable, {
            status: resp.status,
            statusText: resp.statusText,
            headers: resp.headers,
          });
        } else if (ct.includes("application/json")) {
          // Non-streaming: buffer, fix sentence-wise, re-serialize. resp.text()
          // consumes the one-shot body, so the response is ALWAYS replaced.
          const started = Date.now();
          const text = await resp.text().catch(() => "");
          let finalText = text;
          try {
            const body = JSON.parse(text);
            const content = body?.choices?.[0]?.message?.content;
            if (typeof content === "string" && content.length > 0) {
              const counts = emptyCounts();
              const res = await fixPlainText(content, p, cfg, opts.maxRewritesPerResponse, logLine, counts);
              if (res.text !== content) {
                body.choices[0].message.content = res.text;
                finalText = JSON.stringify(body);
              }
              if (telemetry && res.dirty > 0) {
                telemetry({ lang: p.info.lang, dominant: p.info.dominant, segments: res.segments, dirty: res.dirty, rewrites: res.rewrites, fixed: res.fixed, bits: counts, ms: Date.now() - started });
              }
            }
          } catch (e) {
            logLine(`json path error (pass-through): ${e instanceof Error ? e.message : String(e)}`);
          }
          event.response = new Response(finalText, {
            status: resp.status,
            statusText: resp.statusText,
            headers: resp.headers,
          });
        }
      },
      { providerID: PROVIDER_ID },
    );
  },
});

/** Synthesized SSE delta chunk carrying fixed text. */
function deltaSse(fixer: SseFixer, text: string): string {
  const tpl = fixer.chunkTemplate;
  const chunk = {
    id: tpl?.id ?? "chatcmpl-langfix",
    object: "chat.completion.chunk",
    created: tpl?.created ?? Math.floor(Date.now() / 1000),
    model: tpl?.model ?? fixer.fallbackModelId,
    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
  };
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

interface PlainFixResult {
  text: string;
  segments: number;
  dirty: number;
  rewrites: number;
  fixed: number;
}

/** Sentence-wise fix of a whole non-streaming answer. */
async function fixPlainText(
  content: string,
  p: Pending,
  cfg: RewriteCfg,
  maxRewrites: number,
  logLine: (m: string) => void,
  counts: BitCounts,
): Promise<PlainFixResult> {
  const segments = splitSegments(content);
  if (segments.length === 0) return { text: content, segments: 0, dirty: 0, rewrites: 0, fixed: 0 };
  let out = "";
  let dirty = 0;
  let rewrites = 0;
  let fixed = 0;
  for (const seg of segments) {
    const bits = foreignBits(seg, p.info, cfg.allowlist);
    if (bits.length === 0) {
      out += seg;
      continue;
    }
    addBits(counts, bits);
    dirty++;
    if (dirty > maxRewrites) {
      logLine(`rewrite budget exhausted (${maxRewrites}) — passing dirty segment as-is`);
      out += seg;
      continue;
    }
    const { lead, trail, core } = splitCore(seg);
    if (core.length === 0) {
      out += seg;
      continue;
    }
    rewrites++;
    const res = await fixSentence(core, bits, p.info, cfg);
    if (res.changed) {
      fixed++;
      logLine(`fix: ${JSON.stringify(core)} -> ${JSON.stringify(res.text)} (bits: ${bits.join(", ")}; attempts ${res.attempts})`);
    }
    out += lead + res.text + trail;
  }
  return { text: out, segments: segments.length, dirty, rewrites, fixed };
}