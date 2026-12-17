// qwen-langfix — SSE sentence buffering.
//
// Wraps the provider's text/event-stream: content deltas are held until a
// sentence boundary (the article's streaming rule: "hold each sentence until
// it ends, check it, and then send it" — one sentence of delay), everything
// else (keep-alive comments, role/reasoning/tool-call deltas, finish chunk,
// usage, [DONE]) passes through verbatim.
//
// Invariants:
//   - concatenating every emitted sentence unit's text reproduces the model's
//     content text exactly (no loss, no duplication);
//   - code fences and inline code spans never split, and their contents are
//     masked before checking (maskForCheck);
//   - any parse anomaly switches the stream to verbatim passthrough (fail-open).

import { foreignBits, type ScriptInfo } from "./detect.ts";

export type FixUnit =
  | { t: "raw"; sse: string } // verbatim SSE line(s) to emit
  | { t: "sentence"; text: string; bits: string[] }; // content text to emit as one delta (bits empty -> emit as-is)

export interface SseFixerOptions {
  info: ScriptInfo;
  allowlist: Set<string>;
  maxRewrites: number;
  log: (msg: string) => void;
  /** Model id fallback for synthesized delta chunks (from the hook event). */
  fallbackModelId?: string;
}

export interface ChunkTemplate {
  id: string;
  created: number;
  model: string;
}

const TERMINATORS = new Set([".", "!", "?", "\u2026"]);
// Closing quotes/brackets that belong to the sentence after its terminator.
const CLOSERS = new Set(["\u00BB", '"', "'", ")", "]", "\u201D", "\u2019", "\u300F", "\u300D", "\u3011", "\u3009", "\u300B"]);

interface ScanResult {
  /** Complete sentence segments; concatenation + rest === input. */
  segments: string[];
  /** Trailing incomplete text (no boundary found yet). */
  rest: string;
}

/**
 * Scan content for complete sentence segments. Pure function of the input:
 * fence/code-span state is recomputed from the text itself, so callers may
 * rescan a growing buffer from position 0 after each delta.
 *
 * Boundary rules:
 *   - a run of . ! ? … (+ optional closers) followed by whitespace or end;
 *   - a newline (paragraph/list boundary);
 *   - never inside a ``` fence or an inline `code` span (spans reset at \n);
 *   - "3.14"-style decimals are not boundaries.
 */
export function scanComplete(content: string): ScanResult {
  const segments: string[] = [];
  const n = content.length;
  let i = 0;
  let segStart = 0;
  let fenceOpen = false;
  let inCodeSpan = false;
  let btRun = 0;
  while (i < n) {
    const ch = content[i]!;
    if (ch === "`") {
      btRun++;
      i++;
      continue;
    }
    if (btRun > 0) {
      if (btRun >= 3) fenceOpen = !fenceOpen;
      else inCodeSpan = !inCodeSpan;
      btRun = 0;
    }
    if (ch === "\n") {
      inCodeSpan = false; // inline spans do not cross lines
      if (!fenceOpen && i > segStart) {
        segments.push(content.slice(segStart, i));
        segStart = i;
      }
      i++;
      continue;
    }
    if (!fenceOpen && !inCodeSpan && TERMINATORS.has(ch)) {
      let j = i;
      while (j < n && TERMINATORS.has(content[j]!)) j++;
      let k = j;
      while (k < n && CLOSERS.has(content[k]!)) k++;
      const prevCh = i > 0 ? content[i - 1]! : "";
      const afterCh = k < n ? content[k]! : "";
      const isDecimal = prevCh >= "0" && prevCh <= "9" && afterCh >= "0" && afterCh <= "9";
      if (!isDecimal && (afterCh === "" || /\s/.test(afterCh))) {
        segments.push(content.slice(segStart, k));
        segStart = k;
        i = k;
        continue;
      }
      i = j; // not a boundary; skip past the whole terminator run
      continue;
    }
    i++;
  }
  return { segments, rest: content.slice(segStart) };
}

/** Split whole text into sentence segments (non-streaming path + tests). */
export function splitSegments(text: string): string[] {
  const scan = scanComplete(text);
  const out = [...scan.segments];
  if (scan.rest) out.push(scan.rest);
  return out;
}

/** Split a segment into leading whitespace + core + trailing whitespace. */
export function splitCore(text: string): { lead: string; trail: string; core: string } {
  const lead = text.match(/^\s*/)?.[0] ?? "";
  const trail = text.match(/\s*$/)?.[0] ?? "";
  const coreEnd = Math.max(text.length - trail.length, lead.length);
  return { lead, trail, core: text.slice(lead.length, coreEnd) };
}

export class SseFixer {
  private lineBuf = "";
  private content = "";
  private template: ChunkTemplate | null = null;
  private passthrough = false;
  private finished = false;
  private dirty = 0;

  readonly stats = { segments: 0, dirty: 0, budgetSkips: 0 };

  private readonly opts: SseFixerOptions;

  constructor(opts: SseFixerOptions) {
    this.opts = opts;
  }

  /** Template for synthesized delta chunks (captured from the first chunk). */
  get chunkTemplate(): ChunkTemplate | null {
    return this.template;
  }

  get fallbackModelId(): string {
    return this.opts.fallbackModelId ?? "qwen4-35b";
  }

  /** Feed decoded text (may contain partial lines). Returns units to emit, in order. */
  feed(text: string): FixUnit[] {
    const units: FixUnit[] = [];
    this.lineBuf += text;
    let nl: number;
    while ((nl = this.lineBuf.indexOf("\n")) !== -1) {
      const line = this.lineBuf.slice(0, nl);
      this.lineBuf = this.lineBuf.slice(nl + 1);
      this.feedLine(line, units);
    }
    return units;
  }

