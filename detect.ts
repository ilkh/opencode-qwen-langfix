// qwen-langfix — language + foreign-fragment detection.
//
// Method ported from "Qwen 4 Chinese Characters: A Fix Tested in 15 Languages"
// (lowvramlab.com/notes/qwen-4-chinese-characters-fix): flag CJK characters,
// letters from the wrong alphabet, and Latin words in non-Latin answers, with
// an allow-list for product/tech names. The article's sample script was written
// for Ukrainian; this port generalizes per detected script:
//
//   - dominant script of the LAST USER MESSAGE decides the expected language
//     family (Cyrillic -> ru/uk, Latin -> latin-generic, CJK -> other, ...);
//   - ambiguous Cyrillic defaults to Russian (this deployment's language);
//   - per-family extras: Russian answers flag Ukrainian-only letters
//     (і ї є ґ); Ukrainian answers flag Russian-only letters (ы э ъ ё);
//   - Latin words (3+ chars) are foreign in non-Latin answers unless allowed:
//     allow-list, ALL-CAPS acronyms (<=5 chars), camelCase identifiers, or
//     function-call adjacency (word followed by "(").
//
// Pure module — no plugin/runtime imports, unit-testable.

export type Lang = "ru" | "uk" | "latin" | "other";
export type ScriptFamily = "cyr" | "lat" | "cjk" | "greek" | "arabic" | "thai" | "none";

export interface ScriptInfo {
  /** Target language family for the answer. */
  readonly lang: Lang;
  /** Dominant script family of the triggering user message. */
  readonly dominant: ScriptFamily;
  /**
   * True when the dominant CJK family came with kana or hangul (ja/ko style):
   * then Latin words inside the answer are treated as foreign too (the
   * article's Japanese case). Pure-Chinese answers keep Latin words as normal.
   */
  readonly latInCjk: boolean;
}

// --- script ranges -----------------------------------------------------------

