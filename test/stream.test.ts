// Unit tests: SSE sentence buffering (stream.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { SseFixer, scanComplete, splitSegments, type FixUnit } from "../stream.ts";
import { defaultAllowlist, type ScriptInfo } from "../detect.ts";

const RU: ScriptInfo = { lang: "ru", dominant: "cyr", latInCjk: false };
const AL = defaultAllowlist();

function mkFixer(over: Partial<ConstructorParameters<typeof SseFixer>[0]> = {}) {
  return new SseFixer({ info: RU, allowlist: AL, maxRewrites: 10, log: () => {}, ...over });
}

function chunk(delta: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  const choice: Record<string, unknown> = { index: 0, delta, finish_reason: null };
  return `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "qwen4-35b", choices: [choice], ...extra })}\n\n`;
}

const roleChunk = () => chunk({ role: "assistant", content: "" });
const content = (s: string) => chunk({ content: s });
const reasoning = (s: string) => chunk({ reasoning_content: s });
const finishChunk = (extra: Record<string, unknown> = {}) =>
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "qwen4-35b", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], ...extra })}\n\n`;

/** All sentence-unit texts produced across feeds + finish, in order. */
function runStream(f: SseFixer, inputs: string[]): FixUnit[] {
  const units: FixUnit[] = [];
  for (const inp of inputs) units.push(...f.feed(inp));
  units.push(...f.finish());
  return units;
}

function sentenceTexts(units: FixUnit[]): string[] {
  return units.filter((u): u is Extract<FixUnit, { t: "sentence" }> => u.t === "sentence").map((u) => u.text);
}

// --- scanComplete -----------------------------------------------------------------

test("scanComplete: basic sentences", () => {
  const r = scanComplete("Первое предложение. Второе! Третье? Хвост");
  assert.deepEqual(r.segments, ["Первое предложение.", " Второе!", " Третье?"]);
  assert.equal(r.rest, " Хвост");
});

test("scanComplete: decimals are not boundaries", () => {
  const r = scanComplete("Значение 3.14 и 2.5 числа.");
  assert.deepEqual(r.segments, ["Значение 3.14 и 2.5 числа."]);
  assert.equal(r.rest, "");
});

test("scanComplete: closers belong to the sentence", () => {
  const r = scanComplete("Он сказал «Конец.» И ушёл.");
  assert.deepEqual(r.segments, ["Он сказал «Конец.»", " И ушёл."]);
});

test("scanComplete: newline boundaries", () => {
  const r = scanComplete("Первая строка\nВторая строка\n\nТретья");
  assert.deepEqual(r.segments, ["Первая строка", "\nВторая строка", "\n"]);
  assert.equal(r.rest, "\nТретья");
  // concatenation invariant
  assert.equal(r.segments.join("") + r.rest, "Первая строка\nВторая строка\n\nТретья");
});

test("scanComplete: code fences never split", () => {
  const text = "Текст.\n```js\nconst x = a.b.这里\n```\nКонец.";
  const r = scanComplete(text);
  assert.deepEqual(r.segments, ["Текст.", "\n```js\nconst x = a.b.这里\n```", "\nКонец."]);
  assert.equal(r.rest, "");
  assert.equal(r.segments.join("") + r.rest, text);
});

test("scanComplete: inline code spans never split", () => {
  const r = scanComplete("Вызов `foo.bar()` прошёл успешно.");
  assert.deepEqual(r.segments, ["Вызов `foo.bar()` прошёл успешно."]);
});

test("splitSegments: trailing rest becomes final segment", () => {
  const text = "Раз. Два\nТри";
  assert.deepEqual(splitSegments(text), ["Раз.", " Два", "\nТри"]);
  assert.equal(splitSegments(text).join(""), text);
});

// --- SseFixer: passthrough + sentence units ------------------------------------------

test("clean stream: sentences emitted at boundaries, rest verbatim", () => {
  const f = mkFixer();
  const units = runStream(f, [
    roleChunk(),
    content("Привет "),
    content("мир. Как "),
    content("дела?"),
    finishChunk(),
    "data: [DONE]\n\n",
  ]);
  // role chunk + finish chunk + [DONE] pass through raw
  const raws = units.filter((u) => u.t === "raw").map((u) => u.sse);
  assert.equal(raws.some((s) => s.includes('"role":"assistant"')), true);
  assert.equal(raws.some((s) => s.includes('"finish_reason":"stop"')), true);
  assert.equal(raws.some((s) => s.includes("[DONE]")), true);
  // sentences
  assert.deepEqual(sentenceTexts(units), ["Привет мир.", " Как дела?"]);
  assert.deepEqual(units.filter((u) => u.t === "sentence").map((u) => u.bits), [[], []]);
});

test("dirty sentence carries its bits", () => {
  const f = mkFixer();
  const units = runStream(f, [content("Погода сегодня 温度 хорошая."), finishChunk()]);
  const s = units.filter((u) => u.t === "sentence");
  assert.equal(s.length, 1);
  assert.deepEqual(s[0]!.bits, ["温度"]);
});

test("sentence completes across deltas", () => {
  const f = mkFixer();
  const units = runStream(f, [
    content("Пого"),
    content("да сегодня "),
    content("温度"),
    content(" хорошая."),
    finishChunk(),
  ]);
  const s = units.filter((u) => u.t === "sentence");
  assert.equal(s.length, 1);
  assert.equal(s[0]!.text, "Погода сегодня 温度 хорошая.");
  assert.deepEqual(s[0]!.bits, ["温度"]);
});

test("reasoning and keep-alive pass through verbatim and immediately", () => {
  const f = mkFixer();
  const units = f.feed(": keep-alive\n\n" + reasoning("thinking...") + "\n");
  // comment lines + blank + reasoning chunk
  const raws = units.filter((u) => u.t === "raw").map((u) => u.sse);
  assert.equal(raws.includes(": keep-alive\n"), true);
  assert.equal(raws.some((s) => s.includes("reasoning_content")), true);
  assert.equal(units.some((u) => u.t === "sentence"), false);
});

test("finish chunk flushes the incomplete tail BEFORE the chunk", () => {
  const f = mkFixer();
  const units = runStream(f, [content("Незаконченная фраза"), finishChunk()]);
  const idxSentence = units.findIndex((u) => u.t === "sentence");
  const idxFinish = units.findIndex((u) => u.t === "raw" && u.sse.includes('"finish_reason":"stop"'));
  assert.equal(idxSentence >= 0, true);
  assert.equal(idxFinish > idxSentence, true);
  assert.equal(units[idxSentence]!.text, "Незаконченная фраза");
});

test("[DONE] flushes the tail", () => {
  const f = mkFixer();
  const units = runStream(f, [content("хвост фразы"), "data: [DONE]\n\n"]);
  const s = units.filter((u) => u.t === "sentence");
  assert.equal(s.length, 1);
  assert.equal(s[0]!.text, "хвост фразы");
});

test("usage-only chunk flushes first", () => {
  const f = mkFixer();
  const usageChunk = `data: ${JSON.stringify({ id: "c1", choices: [], usage: { total_tokens: 5 } })}\n\n`;
  const units = runStream(f, [content("текст здесь"), usageChunk, "data: [DONE]\n\n"]);
  const idxSentence = units.findIndex((u) => u.t === "sentence");
  const idxUsage = units.findIndex((u) => u.t === "raw" && u.sse.includes('"usage"'));
  assert.equal(idxSentence >= 0 && idxUsage > idxSentence, true);
});

test("tool_calls chunk flushes first and passes through", () => {
  const f = mkFixer();
  const units = runStream(f, [
    content("Сейчас вызову инструмент"),
    chunk({ tool_calls: [{ index: 0, id: "t1", function: { name: "ls", arguments: "" } }] }),
    finishChunk(),
  ]);
  const idxSentence = units.findIndex((u) => u.t === "sentence");
  const idxTool = units.findIndex((u) => u.t === "raw" && u.sse.includes("tool_calls"));
  assert.equal(idxSentence >= 0 && idxTool > idxSentence, true);
});

test("chunk with content + finish_reason: content buffered, chunk re-emitted without it", () => {
  const f = mkFixer();
  const mixed = `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: "Конец." }, finish_reason: "stop" }] })}\n\n`;
  const units = runStream(f, [mixed, "data: [DONE]\n\n"]);
  const s = units.filter((u) => u.t === "sentence");
  assert.equal(s.length, 1);
  assert.equal(s[0]!.text, "Конец.");
  // the re-emitted chunk must NOT carry the content again
  const rawChunks = units.filter((u) => u.t === "raw" && u.sse.startsWith("data: {")).map((u) => u.sse);
  for (const rc of rawChunks) {
    const parsed = JSON.parse(rc.slice(6));
    const d = parsed.choices?.[0]?.delta ?? {};
    assert.equal("content" in d, false);
    assert.equal(parsed.choices?.[0]?.finish_reason, "stop");
  }
});

test("fence block emitted as one unit, contents not checked", () => {
  const f = mkFixer();
  const text = "Текст.\n```js\nconst x = 温度.这里\n```\nКонец.";
  const units = runStream(f, [content(text), finishChunk()]);
  const s = units.filter((u) => u.t === "sentence");
  assert.equal(s.length, 3);
  assert.equal(s[0]!.text, "Текст.");
  assert.equal(s[1]!.text.includes("const x = 温度.这里"), true);
  assert.deepEqual(s[1]!.bits, []); // fence content masked -> clean
  assert.equal(s[2]!.text, "\nКонец.");
});

test("fence markers split across deltas still track state", () => {
  const f = mkFixer();
  const units = runStream(f, [
    content("До ```"),
    content("js\ncode. здесь 温度\n```\n"),
    content("После. Конец."),
    finishChunk(),
  ]);
  const s = units.filter((u) => u.t === "sentence");
  // the fence block (with its dirty-looking code) must stay one clean unit
  const fenceUnit = s.find((u) => u.text.includes("```"));
  assert.equal(fenceUnit !== undefined, true);
  assert.deepEqual(fenceUnit!.bits, []);
  assert.equal(someText(s).includes("После."), true);
});