  /** End of stream: process a trailing partial line, flush remaining content. */
  finish(): FixUnit[] {
    const units: FixUnit[] = [];
    if (this.finished) return units;
    this.finished = true;
    if (this.lineBuf.length > 0) {
      const line = this.lineBuf;
      this.lineBuf = "";
      this.feedLine(line, units);
    }
    units.push(...this.flushContent());
    return units;
  }

  private feedLine(rawLine: string, units: FixUnit[]) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (this.passthrough) {
      units.push({ t: "raw", sse: rawLine + "\n" });
      return;
    }
    if (line === "") {
      units.push({ t: "raw", sse: "\n" }); // event separator
      return;
    }
    if (line.startsWith(":")) {
      units.push({ t: "raw", sse: rawLine + "\n" }); // comment / keep-alive
      return;
    }
    if (!line.startsWith("data:")) {
      units.push({ t: "raw", sse: rawLine + "\n" }); // unknown SSE field — verbatim
      return;
    }
    const data = line.startsWith("data: ") ? line.slice(6) : line.slice(5);
    if (data.trim() === "[DONE]") {
      units.push(...this.flushContent());
      units.push({ t: "raw", sse: rawLine + "\n" });
      this.passthrough = true; // nothing meaningful follows [DONE]
      return;
    }
    let chunk: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(data);
      if (typeof parsed !== "object" || parsed === null) throw new Error("not an object");
      chunk = parsed as Record<string, unknown>;
    } catch {
      this.opts.log(`sse parse error — passthrough: ${data.slice(0, 80)}`);
      units.push(...this.flushContent());
      this.passthrough = true;
      units.push({ t: "raw", sse: rawLine + "\n" });
      return;
    }
    const choices = Array.isArray(chunk.choices) ? (chunk.choices as Record<string, unknown>[]) : null;
    if (!choices || choices.length === 0) {
      // usage-only / empty chunk: flush pending content first, then verbatim
      units.push(...this.flushContent());
      units.push({ t: "raw", sse: rawLine + "\n" });
      return;
    }
    const choice = choices[0]!;
    if (choice.index !== undefined && choice.index !== 0) {
      // multi-choice stream: don't touch it
      units.push(...this.flushContent());
      this.passthrough = true;
      units.push({ t: "raw", sse: rawLine + "\n" });
      return;
    }
    const deltaRaw = choice.delta;
    const delta: Record<string, unknown> =
      typeof deltaRaw === "object" && deltaRaw !== null ? (deltaRaw as Record<string, unknown>) : {};
    const contentDelta = typeof delta.content === "string" ? (delta.content as string) : "";
    const hasContent = contentDelta.length > 0;
    if (!this.template && (hasContent || typeof delta.role === "string")) {
      this.template = {
        id: typeof chunk.id === "string" ? chunk.id : "chatcmpl-langfix",
        created: typeof chunk.created === "number" ? chunk.created : Math.floor(Date.now() / 1000),
        model: typeof chunk.model === "string" ? chunk.model : this.fallbackModelId,
      };
    }
    if (hasContent) {
      this.content += contentDelta;
      const scan = scanComplete(this.content);
      for (const seg of scan.segments) units.push(this.sentenceUnit(seg));
      this.content = scan.rest;
    }
    const isTerminal = choice.finish_reason != null || delta.tool_calls != null || delta.function_call != null || chunk.usage != null;
    // A terminal chunk (finish_reason / tool_calls / usage) ends the prose:
    // flush the buffered tail as final sentence unit(s) BEFORE it is emitted.
    if (isTerminal) units.push(...this.flushContent());
    if (hasContent) {
      // content is buffered; re-emit the chunk without it (no duplication) —
      // or drop the chunk entirely when nothing else remains in it.
      const deltaRest: Record<string, unknown> = { ...delta };
      delete deltaRest.content;
      const keep = Object.keys(deltaRest).length > 0 || choice.finish_reason != null || chunk.usage != null;
      if (keep) {
        const chunkRest = { ...chunk, choices: [{ ...choice, delta: deltaRest }] };
        units.push({ t: "raw", sse: `data: ${JSON.stringify(chunkRest)}\n` });
      }
    } else {
      units.push({ t: "raw", sse: rawLine + "\n" });
    }
  }

  private sentenceUnit(text: string): FixUnit {
    this.stats.segments++;
    if (this.passthrough) return { t: "sentence", text, bits: [] };
    const bits = foreignBits(text, this.opts.info, this.opts.allowlist);
    if (bits.length === 0) return { t: "sentence", text, bits: [] };
    if (this.dirty >= this.opts.maxRewrites) {
      this.stats.budgetSkips++;
      this.opts.log(
        `rewrite budget exhausted (${this.opts.maxRewrites}) — passing dirty sentence as-is: ${JSON.stringify(text.slice(0, 60))}`,
      );
      return { t: "sentence", text, bits: [] };
    }
    this.dirty++;
    this.stats.dirty++;
    return { t: "sentence", text, bits };
  }

  private flushContent(): FixUnit[] {
    if (!this.content) return [];
    const text = this.content;
    this.content = "";
    const scan = scanComplete(text);
    const units: FixUnit[] = [];
    for (const seg of scan.segments) units.push(this.sentenceUnit(seg));
    if (scan.rest) units.push(this.sentenceUnit(scan.rest));
    return units;
  }
}