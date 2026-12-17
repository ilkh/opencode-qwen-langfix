# opencode-qwen-langfix

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Version](https://img.shields.io/badge/version-1.1.4-blue)

OpenCode V2 plugin that strips foreign-language fragments from Qwen4 answers
on the `mnemonic` provider. Plugin folder name: `qwen-langfix`.

Qwen4-35B-A3B sometimes mixes Chinese characters, English words, or Russian
words into answers written in other languages ("w odpowiednim温度"). Method
and measurements: [Qwen 4 Chinese Characters: A Fix Tested in 15
Languages](https://lowvramlab.com/notes/qwen-4-chinese-characters-fix) —
sentence-level post-processing with targeted rewrites drops leaks to 0–3% for
most European languages at a fraction of a second per answer on average.

The article ships the fix as a standalone OpenAI-compatible proxy. This plugin
does the same thing inside OpenCode, as a session hook pair scoped to the
`mnemonic` provider — no extra process, no baseURL change.

## Install

1. Copy this folder to `~/.config/opencode/plugins/qwen-langfix`.
2. Register it in `~/.config/opencode/opencode.jsonc`:

   ```jsonc
   {
     "plugin": [
       // ...
       { "package": "./plugins/qwen-langfix", "options": {} }
     ]
   }
   ```

3. Restart OpenCode (`opencode service restart`). The log
   (`/tmp/opencode/qwen-langfix.log` by default) should then show
   `qwen-langfix loaded ... in OpenCode ...`.

## How it works

Per **primary** chat-completions response on the `mnemonic` provider:

1. `http.request` captures the expected language — the dominant script of the
   last user message (system-reminders, code, glosses and URLs masked before
   counting) — and the endpoint URL.
2. `http.response` wraps the SSE stream. Content deltas are held until a
   sentence boundary (the article's streaming rule: hold each sentence until
   it ends, check it, then send it — one sentence of delay), checked, and
   emitted. Everything else — `reasoning_content`, tool calls, keep-alive
   comments, the finish/usage chunk, `[DONE]` — passes through verbatim.
3. A sentence is **dirty** when it contains (for the detected language):
   - CJK/kana/hangul characters (the article's core case);
   - letters from the wrong alphabet (Russian answers flag Ukrainian-only
     `і ї є ґ` and Macedonian/Serbian/Bulgarian/Belarusian `ј љ њ ћ џ ђ ќ ѕ ѓ ѝ ў`
     — the latter leak inside the same Cyrillic script, so run-level
     detectors can't see them — Ukrainian answers flag Russian-only
     `ы э ъ ё`; Latin-script
     answers flag Cyrillic runs, etc.);
   - runs (2+ chars) of scripts beyond the article's set — Devanagari,
     Bengali, Tamil, Khmer, Lao, Myanmar, Hebrew, Georgian, Armenian,
     Ethiopic, and the rest of the Indic family (added in 1.0.2);
   - Latin words (3+ chars) in non-Latin answers, minus the allow-list;
   - hybrid tokens — one letter run mixing two scripts ("lightный",
     "рivalизировали"), flagged as a single whole-word bit (added in 1.1.0;
     skipped when the dominant family is CJK, where Han+Kana mixes are
     normal Japanese/Korean).
   Never dirty: fenced code blocks, inline code, bracketed glosses in a pure
   foreign script ("(Rayleigh scattering)"), URLs, ALL-CAPS acronyms ≤5 chars,
   camelCase identifiers, words followed by `(`. A parenthesised span carrying
   dominant-script characters is prose, not a gloss, and stays checked (1.1.3:
   "(и, скорее всего, искажения junto с ней)" walked past the blanket mask).
4. Dirty sentences are rewritten by a **direct** call to the same endpoint
   (bypassing the provider stack — no hook recursion) with the article's
   parameters: system prompt naming the exact wrong pieces, temperature 0.2,
   presence_penalty 0, `max_tokens` 300, thinking off. Up to 3 attempts.
5. A rewrite is accepted only if it is still one line, 0.6–1.4× the original
   length, and has fewer foreign pieces (ideally none). Otherwise the
   original sentence is kept (fail-open). Their first version lacked these
   checks and let the model add self-notes or repeat sentences.

Safety: any anomaly (parse error, unexpected chunk shape, non-200, rewrite
failure/timeout) emits the model's original text. The invariant: concatenating
all emitted sentence units reproduces the model's content exactly.

## Options

```jsonc
{
  "package": "./plugins/qwen-langfix",
  "options": {
    // "enabled": true,                  // master switch
    // "logFile": "/tmp/opencode/qwen-langfix.log",
    // "telemetryFile": "/tmp/opencode/qwen-langfix-telemetry.log", // JSONL leak-type counts; "" disables
    // "allowlist": ["Ryzen", "Tesla"],  // extra allowed Latin words (case-insensitive)
    // "maxRewritesPerResponse": 10,     // safety cap on rewrite round-trips
    // "rewriteTimeoutMs": 10000,        // per rewrite call
    // "maxAttempts": 3,                 // article tries twice; 3 = extra insurance
    // "rewriteURL": ""                  // override endpoint (default: the session's own URL)
  }
}
```

## Known limits (from the article)

- Whole answers in the wrong language (Greek turning into Italian) and
  repetition loops are not fixed by sentence rewriting.
- Korean/Thai/Greek leaks only drop ~half; Thai sentence splitting (no full
  stops) is not implemented — Thai paragraphs may be checked as one unit.
- Ambiguous Cyrillic defaults to **Russian** (this deployment).
- Rewritten text differs from billed `usage` (rewrite tokens are not
  counted) — same trade-off as the article's proxy.
- The fixed provider loses token-by-token streaming within a sentence
  (sentence-at-a-time emission); clean European-language answers feel
  essentially normal.

## Log

`/tmp/opencode/qwen-langfix.log` (rotates at 1 MB). Every accepted fix is
logged `before -> after` with the flagged pieces, so the allow-list can be
grown from real answers: add frequently-flagged-but-legitimate words
(Ryzen, Tesla, product names) to `options.allowlist`.

## Telemetry

`/tmp/opencode/qwen-langfix-telemetry.log` (JSONL, rotates at 1 MB) — one
record per dirty response with per-leak-type counts, so you can see which
neighbour script dominates and tune the allow-list / detectors from data:

```json
{"ts":"2026-12-17T18:00:00.000Z","lang":"ru","dominant":"cyr","segments":23,
 "dirty":2,"rewrites":2,"fixed":2,"ms":812,
 "bits":{"cjk":1,"latin":3,"cyr":0,"greek":0,"arabic":0,"thai":0,"hybrid":1,"other":0}}
```

`bits` classes: `cjk`, `latin`, `cyr`, `greek`, `arabic`, `thai`, `hybrid`
(one token mixing two scripts, e.g. `lightный`), `other` (Devanagari &c.).
Only responses with `dirty > 0` are written. Set `"telemetryFile": ""` to
disable.

## Tests

`node --test test/` — 87 tests: detection rules per language, rewrite
validation/loop (stubbed fetch), SSE stream machine (sentence buffering,
fences, flush ordering, passthrough, budget, text-preservation invariant),
plus an integration test over a real captured basalt/qwen4-35b stream.

## License

MIT — see [LICENSE](LICENSE).