const RE_CJK_RUN = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF]+/g;
const RE_CYR_RUN = /[\u0400-\u04FF\u0500-\u052F]+/g;
const RE_GREEK_RUN = /[\u0370-\u03FF\u1F00-\u1FFF]+/g;
const RE_ARABIC_RUN = /[\u0600-\u06FF]+/g;
const RE_THAI_RUN = /[\u0E00-\u0E7F]+/g;
// Scripts beyond the article's set. Qwen4 leaks were also seen in these
// (2026-12-17: "देखай" slipped past a Russian answer — Devanagari is not in
// the article's CJK/Greek/Arabic/Thai coverage). None of these can be a
// dominant script (countScripts does not count them), so a run of 2+ chars
// is always foreign in an answer with a known dominant script.
const RE_OTHER_SCRIPT_RUN = /[\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Myanmar}\p{Script=Khmer}\p{Script=Lao}\p{Script=Hebrew}\p{Script=Georgian}\p{Script=Armenian}\p{Script=Ethiopic}]+/gu;
// Latin "words" of 3+ chars (letters, hyphen, apostrophe) — the article's rule.
// The letter class covers the same Latin ranges countScripts() counts: ASCII +
// Latin-1/Extended diacritics (00C0–024F) + Latin Extended Additional
// (1E00–1EFF). The original ASCII-only class matched NO letters inside
// diacritic words ("tão" leaked whole past a Russian answer — 2026-12-17
// live incident) and matched stray fragments ("café" -> "caf").
const RE_LATIN_WORD = /[A-Za-z\u00C0-\u024F\u1E00-\u1EFF][A-Za-z\u00C0-\u024F\u1E00-\u1EFF'-]{2,}/g;
// Ukrainian-only letters (never in Russian) / Russian-only letters (article's set).
const RE_UK_ONLY = /[іїєґІЇЄҐ]+/g;
const RE_RU_ONLY = /[ыэъёЫЭЪЁ]+/g;
// Macedonian/Serbian/Bulgarian + Belarusian letters that never occur in modern
// Russian (all U+0400–U+04FF, verified none is in the 33-letter Russian
// alphabet; zero false positives on clean Russian). A Macedonian tail leaks
// INSIDE the Cyrillic script, so the run-level detectors skip it — only
// letter-level rules see it (user example 1.1.4: "своја сесија" slipped past).
const RE_SSLAV_ONLY = /[јљЊћЏѓќѕѝўЈЉЊЋЏЂЌЅЃЍЎ]+/g;
// Hybrid-word detection: a maximal run of letters (any script). A run mixing
// two or more scripts ("технической", "каksleep", "рivalизировали") is one
// leaked token that the per-script run detectors split into pieces — Qwen4
// glues a foreign word onto a native ending, so the whole token is the unit to
// fix. A filler replaces a hybrid span before the run/word detectors run.
const RE_LETTER_RUN = /[\p{L}]+/gu;
const HYBRID_FILLER = "\u00B7"; // middle dot: not a letter, matches no script

// --- allow-list ----------------------------------------------------------------

// Seed list: the article's eight plus common tech/product names for a coding
// assistant. Grow it from the log (flagged-but-kept words) via options.allowlist.
export const DEFAULT_ALLOWLIST: string[] = [
  "windows", "linux", "gpu", "vram", "ssd", "usb", "wi-fi", "vpn", // article's set
  "api", "http", "https", "url", "json", "xml", "yaml", "toml", "csv", "pdf", "sql",
  "cpu", "ram", "rom", "bios", "uefi", "os", "ui", "ux", "cli", "gui", "sdk", "ide",
  "tui", "sse", "mcp", "llm", "ai", "ml", "tpu", "npu",
  "npm", "node", "nodejs", "bun", "deno", "python", "rust", "golang", "java",
  "kotlin", "swift", "typescript", "javascript", "react", "vue", "angular",
  "svelte", "next", "nuxt", "vite", "webpack", "esbuild", "npx", "yarn", "pnpm",
  "pip", "cargo", "gradle", "maven", "docker", "kubernetes", "k8s", "ansible",
  "terraform", "vagrant", "git", "github", "gitlab", "stackoverflow", "discord",
  "telegram", "slack", "zoom", "teams", "office", "excel", "chrome", "firefox",
  "safari", "edge", "brave", "opera", "tor", "internet", "web", "website", "blog",
  "email", "gmail", "google", "youtube", "aws", "azure", "gcp", "cloud",
  "server", "cloudflare", "vscode", "vim", "neovim", "emacs", "bash", "zsh",
  "shell", "powershell", "terminal", "console", "debugger", "debug", "trace",
  "span", "metrics", "monitoring", "dashboard", "grafana", "prometheus",
  "frontend", "backend", "fullstack", "mobile", "android", "ios", "iphone",
  "ipad", "macos", "ubuntu", "debian", "fedora", "arch", "centos", "alpine",
  "nixos", "freebsd", "ryzen", "intel", "nvidia", "geforce", "rtx", "gtx",
  "quadro", "tesla", "titan", "jetson", "raspberry", "cortex", "threadripper",
  "x86", "x64", "arm64", "aarch64", "riscv", "pcie", "sata", "nvme", "thunderbolt",
  "hdmi", "displayport", "ethernet", "lan", "wan", "nas", "ddr4", "ddr5",
  "llama", "cpp", "openai", "anthropic", "claude", "qwen", "gemini", "deepseek",
  "mistral", "chatgpt", "copilot", "ollama", "vllm", "lmstudio", "strata",
  "basalt", "opencode", "markdown", "regex", "emoji", "readme",
  // Smart-home firmware ecosystem (user example 1.1.5: a Tuya/Beken/ESP lamp
  // flashing table — these product names are legitimate content, not leaks).
  "beken", "openbeken", "tasmota", "esphome", "tuya",
];

export function defaultAllowlist(): Set<string> {
  return new Set(DEFAULT_ALLOWLIST.map((w) => w.toLowerCase()));
}

// --- masking -------------------------------------------------------------------

/**
 * Mask everything that must never be checked for foreign fragments:
 * fenced code blocks, inline code spans, bracketed glosses
 * (the article: "(Rayleigh scattering)" is a normal gloss), and URLs.
 *
 * When `dominant` is given, a parenthesised span containing characters of
 * the dominant script is NOT a gloss but prose with something glued in, and
 * stays visible so a stray foreign word inside it gets flagged (user example
 * 1.1.2: "(и, скорее всего, искажения junto с ней)" leaked past the blanket
 * gloss mask). Pure-foreign glosses keep masking as before.
 */
export function maskForCheck(sentence: string, dominant?: string): string {
  let t = sentence;
  t = t.replace(/```[\s\S]*?```/g, " "); // fenced blocks (complete)
  t = t.replace(/```[\s\S]*$/g, " "); // unclosed fence at end
  t = t.replace(/`[^`\n]*`/g, " "); // inline code spans (same line)
  t = t.replace(/\([^()]{0,80}\)/g, (m) => (dominant && scriptGroups(m).has(dominant) ? m : " "));
  t = t.replace(/\S*:\/\/\S+/g, " "); // URLs
  return t;
}

// --- language detection ----------------------------------------------------------

const RE_REMINDER = /<(system-reminder|reminder)\b[^>]*>[\s\S]*?(<\/\1\s*>|$)/gi;

/** Strip <system-reminder>-style injected blocks from a user message. */
export function stripReminders(text: string): string {
  return text.replace(RE_REMINDER, " ");
}

/**
 * Text of the last user message from an OpenAI-format messages array.
 * Handles string content and part arrays (text parts only), reminders stripped.
 */
export function lastUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: unknown; content?: unknown } | null;
    if (!m || m.role !== "user") continue;
    const c = m.content;
    if (typeof c === "string") return stripReminders(c);
    if (Array.isArray(c)) {
      const parts: string[] = [];
      for (const p of c) {
        const part = p as { type?: unknown; text?: unknown } | null;
        if (part && part.type === "text" && typeof part.text === "string") parts.push(part.text);
      }
      return stripReminders(parts.join("\n"));
    }
  }
  return "";
}

