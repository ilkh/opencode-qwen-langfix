// Unit tests: language + foreign-fragment detection (detect.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyBit,
  defaultAllowlist,
  detectLanguage,
  foreignBits,
  isAllowedWord,
  lastUserText,
  maskForCheck,
  stripReminders,
  type ScriptInfo,
} from "../detect.ts";

const RU: ScriptInfo = { lang: "ru", dominant: "cyr", latInCjk: false };
const UK: ScriptInfo = { lang: "uk", dominant: "cyr", latInCjk: false };
const LAT: ScriptInfo = { lang: "latin", dominant: "lat", latInCjk: false };
const JA: ScriptInfo = { lang: "other", dominant: "cjk", latInCjk: true };
const ZH: ScriptInfo = { lang: "other", dominant: "cjk", latInCjk: false };
const AL = defaultAllowlist();

// --- detectLanguage -----------------------------------------------------------

test("detectLanguage: russian prose", () => {
  const r = detectLanguage("Почему небо голубое? Расскажи подробно.");
  assert.equal(r.lang, "ru");
  assert.equal(r.dominant, "cyr");
});

test("detectLanguage: russian with tech acronyms stays russian", () => {
  const r = detectLanguage("настрой API и VPN на роутере");
  assert.equal(r.lang, "ru");
  assert.equal(r.dominant, "cyr");
});

test("detectLanguage: code in the message does not skew detection", () => {
  const r = detectLanguage("выполни `npm run build && git status` и покажи результат");
  assert.equal(r.lang, "ru");
});

test("detectLanguage: english", () => {
  const r = detectLanguage("Why is the sky blue? Explain in detail.");
  assert.equal(r.lang, "latin");
  assert.equal(r.dominant, "lat");
});

test("detectLanguage: ukrainian markers", () => {
  const r = detectLanguage("Чому небо блакитне? Поясни українською.");
  assert.equal(r.lang, "uk");
});

test("detectLanguage: too few letters -> none", () => {
  assert.equal(detectLanguage("я").dominant, "none"); // 1 letter
  assert.equal(detectLanguage("да").lang, "ru"); // 2 letters is enough
  assert.equal(detectLanguage("ok").dominant, "lat");
  assert.equal(detectLanguage("...").dominant, "none");
  assert.equal(detectLanguage("").dominant, "none");
});

test("detectLanguage: japanese message -> cjk family with latInCjk", () => {
  const r = detectLanguage("空はなぜ青いのか、詳しく教えてください。");
  assert.equal(r.dominant, "cjk");
  assert.equal(r.latInCjk, true);
});

test("detectLanguage: chinese message -> cjk family without latInCjk", () => {
  const r = detectLanguage("为什么天空是蓝色的？请详细解释一下。");
  assert.equal(r.dominant, "cjk");
  assert.equal(r.latInCjk, false);
});

// --- foreignBits: russian ------------------------------------------------------

test("ru: chinese fragment flagged (article's core case)", () => {
  assert.deepEqual(foreignBits("Погода сегодня 温度 хорошая.", RU, AL), ["温度"]);
});

test("ru: english word flagged, allowlisted words pass", () => {
  assert.deepEqual(foreignBits("это слово thoroughly внутри", RU, AL), ["thoroughly"]);
  assert.deepEqual(foreignBits("Windows и Linux работают", RU, AL), []);
});

test("ru: acronyms and camelCase identifiers pass", () => {
  assert.deepEqual(foreignBits("RTX 4090 мощная карта", RU, AL), []);
  assert.deepEqual(foreignBits("API и DNS настроены", RU, AL), []);
  assert.deepEqual(foreignBits("переменная llamaCPP видна", RU, AL), []);
});

test("ru: README is allowlisted (6-letter acronym, 1.1.2)", () => {
  // "README" is 6 chars — the ≤5 acronym rule misses it, and it caused a
  // false-positive rewrite. It now lives in the default allowlist.
  assert.deepEqual(foreignBits("обнови README и дерево чистое", RU, AL), []);
  assert.equal(isAllowedWord("README", AL), true);
});

test("ru: function-call adjacency passes", () => {
  assert.deepEqual(foreignBits("функция parseConfig() работает", RU, AL), []);
});

test("ru: glosses, inline code, URLs are masked", () => {
  assert.deepEqual(foreignBits("Тест (Rayleigh scattering) прошёл", RU, AL), []);
  assert.deepEqual(foreignBits("код `foo.bar()` работает", RU, AL), []);
  assert.deepEqual(foreignBits("ссылка https://example.com/page открыта", RU, AL), []);
});