function someText(s: Extract<FixUnit, { t: "sentence" }>[]): string {
  return s.map((u) => u.text).join("");
}

test("partial lines across feeds", () => {
  const f = mkFixer();
  const units = runStream(f, [content("Ок."), 'data: {"choi', 'ces":[{"index":0,"delta":{"content":"! "},"finish_reason":null}]}\n', "\n"]);
  const s = units.filter((u) => u.t === "sentence");
  // "! " splits into the terminator segment "!" plus trailing space " " (flushed at finish)
  assert.deepEqual(s.map((u) => u.text), ["Ок.", "!", " "]);
});

test("parse error -> fail-open passthrough", () => {
  const f = mkFixer();
  const units = runStream(f, [
    content("Буфер 温度"),
    "data: {broken json\n\n",
    content("ещё 温度 текст"),
    finishChunk(),
  ]);
  // buffered content flushed as-is (no rewrite signal after passthrough)
  const s = units.filter((u) => u.t === "sentence");
  assert.equal(s[0]!.text, "Буфер 温度");
  // post-error content passes through raw, not as sentence units
  const raws = units.filter((u) => u.t === "raw").map((u) => u.sse).join("");
  assert.equal(raws.includes("ещё 温度 текст"), true);
  assert.equal(someText(s).includes("ещё 温度 текст"), false);
});

