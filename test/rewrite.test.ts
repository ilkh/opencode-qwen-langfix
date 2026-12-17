// Unit tests: rewrite prompt, validation, and the fix loop (rewrite.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixSentence, rewritePrompt, validate, type RewriteCfg } from "../rewrite.ts";
import { defaultAllowlist, type ScriptInfo } from "../detect.ts";

const RU: ScriptInfo = { lang: "ru", dominant: "cyr", latInCjk: false };
const AL = defaultAllowlist();
const ORIG = "Погода сегодня 温度 хорошая.";

function stubCfg(fetchImpl: typeof fetch, over: Partial<RewriteCfg> = {}): RewriteCfg {
  globalThis.fetch = fetchImpl; // every test in this file stubs fetch; no restore needed
  return {
    url: "http://test/v1/chat/completions",
    modelId: "qwen4-35b",
    timeoutMs: 1000,
    maxAttempts: 2,
    allowlist: AL,
    log: () => {},
    ...over,
  };
}

function okResponse(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

test("rewritePrompt names the language and the wrong pieces", () => {
  const p = rewritePrompt(RU, ["温度", "thoroughly"]);
  assert.equal(p.includes("Russian"), true);
  assert.equal(p.includes("温度, thoroughly"), true);
  assert.equal(p.includes("Output only the fixed text."), true);
});

test("rewritePrompt: hybrid bits get mixed-script guidance (1.1.2)", () => {
  // Observed 1.1.1 leak: the hybrid "сработал意外意外очно" was named as a
  // whole wrong piece; the model copied it into the rewrite. The prompt must
  // tell it to keep the correct Russian words and replace only the foreign.
  const p = rewritePrompt(RU, ["сработал意外意外очно"]);
  assert.equal(p.includes("сработал意外意外очно"), true);
  assert.equal(p.includes("mixed-script token"), true);
  assert.equal(p.includes("keep the correct Russian words"), true);
});

test("rewritePrompt: latin substitution forbidden for slavic targets (1.1.2)", () => {
  // Observed 1.1.1 leak: attempt 2 "fixed" the CJK with English "unexpectedly".
  const ru = rewritePrompt(RU, ["温度"]);
  assert.equal(ru.includes("never use Latin-script words"), true);
  const ja = rewritePrompt({ lang: "ja", dominant: "cjk", latInCjk: false }, ["温度"]);
  assert.equal(ja.includes("another language or alphabet"), true);
  assert.equal(ja.includes("Latin-script"), false);
});

test("validate: strict / loose / reject", () => {
  const clean = "Погода сегодня хорошая.";
  assert.equal(validate(clean, ORIG, ["温度"], RU, AL), "strict");
  assert.equal(validate("Погода сегодня 温度 хорошая", ORIG, ["温度"], RU, AL), "reject"); // same bits
  assert.equal(validate(clean + "\nвторая строка", ORIG, ["温度"], RU, AL), "reject"); // multiline
  assert.equal(validate("Хорошо.", ORIG, ["温度"], RU, AL), "reject"); // too short (< 0.6)
  assert.equal(validate(clean + " ".repeat(ORIG.length), ORIG, ["温度"], RU, AL), "reject"); // too long (> 1.4)
  // fewer but nonzero bits -> loose
  const partial = "Погода сегодня 温度 хорошая сегодня.";
  assert.equal(validate(partial, ORIG, ["温度", "лишнее"], RU, AL), "loose");
});

test("fixSentence: strict candidate wins on first attempt", async () => {
  const cfg = stubCfg((async () => okResponse("Погода сегодня хорошая.")) as typeof fetch);
  const res = await fixSentence(ORIG, ["温度"], RU, cfg);
  assert.equal(res.text, "Погода сегодня хорошая.");
  assert.equal(res.changed, true);
  assert.equal(res.attempts, 1);
});

test("fixSentence: rejects multiline, accepts second attempt", async () => {
  let n = 0;
  const cfg = stubCfg((async () => {
    n++;
    return okResponse(n === 1 ? "Погода\nсегодня хорошая." : "Погода сегодня хорошая.");
  }) as typeof fetch);
  const res = await fixSentence(ORIG, ["温度"], RU, cfg);
  assert.equal(res.text, "Погода сегодня хорошая.");
  assert.equal(res.changed, true);
  assert.equal(res.attempts, 2);
});

test("fixSentence: keeps original when all attempts fail", async () => {
  const cfg = stubCfg((async () => okResponse("Это вообще другая длинная фраза совсем не про то.")) as typeof fetch);
  const res = await fixSentence(ORIG, ["温度"], RU, cfg);
  assert.equal(res.text, ORIG);
  assert.equal(res.changed, false);
});

test("fixSentence: best loose candidate kept when no strict", async () => {
  // Both attempts leave one fragment but fewer than the original two.
  const cfg = stubCfg((async () => okResponse("Погода сегодня 温度 хорошая")) as typeof fetch);
  const res = await fixSentence(ORIG, ["温度", "лишнее"], RU, cfg);
  assert.equal(res.text, "Погода сегодня 温度 хорошая");
  assert.equal(res.changed, true);
});

test("fixSentence: fetch failure fails open (original kept)", async () => {
  const cfg = stubCfg((async () => {
    throw new Error("network down");
  }) as typeof fetch);
  const res = await fixSentence(ORIG, ["温度"], RU, cfg);
  assert.equal(res.text, ORIG);
  assert.equal(res.changed, false);
});

test("fixSentence: http error fails open", async () => {
  const cfg = stubCfg((async () => new Response("nope", { status: 500 })) as typeof fetch);
  const res = await fixSentence(ORIG, ["温度"], RU, cfg);
  assert.equal(res.text, ORIG);
  assert.equal(res.changed, false);
});

test("fixSentence: sends the article's sampling parameters", async () => {
  let body: Record<string, unknown> | null = null;
  const cfg = stubCfg((async (_url: unknown, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return okResponse("Погода сегодня хорошая.");
  }) as typeof fetch);
  await fixSentence(ORIG, ["温度"], RU, cfg);
  assert.equal(body?.temperature, 0.2);
  assert.equal(body?.presence_penalty, 0);
  assert.equal(body?.max_tokens, 300);
  assert.deepEqual(body?.chat_template_kwargs, { enable_thinking: false });
  const msgs = body?.messages as { role: string; content: string }[];
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0]!.role, "system");
  assert.equal(msgs[1]!.role, "user");
  assert.equal(msgs[1]!.content, ORIG);
});