test("ru: stray foreign word inside parentheses is not a gloss (1.1.3)", () => {
  // User example: "(и, скорее всего, искажения junto с ней)" — a Russian
  // clause with a stray Spanish word. The old blanket gloss mask hid the
  // whole span, so the leak walked past; a span carrying dominant-script
  // characters is prose, not a gloss, and stays checked.
  assert.deepEqual(
    foreignBits("задержка должна исчезнуть (и, скорее всего, искажения junto с ней).", RU, AL),
    ["junto"],
  );
});

test("ru: pure-foreign glosses still masked; glued hybrids in parens caught (1.1.3)", () => {
  assert.deepEqual(foreignBits("эффект (Rayleigh scattering) заметен", RU, AL), []);
  assert.deepEqual(foreignBits("сбой в (при新 подключении) драйвера", RU, AL), ["при新"]);
});

test("ru: ukrainian-only letters flagged", () => {
  assert.deepEqual(foreignBits("іноді бувають помилки", RU, AL), ["і"]);
});

test("ru: south-slavic/belarusian letters flagged inside cyrillic (1.1.4)", () => {
  // User example: a Macedonian tail inside a Russian answer. Same script as
  // Russian, so the run-level detectors skip it — only letter-level rules
  // see ј/ѕ/ѓ/etc. Repeated letters collapse to one bit via dedup.
  assert.deepEqual(
    foreignBits("кога отвораш камера, продава отвора своја сесија како и порано", RU, AL),
    ["ј"],
  );
  // clean Russian keeps zero false positives on the whole letter set
  assert.deepEqual(foreignBits("объесться вволю, изучать объёмный текст, юностию увлекаться", RU, AL), []);
});

test("ru: glued han char inside a long parenthetical caught (1.1.4 example)", () => {
  // User example: "аккуратно重试" — cyr+CJK hybrid glued inside a paren span
  // longer than the 80-char gloss cap; it stays checked either way.
  assert.deepEqual(
    foreignBits("прод поймёт это и будет аккуратно重试 с бэкоффом — в логах будет видно", RU, AL),
    ["аккуратно重试"],
  );
});

test("ru: decimals are not fragments", () => {
  assert.deepEqual(foreignBits("значение 3.14 и 2.5 ок", RU, AL), []);
});

test("ru: dedup of repeated fragments", () => {
  assert.deepEqual(foreignBits("温度 и 温度 снова", RU, AL), ["温度"]);
});

test("ru: diacritic latin word flagged — tão leak regression (1.0.1)", () => {
  // Live incident 2026-12-17: the ASCII-only word class matched no letters
  // inside "tão", so the word was invisible to the detector entirely.
  const s = "И заголовок уловывает этот шёпот — tão слабый, что его нужно усилить в миллион раз";
  assert.deepEqual(foreignBits(s, RU, AL), ["tão"]);
});

test("ru: diacritic words match whole, not as ascii fragments", () => {
  // "café" used to match only its "caf" prefix; the whole word is the bit now.
  assert.deepEqual(foreignBits("напиток café и немецкое schön", RU, AL), ["café", "schön"]);
});

test("ru: latin extended additional diacritics (1E00-1EFF) flagged", () => {
  assert.deepEqual(foreignBits("слово tiếng Việt здесь", RU, AL), ["tiếng", "Việt"]);
});

test("ru: diacritic word inside code stays masked", () => {
  assert.deepEqual(foreignBits("код `tão` работает", RU, AL), []);
});

// --- uncovered scripts (1.0.2: Devanagari & friends) --------------------------

test("ru: devanagari leak flagged — देखай incident (1.0.2)", () => {
  const bits = foreignBits("Не देखай сегодня +1 и не расстраивайся", RU, AL);
  assert.ok(bits.some((b) => /\p{Script=Devanagari}/u.test(b)), JSON.stringify(bits));
});

test("ru: other uncovered scripts flagged", () => {
  const s = "тест გამარჯობა שלום ሰላም নমস্কার வணக்கம் ආයුබෝවන් សួស្តី ສະບາຍດີ မင်္ဂလာပါ բարև";
  const bits = foreignBits(s, RU, AL);
  // georgian, hebrew, ethiopic, bengali, tamil, sinhala, khmer, lao, myanmar, armenian
  assert.equal(bits.length, 10, JSON.stringify(bits));
});