interface ScriptCounts {
  cyr: number;
  lat: number;
  cjk: number; // han + kana + hangul
  kana: number;
  hangul: number;
  greek: number;
  arabic: number;
  thai: number;
}

function countScripts(text: string): ScriptCounts {
  const n: ScriptCounts = { cyr: 0, lat: 0, cjk: 0, kana: 0, hangul: 0, greek: 0, arabic: 0, thai: 0 };
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if ((c >= 0x0400 && c <= 0x052f)) n.cyr++;
    else if (
      (c >= 0x0041 && c <= 0x005a) ||
      (c >= 0x0061 && c <= 0x007a) ||
      (c >= 0x00c0 && c <= 0x024f) ||
      (c >= 0x1e00 && c <= 0x1eff)
    )
      n.lat++;
    else if (c >= 0x3040 && c <= 0x30ff) {
      n.kana++;
      n.cjk++;
    } else if ((c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff)) n.cjk++;
    else if (c >= 0xac00 && c <= 0xd7af) {
      n.hangul++;
      n.cjk++;
    } else if ((c >= 0x0370 && c <= 0x03ff) || (c >= 0x1f00 && c <= 0x1fff)) n.greek++;
    else if (c >= 0x0600 && c <= 0x06ff) n.arabic++;
    else if (c >= 0x0e00 && c <= 0x0e7f) n.thai++;
  }
  return n;
}

function cyrInfo(masked: string): ScriptInfo {
  // Russian-only letters present -> ru; else Ukrainian-only letters -> uk;
  // else default ru (this deployment). ы/э/ъ never appear in Ukrainian,
  // і/ї/є/ґ never in Russian (the article's letter sets).
  if (/[ыэъЫЭЪ]/.test(masked)) return { lang: "ru", dominant: "cyr", latInCjk: false };
  if (/[іїєґІЇЄҐ]/.test(masked)) return { lang: "uk", dominant: "cyr", latInCjk: false };
  return { lang: "ru", dominant: "cyr", latInCjk: false };
}

/**
 * Detect the expected language family from the triggering user message.
 * Code/glosses/URLs are masked before counting so technical chat doesn't
 * skew the dominant script. Returns dominant "none" when there are too few
 * letters (< 2) to judge — callers must then pass responses through.
 */
