import assert from "node:assert/strict";
import test from "node:test";
import { dominantPromptSearchKind, dominantPromptSearchKindNormalized } from "../lib/asset-search.mjs";

// dominantPromptSearchKind matches aliases on the raw prompt; the normalizing
// reference (trim, collapse whitespace, lowercase, then earliest / longest
// alias) is the rule it must reproduce exactly.

const ALIASES = [
  "logo", "logomark", "brandmark", "brand mark", "品牌logo", "品牌 logo", "品牌标志", "品牌标识", "徽标", "标志", "标识",
  "poster", "海报", "icon", "图标", "banner", "横幅", "条幅", "cover", "封面", "avatar", "头像",
  "illustration", "illustrative", "插画", "photo", "photograph", "photography", "照片", "摄影",
  "mockup", "样机", "packaging", "package design", "包装", "ui", "interface", "界面", "wallpaper", "壁纸",
];
const NEAR_MISSES = ["logos", "uix", "build", "guide", "photographer", "covers", "icons", "packaged", "brand", "mark", "品牌", "标", "封", "画"];
const SPACES = [" ", "  ", "\t", "\n", "\r\n", "\u00A0", "\u3000", "\u2028", "\uFEFF", " \n\t "];
const MARKS = [",", ".", "-", "_", "/", "(", ")", "'", ":", "\u00E9", "\u00C9", "\u00DF", "\u03A3", "\u03C2", "\u2160", "\uFF21", "\u0131", "\u017F", "\u0130", "\u212A", "\u200B", "#",
  "\u0301", "\u0307", "\uD83D\uDE00", "\uD800", "\uDC00", "\u0085", "\u180E"];
const CJK = [..."品牌标志识徽海报图标横幅条封面头像插画照片摄影样机包装界壁纸的一个设计风格"];
const ALNUM = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

// Turkish, Azeri and Lithuanian casing rules change what the normalizing rule
// sees (dotless i, added dots); the matcher sends every prompt to that rule there.
const SIMPLE_LOCALE = "I".toLocaleLowerCase() === "i"
  && "\u00CC".toLocaleLowerCase() === "\u00EC"
  && "I\u0300".toLocaleLowerCase() === "i\u0300";

function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomPrompt(random, maxTokens) {
  const pick = (list) => list[Math.floor(random() * list.length)];
  const recase = (text) => [...text].map((char) => (random() < 0.4 ? char.toUpperCase() : char)).join("");
  const tokens = [];
  const count = 1 + Math.floor(random() * maxTokens);
  for (let index = 0; index < count; index += 1) {
    const roll = random();
    // An alias's space becomes a whitespace run, or now and then a look-alike that is
    // not whitespace (NEL, a combining mark), which must break the alias.
    if (roll < 0.25) tokens.push(recase(pick(ALIASES)).replaceAll(" ", () => (random() < 0.8 ? pick(SPACES) : pick(MARKS))));
    else if (roll < 0.35) tokens.push(recase(pick(NEAR_MISSES)));
    else if (roll < 0.55) tokens.push(Array.from({ length: 1 + Math.floor(random() * 8) }, () => ALNUM[Math.floor(random() * ALNUM.length)]).join(""));
    else if (roll < 0.7) tokens.push(Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(CJK)).join(""));
    else if (roll < 0.85) tokens.push(pick(MARKS));
    else tokens.push(pick(SPACES));
    // Glue tokens with nothing, a space run or a mark so aliases meet every kind of boundary.
    const glue = random();
    if (glue < 0.5) tokens.push(pick(SPACES));
    else if (glue < 0.65) tokens.push(pick(MARKS));
  }
  return (random() < 0.3 ? pick(SPACES) : "") + tokens.join("") + (random() < 0.3 ? pick(SPACES) : "");
}

test("the raw-text prompt kind matches the normalizing rule on random prompts", () => {
  const random = seeded(20261210);
  for (let round = 0; round < 30000; round += 1) {
    const prompt = randomPrompt(random, round % 10 === 0 ? 400 : 24);
    assert.equal(
      dominantPromptSearchKind(prompt),
      dominantPromptSearchKindNormalized(prompt),
      `prompt kind differs for ${JSON.stringify(prompt)}`,
    );
  }
  for (let round = 0; round < 40; round += 1) {
    let prompt = "";
    while (prompt.length < 20000) prompt += randomPrompt(random, 400);
    assert.equal(dominantPromptSearchKind(prompt), dominantPromptSearchKindNormalized(prompt), `prompt kind differs on a ${prompt.length}-unit prompt`);
  }
});

test("the raw-text prompt kind keeps the earliest alias, then the longer one", () => {
  const cases = [
    ["", ""],
    ["   \n\t ", ""],
    [null, ""],
    ["UI design for a poster", "ui"],
    ["build guide with icons", ""],
    ["PHOTOGRAPHY of a poster", "photo"],
    ["a poster photo", "poster"],
    ["Brand\n\t Mark on a banner", "logo"],
    ["品牌 \n LOGO 海报", "logo"],
    ["海报，品牌LOGO", "poster"],
    ["PACKAGE   DESIGN poster", "packaging"],
    ["packaged goods, poster", "poster"],
    ["logomark poster", "logo"],
    ["avatar_icon", "avatar"],
    ["\uFF21vatar icon", "icon"],
  ];
  for (const [prompt, kind] of cases) {
    assert.equal(dominantPromptSearchKind(prompt), dominantPromptSearchKindNormalized(prompt), JSON.stringify(prompt));
    if (SIMPLE_LOCALE) assert.equal(dominantPromptSearchKind(prompt), kind, JSON.stringify(prompt));
  }
});

test("characters whose lowercase form is longer or ASCII keep the normalizing path", { skip: !SIMPLE_LOCALE && "special-casing locale" }, () => {
  // The Kelvin sign lowercases to an ASCII k, so "MOC\u212AUP" reads as "mockup" once normalized.
  assert.equal(dominantPromptSearchKind("MOC\u212AUP poster"), "mockup");
  // U+0130 lowercases to "i" plus a combining dot: the "i" glues onto "poster",
  // which then is no longer a whole word, so "icon" comes first.
  assert.equal(dominantPromptSearchKind("poster\u0130 icon"), "icon");
});

test("only U+0130 and U+212A change length or turn ASCII-like when lowercased", { skip: !SIMPLE_LOCALE && "special-casing locale" }, () => {
  const aliasChars = new Set(ALIASES.join("").replace(/[a-z ]/g, ""));
  const unsafe = [];
  for (let codePoint = 0x80; codePoint <= 0x10FFFF; codePoint += 1) {
    if (codePoint >= 0xD800 && codePoint <= 0xDFFF) continue;
    const char = String.fromCodePoint(codePoint);
    const lower = char.toLocaleLowerCase();
    if (lower === char) continue;
    if (lower.length !== char.length || /[a-z0-9\s]/i.test(lower) || [...lower].some((part) => aliasChars.has(part))) {
      unsafe.push(codePoint);
    }
  }
  assert.deepEqual(unsafe, [0x130, 0x212A]);
});