test("ru: single other-script character is not a leak", () => {
  assert.deepEqual(foreignBits("мантра ॐ и тишина", RU, AL), []);
});

test("ru: other-script word inside code stays masked", () => {
  assert.deepEqual(foreignBits("имя `देखай` в коде", RU, AL), []);
});

// --- hybrid words: one token mixing two scripts (1.1.0) -------------------------

test("ru: glued latin-cyrillic token flagged whole (1.1.0)", () => {
  // "lightный" = latin "light" + cyrillic "ный" glued -> ONE hybrid bit,
  // not the "light" piece the latin-word detector would have produced.
  assert.deepEqual(foreignBits("подход lightный", RU, AL), ["lightный"]);
});

test("ru: several hybrids in one sentence, order preserved (1.1.0)", () => {
  assert.deepEqual(foreignBits("метод lightный и рivalизировали", RU, AL), ["lightный", "рivalизировали"]);
});

test("ru: hyphen and space break runs, no false hybrid (1.1.0)", () => {
  // "GPU" is allowlisted (acronym); spaces keep latin and cyrillic apart.
  assert.deepEqual(foreignBits("мощный GPU сервер", RU, AL), []);
});

test("ru: hybrid word inside code stays masked (1.1.0)", () => {
  assert.deepEqual(foreignBits("имя `lightный` в коде", RU, AL), []);
});

test("ja: han+kana mix is normal, not a hybrid", () => {
  assert.deepEqual(foreignBits("日本語は面白い", JA, AL), []);
});

test("classifyBit: types bits by leak class (1.1.0)", () => {
  assert.equal(classifyBit("大气"), "cjk");
  assert.equal(classifyBit("processing"), "latin");
  assert.equal(classifyBit("lightный"), "hybrid");
  assert.equal(classifyBit("Привет"), "cyr");
});

test("ru: real leak example — hybrid + latin word (1.1.1)", () => {
  // "выvernулся" = cyr "вы" + lat "vern" + cyr "улся" glued: ONE hybrid bit,
  // followed by the latin word, in order of appearance.
  assert.deepEqual(
    foreignBits("Порядок бит выvernулся backwards — я пушил биты", RU, AL),
    ["выvernулся", "backwards"],
  );
});

test("ru: bits sorted by appearance across detectors, not pass order (1.1.1)", () => {
  // Passes run hybrid -> CJK -> greek -> ... -> latin words; the returned
  // bits must follow the TEXT, not the pass order (1.1.0 returned
  // ["αλφα","backwards"] for a sentence where "backwards" came first).
  assert.deepEqual(foreignBits("слово backwards и αλφα", RU, AL), ["backwards", "αλφα"]);
  assert.deepEqual(foreignBits("слово αλφα и backwards", RU, AL), ["αλφα", "backwards"]);
  assert.deepEqual(foreignBits("Здесь 大气 и lightный", RU, AL), ["大气", "lightный"]);
  assert.deepEqual(foreignBits("Здесь lightный и 大气", RU, AL), ["lightный", "大气"]);
});

test("ru: single glued han char caught as hybrid (1.1.2 example)", () => {
  // Real user example: "при新" = cyr "при" + ONE han "新" glued -> one
  // hybrid bit. A spaced lone han is foreign too — CJK runs have no
  // length floor (unlike greek/arabic/thai/other runs).
  assert.deepEqual(foreignBits("а при新 подключении", RU, AL), ["при新"]);
  assert.deepEqual(foreignBits("а 新 подключении", RU, AL), ["新"]);
});

test("ru: table with uk letters + cjk cell, product names allowed (1.1.5 example)", () => {
  // Real user example: a lamp-flashing table. Ukrainian letters leak in one
  // cell ("найкращий варіант, є готові конфіги"), a Chinese sentence in
  // another ("容易，但在灯泡中较少见"); the smart-home product names
  // (Beken/OpenBeken/Tasmota/ESPHome/Tuya) are legitimate content and pass
  // via the allow-list. UART/ESP/CB2S/TYW11 pass via the acronym/digit rules.
  const table = "Beken (CB2S, CBU)\tOpenBeken — найкращий варіант, є готові конфіги\tСередня: потрібно розпаяти UART\nESP (ESP-8285)\tTasmota / ESPHome / OpenBeken\t容易，但在灯泡中较少见\nФирменный Tuya (TYW11 и подобное)\tПрактически нет";
  assert.deepEqual(foreignBits(table, RU, AL), ["і", "є", "容易", "但在灯泡中较少见"]);
});