export function detectLanguage(text: string): ScriptInfo {
  const masked = maskForCheck(text);
  const n = countScripts(masked);
  const total = n.cyr + n.lat + n.cjk + n.greek + n.arabic + n.thai;
  if (total < 2) return { lang: "other", dominant: "none", latInCjk: false };

  const others = Math.max(n.greek, n.arabic, n.thai);
  // Exact cyr/lat ties resolve to Cyrillic (this deployment's language).
  if (n.cyr >= n.lat && n.cyr > 0 && n.cyr >= n.cjk && n.cyr >= others) return cyrInfo(masked);
  if (n.lat > 0 && n.lat > n.cyr && n.lat >= n.cjk && n.lat >= others) return { lang: "latin", dominant: "lat", latInCjk: false };
  if (n.cjk > 0 && n.cjk >= Math.max(n.cyr, n.lat, others))
    return { lang: "other", dominant: "cjk", latInCjk: n.kana + n.hangul > 0 };
  if (n.greek > 0 && n.greek >= Math.max(n.cyr, n.lat, n.cjk, n.arabic, n.thai))
    return { lang: "other", dominant: "greek", latInCjk: false };
  if (n.arabic > 0 && n.arabic >= Math.max(n.cyr, n.lat, n.cjk, n.greek, n.thai))
    return { lang: "other", dominant: "arabic", latInCjk: false };
  if (n.thai > 0 && n.thai >= Math.max(n.cyr, n.lat, n.cjk, n.greek, n.arabic))
    return { lang: "other", dominant: "thai", latInCjk: false };
  return { lang: "other", dominant: "none", latInCjk: false };
}

// --- foreign-fragment detection -----------------------------------------------------

/** Coarse script groups present in a string (for hybrid-word detection). */
function scriptGroups(run: string): Set<string> {
  const g = new Set<string>();
  if (/[\p{Script=Latin}]/u.test(run)) g.add("lat");
  if (/[\p{Script=Cyrillic}]/u.test(run)) g.add("cyr");
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(run)) g.add("cjk");
  if (/[\p{Script=Greek}]/u.test(run)) g.add("greek");
  if (/[\p{Script=Arabic}]/u.test(run)) g.add("arabic");
  if (/[\p{Script=Thai}]/u.test(run)) g.add("thai");
  // any letter outside the groups above (Devanagari, Armenian, Hebrew, ...)
  if (/[^\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Greek}\p{Script=Arabic}\p{Script=Thai}]/u.test(run)) g.add("other");
  return g;
}

export type BitType = "cjk" | "latin" | "cyr" | "greek" | "arabic" | "thai" | "hybrid" | "other";

/** Classify a detected bit by leak type (telemetry). */
export function classifyBit(bit: string): BitType {
  const g = scriptGroups(bit);
  if (g.size >= 2) return "hybrid";
  switch (g.values().next().value) {
    case "lat": return "latin";
    case "cyr": return "cyr";
    case "cjk": return "cjk";
    case "greek": return "greek";
    case "arabic": return "arabic";
    case "thai": return "thai";
    default: return "other";
  }
}

/**
 * Flag every letter run that mixes two or more scripts as one whole-token bit
 * and mask those spans (HYBRID_FILLER) so the per-script run and Latin-word
 * detectors do not re-flag the pieces. Returns the masked text. Hits carry
 * their start offset so foreignBits() can sort by order of appearance.
 */
function maskHybridRuns(text: string, hits: { start: number; text: string }[]): string {
  const spans: { start: number; end: number; run: string }[] = [];
  for (const m of text.matchAll(RE_LETTER_RUN)) {
    const run = m[0];
    if (scriptGroups(run).size >= 2) spans.push({ start: m.index!, end: m.index! + run.length, run });
  }
  if (spans.length === 0) return text;
  // Hits in order of appearance (left to right)...
  for (const s of spans) hits.push({ start: s.start, text: s.run });
  // ...but mask right-to-left so earlier spans keep valid indices.
  let out = text;
  for (let i = spans.length - 1; i >= 0; i--) {
    const { start, end } = spans[i];
    out = out.slice(0, start) + HYBRID_FILLER.repeat(end - start) + out.slice(end);
  }
  return out;
}

/**
 * Pieces of `sentence` that are not in the target language (article's
 * foreign_bits, generalized). Empty array = clean sentence.
 * `allowlist` must be pre-lowercased.
 */
