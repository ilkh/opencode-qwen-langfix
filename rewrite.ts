// qwen-langfix — targeted sentence rewrite.
//
// Ported from the article: send each bad sentence back to the SAME model with
// a short instruction that names the exact wrong pieces ("Name the wrong
// pieces in the prompt" — the article found this materially improves Asian
// languages), then validate the rewrite before using it. Their first version
// without checks let the model add self-notes or repeat sentences; the
// single-line + length + fragment-count checks stopped both.
//
// The rewrite call goes DIRECTLY to the OpenAI-compatible endpoint (the URL
// captured from the session's own request), bypassing the provider stack —
// so it can never recurse through the plugin's own HTTP hooks.

import { classifyBit, foreignBits, type ScriptInfo } from "./detect.ts";

export interface RewriteCfg {
  /** OpenAI-compatible chat/completions URL (same endpoint the session uses). */
  url: string;
  /** Model id for the rewrite call. */
  modelId: string;
  timeoutMs: number;
  maxAttempts: number;
  allowlist: Set<string>;
  log: (msg: string) => void;
}

export interface FixResult {
  /** Fixed core text (=== original core when nothing was accepted). */
  text: string;
  attempts: number;
  changed: boolean;
}

const LANG_NAMES: Record<ScriptInfo["lang"], string> = {
  ru: "Russian",
  uk: "Ukrainian",
  latin: "the same language as the text",
  other: "the same language as the text",
};

/** The article's rewrite prompt, with the wrong pieces named explicitly. */
export function rewritePrompt(info: ScriptInfo, bits: string[]): string {
  const name = LANG_NAMES[info.lang];
  const isSlavic = info.lang === "ru" || info.lang === "uk";
  const target = isSlavic
    ? `fully in ${name}`
    : `fully in ${name} — the answer is written in that language; only the listed pieces are wrong`;
  // Name each bit the way it should be treated. A plain foreign piece is
  // replaced wholesale; a HYBRID bit glues correct target-language text to
  // the foreign leak — naming it wholesale made the model copy the foreign
  // part into the rewrite (observed 1.1.1: "сработал意外意外очно" survived
  // two attempts and leaked to the user).
  const named = bits.map((b) =>
    classifyBit(b) === "hybrid"
      ? `${b} (mixed-script token — keep the correct ${name} words, replace only the foreign characters)`
      : b,
  );
  // Second observed failure mode: the model fixed the CJK leak by substituting
  // an English word ("unexpectedly"). Forbid cross-language substitution.
  const noSwap = isSlavic
    ? `Do not replace a wrong piece with a word in another language — in particular never use Latin-script words; the replacement must be in ${name}.`
    : "Do not replace a wrong piece with a word in another language or alphabet.";
  return (
    `You fix language mixing. Rewrite the user's text ${target}. ` +
    `These pieces are in the wrong language: ${named.join(", ")}. ` +
    `${noSwap} ` +
    "Keep everything else exactly as it is, including Markdown, numbers and names. " +
    "Output only the fixed text."
  );
}

export type Verdict = "strict" | "loose" | "reject";

/**
 * Accept rules (article): still one line, about the same length
 * (0.6–1.4x the original), fewer foreign pieces than before — ideally none.
 * "strict" = zero foreign pieces left; "loose" = fewer than before.
 */
export function validate(
  candidate: string,
  originalCore: string,
  origBits: string[],
  info: ScriptInfo,
  allowlist: Set<string>,
): Verdict {
  if (!candidate) return "reject";
  if (candidate.includes("\n")) return "reject"; // "still one line"
  const ratio = originalCore.length > 0 ? candidate.length / originalCore.length : 0;
  if (ratio < 0.6 || ratio > 1.4) return "reject"; // "about the same length"
  const newBits = foreignBits(candidate, info, allowlist);
  if (newBits.length === 0) return "strict";
  if (newBits.length < origBits.length) return "loose";
  return "reject";
}

/** One rewrite attempt. Returns the stripped content or null on any failure. */
async function fetchRewrite(core: string, prompt: string, cfg: RewriteCfg): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  try {
    const resp = await fetch(cfg.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.modelId,
        stream: false,
        max_tokens: 300,
        temperature: 0.2,
        presence_penalty: 0,
        // the article's settings: no thinking, low temperature, no penalty
        chat_template_kwargs: { enable_thinking: false },
        messages: [
          { role: "system", content: prompt },
          { role: "user", content: core },
        ],
      }),
      signal: controller.signal,
    });
    if (!resp.ok) {
      cfg.log(`rewrite http ${resp.status}: ${(await resp.text().catch(() => "")).slice(0, 120)}`);
      return null;
    }
    const body = (await resp.json()) as { choices?: { message?: { content?: unknown } }[] };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== "string") return null;
    const stripped = content.trim();
    return stripped.length > 0 ? stripped : null;
  } catch (e) {
    cfg.log(`rewrite fetch failed: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fix one sentence core: up to maxAttempts rewrite attempts. A "strict"
 * candidate (no foreign pieces) wins immediately; otherwise the best "loose"
 * candidate (fewer pieces) is kept if any; otherwise the original is returned
 * (fail-open — the answer stays as the model wrote it).
 */
export async function fixSentence(core: string, bits: string[], info: ScriptInfo, cfg: RewriteCfg): Promise<FixResult> {
  const prompt = rewritePrompt(info, bits);
  let bestLoose: string | null = null;
  let bestLooseCount = bits.length;
  for (let attempt = 1; attempt <= cfg.maxAttempts; attempt++) {
    const candidate = await fetchRewrite(core, prompt, cfg);
    if (candidate === null) continue;
    const verdict = validate(candidate, core, bits, info, cfg.allowlist);
    if (verdict === "strict") {
      return { text: candidate, attempts: attempt, changed: candidate !== core };
    }
    if (verdict === "loose") {
      const count = foreignBits(candidate, info, cfg.allowlist).length;
      if (count < bestLooseCount) {
        bestLoose = candidate;
        bestLooseCount = count;
      }
    }
    cfg.log(`rewrite attempt ${attempt} rejected (${verdict}): ${JSON.stringify(candidate.slice(0, 80))}`);
  }
  if (bestLoose !== null) return { text: bestLoose, attempts: cfg.maxAttempts, changed: bestLoose !== core };
  return { text: core, attempts: cfg.maxAttempts, changed: false };
}