// --- foreignBits: ukrainian (article's own rule set) ----------------------------

test("uk: russian-only letters flagged", () => {
  assert.deepEqual(foreignBits("обычный текст", UK, AL), ["ы"]);
  assert.deepEqual(foreignBits("ъёж", UK, AL).length > 0, true);
});

test("uk: ukrainian letters are normal", () => {
  assert.deepEqual(foreignBits("літо тепле, сонячний день", UK, AL), []);
});

// --- foreignBits: latin-generic --------------------------------------------------

test("latin: article's german example (hybrid token, 1.1.0)", () => {
  // "größere"+CJK"大气"+"Schicht" glue into one Latin+CJK letter run, so the
  // hybrid detector flags the WHOLE token, not just the CJK piece.
  assert.deepEqual(foreignBits("größere大气Schicht", LAT, AL), ["größere大气Schicht"]);
});

test("latin: cyrillic runs flagged, single greek symbols pass", () => {
  assert.deepEqual(foreignBits("Das ist ein Test Привет", LAT, AL), ["Привет"]);
  assert.deepEqual(foreignBits("der Winkel θ ist klein", LAT, AL), []);
});

test("latin: english words are normal", () => {
  assert.deepEqual(foreignBits("The thoroughly tested Windows system", LAT, AL), []);
});

// --- foreignBits: CJK-dominant answers -------------------------------------------

test("cjk+latInCjk (ja/ko): latin words flagged", () => {
  assert.deepEqual(foreignBits("企业研究 thoroughly 行いましょう", JA, AL), ["thoroughly"]);
});

test("cjk without latInCjk (zh): latin brand names are normal", () => {
  assert.deepEqual(foreignBits("这是 Windows 系统", ZH, AL), []);
});

test("none dominant: never flags", () => {
  const NONE: ScriptInfo = { lang: "other", dominant: "none", latInCjk: false };
  assert.deepEqual(foreignBits("任意 温度 text", NONE, AL), []);
});

// --- isAllowedWord ----------------------------------------------------------------

test("isAllowedWord heuristics", () => {
  assert.equal(isAllowedWord("Windows", AL), true);
  assert.equal(isAllowedWord("thoroughly", AL), false);
  assert.equal(isAllowedWord("RTX", AL), true); // acronym
  assert.equal(isAllowedWord("THOROUGHLY", AL), false); // too long for acronym rule
  assert.equal(isAllowedWord("parseConfig", AL), true); // camelCase
  assert.equal(isAllowedWord("Thoroughly", AL), false); // sentence-start capital
  assert.equal(isAllowedWord("Wi-Fi", AL), true);
});

// --- maskForCheck / stripReminders / lastUserText -----------------------------------

test("maskForCheck masks fences, spans, glosses, urls", () => {
  const m = maskForCheck("a ```js\nx. y.\n``` b `c.d` e (f. g.) h https://x.y/z");
  assert.equal(m.includes("x. y."), false); // fence content gone
  assert.equal(m.includes("c.d"), false);
  assert.equal(m.includes("f. g."), false);
  assert.equal(m.includes("https://x.y/z"), false);
  assert.equal(m.includes("a"), true);
  assert.equal(m.includes("b"), true);
});

test("stripReminders removes injected blocks", () => {
  const t = "вопрос Here is english reminder <system-reminder>internal notes here</system-reminder> конец";
  const s = stripReminders(t);
  assert.equal(s.includes("internal notes"), false);
  assert.equal(s.includes("вопрос"), true);
  assert.equal(s.includes("конец"), true);
});

test("lastUserText: string, parts, last-wins, reminder stripping", () => {
  assert.equal(lastUserText([{ role: "user", content: "привет" }]), "привет");
  assert.equal(
    lastUserText([{ role: "user", content: [{ type: "text", text: "привет" }, { type: "file", text: "ignored" }] }]),
    "привет",
  );
  assert.equal(
    lastUserText([
      { role: "user", content: "первый" },
      { role: "assistant", content: "ответ" },
      { role: "user", content: "второй" },
    ]),
    "второй",
  );
  assert.equal(lastUserText([{ role: "assistant", content: "только ассистент" }]), "");
  assert.equal(lastUserText("not an array"), "");
});