export function foreignBits(sentence: string, info: ScriptInfo, allowlist: Set<string>): string[] {
  if (info.dominant === "none") return [];
  let masked = maskForCheck(sentence, info.dominant);
  const dom = info.dominant;
  // Every detector below reports hits with their start offset inside `masked`.
  // The passes run in script-class order (hybrids, CJK, cyr, greek, ..., latin
  // words), which is NOT text order, so hits are sorted by offset before being
  // returned (1.1.1: "backwards и αλφα" used to come out ["αλφα","backwards"]).
  const hits: { start: number; text: string }[] = [];

  // 0. Hybrid tokens (a letter run mixing two or more scripts) — flagged as one
  //    whole-token bit, span masked so the run/word detectors below don't
  //    re-flag the pieces. Skipped for a CJK dominant: Han+Kana+Hangul mixes
  //    are normal Japanese/Korean. The filler is length-preserving, so offsets
  //    stay valid for every detector below.
  if (dom !== "cjk") masked = maskHybridRuns(masked, hits);

  // 1. Runs of foreign scripts. CJK-family runs are always foreign unless the
  //    dominant family is CJK. Other non-Latin scripts need length >= 2 (a
  //    single Greek letter as a symbol is not a leak — the article's test rule).
  if (dom !== "cjk") for (const m of masked.matchAll(RE_CJK_RUN)) hits.push({ start: m.index!, text: m[0] });
  if (dom !== "cyr") for (const m of masked.matchAll(RE_CYR_RUN)) if (m[0].length >= 2) hits.push({ start: m.index!, text: m[0] });
  if (dom !== "greek") for (const m of masked.matchAll(RE_GREEK_RUN)) if (m[0].length >= 2) hits.push({ start: m.index!, text: m[0] });
  if (dom !== "arabic") for (const m of masked.matchAll(RE_ARABIC_RUN)) if (m[0].length >= 2) hits.push({ start: m.index!, text: m[0] });
  if (dom !== "thai") for (const m of masked.matchAll(RE_THAI_RUN)) if (m[0].length >= 2) hits.push({ start: m.index!, text: m[0] });
  // 1b. Uncovered scripts (Devanagari etc.): foreign in every answer with a
  //     known dominant script (dom === "none" already returned above).
  for (const m of masked.matchAll(RE_OTHER_SCRIPT_RUN)) if (m[0].length >= 2) hits.push({ start: m.index!, text: m[0] });

  // 2. Latin words are foreign in non-Latin answers (article's rule), unless
  //    allowed. In pure-Chinese answers (dominant cjk, no kana/hangul) Latin
  //    brand names are normal and stay unflagged.
  const flagLatinWords = dom !== "lat" && (dom !== "cjk" || info.latInCjk);
  if (flagLatinWords) {
    for (const m of masked.matchAll(RE_LATIN_WORD)) {
      const w = m[0];
      const after = masked[m.index! + w.length];
      if (after === "(") continue; // function-call adjacency: code identifier
      if (isAllowedWord(w, allowlist)) continue;
      hits.push({ start: m.index!, text: w });
    }
  }

  // 3. Letter-level rules inside the expected script (Cyrillic).
  if (dom === "cyr") {
    if (info.lang === "ru") {
      for (const m of masked.matchAll(RE_UK_ONLY)) hits.push({ start: m.index!, text: m[0] });
      for (const m of masked.matchAll(RE_SSLAV_ONLY)) hits.push({ start: m.index!, text: m[0] });
    }
    if (info.lang === "uk") for (const m of masked.matchAll(RE_RU_ONLY)) hits.push({ start: m.index!, text: m[0] });
  }

  // Order of appearance (left to right); the same text twice collapses to one bit.
  hits.sort((a, b) => a.start - b.start);
  const bits: string[] = [];
  const seen = new Set<string>();
  for (const h of hits) {
    if (seen.has(h.text)) continue;
    seen.add(h.text);
    bits.push(h.text);
  }
  return bits;
}

/** Allow-list + heuristics: is this Latin word allowed to stay? */
export function isAllowedWord(word: string, allowlist: Set<string>): boolean {
  if (allowlist.has(word.toLowerCase())) return true;
  // ALL-CAPS acronym, <= 5 chars, >= 2 letters (RTX, DNS, API).
  if (word.length <= 5 && word === word.toUpperCase() && (word.match(/[A-Za-z]/g) ?? []).length >= 2) return true;
  // camelCase/PascalCase identifier with an uppercase after the first char
  // (parseConfig, iPhone, llamaCPP) — code-ish, let it stay.
  if (/^[a-z0-9][A-Za-z0-9]*[A-Z][A-Za-z0-9]*$/.test(word)) return true;
  return false;
}