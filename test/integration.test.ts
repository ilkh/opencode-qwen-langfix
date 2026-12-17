// Integration tests: real captured SSE stream (basalt/qwen4-35b, Russian)
// through the fixer, plus stream+rewrite end-to-end with stubbed fetch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SseFixer, splitCore, type FixUnit } from "../stream.ts";
import { fixSentence, type RewriteCfg } from "../rewrite.ts";
import { defaultAllowlist, detectLanguage, type ScriptInfo } from "../detect.ts";

const RU: ScriptInfo = { lang: "ru", dominant: "cyr", latInCjk: false };
const AL = defaultAllowlist();

const fixturePath = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "real-stream.sse");

test("real captured stream: parses cleanly, preserves text, passes finish/usage/reasoning through", () => {
  const fixture = readFileSync(fixturePath, "utf8");
  const info = detectLanguage("Объясни почему небо голубое в двух предложениях.");
  assert.equal(info.lang, "ru");
  const f = new SseFixer({ info, allowlist: AL, maxRewrites: 10, log: () => {} });
  const units: FixUnit[] = [...f.feed(fixture), ...f.finish()];

  let content = "";
  let sawDone = false;
  let sawFinishRaw = false;
  let sawUsageRaw = false;
  let sawReasoning = false;
  let sawKeepAlive = false;
  let rawContentLeak = false;
  for (const u of units) {
    if (u.t === "sentence") {
      content += u.text;
      continue;
    }
    const s = u.sse;
    if (s.startsWith(":")) sawKeepAlive = true;
    if (s.includes("[DONE]")) sawDone = true;
    if (!s.startsWith("data: {")) continue;
    const parsed = JSON.parse(s.slice(6));
    const choice = parsed.choices?.[0];
    const d = choice?.delta ?? {};
    if (typeof d.reasoning_content === "string") sawReasoning = true;
    if (choice?.finish_reason === "stop") sawFinishRaw = true;
    if (parsed.usage) sawUsageRaw = true;
    if (typeof d.content === "string" && d.content.length > 0) rawContentLeak = true;
  }
  assert.equal(sawKeepAlive, true);
  assert.equal(sawDone, true);
  assert.equal(sawFinishRaw, true);
  assert.equal(sawUsageRaw, true);
  assert.equal(sawReasoning, true);
  // content must never appear in raw chunks (all buffered into sentence units)
  assert.equal(rawContentLeak, false);
  // the model produced real Russian text and it is fully preserved
  assert.equal(content.length > 50, true);
  assert.equal(/[\u0400-\u04FF]/.test(content), true);
});

test("end-to-end: dirty sentence rewritten via stubbed fetch, exact text preserved", async () => {
  const mk = (delta: Record<string, unknown>) =>
    `data: ${JSON.stringify({
      id: "c1",
      object: "chat.completion.chunk",
      created: 1,
      model: "qwen4-35b",
      choices: [{ index: 0, delta, finish_reason: null }],
    })}\n\n`;
  const finish = `data: ${JSON.stringify({
    id: "c1",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { total_tokens: 10 },
  })}\n\n`;
  const inputs = [
    mk({ role: "assistant", content: "" }),
    mk({ content: "Погода сегодня " }),
    mk({ content: "温度 хорошая. " }),
    mk({ content: "Ветер слабый." }),
    finish,
    "data: [DONE]\n\n",
  ];

  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: "Погода сегодня хорошая." } }] }), {
      status: 200,
    })) as typeof fetch;
  try {
    const f = new SseFixer({ info: RU, allowlist: AL, maxRewrites: 10, log: () => {} });
    const cfg: RewriteCfg = {
      url: "http://test/v1/chat/completions",
      modelId: "qwen4-35b",
      timeoutMs: 1000,
      maxAttempts: 2,
      allowlist: AL,
      log: () => {},
    };
    const units: FixUnit[] = [];
    for (const inp of inputs) units.push(...f.feed(inp));
    units.push(...f.finish());

    // Simulate index.ts emission: sentence units -> fixSentence when dirty.
    let emitted = "";
    let dirtyUnits = 0;
    for (const u of units) {
      if (u.t === "raw") continue;
      let out = u.text;
      if (u.bits.length > 0) {
        dirtyUnits++;
        const { lead, trail, core } = splitCore(u.text);
        const res = await fixSentence(core, u.bits, RU, cfg);
        assert.equal(res.changed, true);
        out = lead + res.text + trail;
      }
      emitted += out;
    }
    assert.equal(dirtyUnits, 1);
    assert.equal(emitted, "Погода сегодня хорошая. Ветер слабый.");
    assert.equal(emitted.includes("温度"), false);
  } finally {
    globalThis.fetch = prevFetch;
  }
});