test("multi-choice chunk bails to passthrough", () => {
  const f = mkFixer();
  const multi = `data: ${JSON.stringify({ id: "c1", choices: [{ index: 1, delta: { content: "x" }, finish_reason: null }] })}\n\n`;
  const units = runStream(f, [multi, content("дальше"), finishChunk()]);
  assert.equal(units.some((u) => u.t === "sentence" && u.text === "дальше"), false);
});

test("rewrite budget: second dirty sentence passes as-is", () => {
  const f = mkFixer({ maxRewrites: 1 });
  const units = runStream(f, [
    content("Первое 温度 предложение. Второе 温度 предложение."),
    finishChunk(),
  ]);
  const s = units.filter((u) => u.t === "sentence");
  assert.equal(s.length, 2);
  assert.deepEqual(s[0]!.bits, ["温度"]);
  assert.deepEqual(s[1]!.bits, []); // budget exhausted -> as-is
  assert.equal(f.stats.budgetSkips, 1);
});

test("text preservation invariant on a messy stream", () => {
  const f = mkFixer();
  const full =
    "Вступление 温度 тут.\n\n" +
    "```sh\nls -la\n```\n\n" +
    "- пункт один thoroughly\n" +
    "- пункт два 温度\n" +
    "Заключение.";
  // split the full text into small content deltas
  const inputs: string[] = [roleChunk()];
  for (let i = 0; i < full.length; i += 7) inputs.push(content(full.slice(i, i + 7)));
  inputs.push(finishChunk(), "data: [DONE]\n\n");
  const units = runStream(f, inputs);
  assert.equal(someText(units.filter((u) => u.t === "sentence")), full);
});

test("template captured for synthesized chunks", () => {
  const f = mkFixer();
  runStream(f, [content("Текст. Конец."), finishChunk()]);
  const tpl = f.chunkTemplate;
  assert.equal(tpl?.id, "c1");
  assert.equal(tpl?.model, "qwen4-35b");
});