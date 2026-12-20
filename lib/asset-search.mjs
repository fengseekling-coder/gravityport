import { compareAssets } from "./asset-sort.js";
import { canonicalSourceTypeOf } from "./generation-session.mjs";
import { searchableAssetName, searchableBusinessFieldValues, searchableSourceValues } from "./asset-search-scope.mjs";

const ASSET_KIND_ALIASES = Object.freeze([
  ["logo", ["logo", "logomark", "brandmark", "brand mark", "品牌logo", "品牌 logo", "品牌标志", "品牌标识", "徽标", "标志", "标识"]],
  ["poster", ["poster", "海报"]],
  ["icon", ["icon", "图标"]],
  ["banner", ["banner", "横幅", "条幅"]],
  ["cover", ["cover", "封面"]],
  ["avatar", ["avatar", "头像"]],
  ["illustration", ["illustration", "illustrative", "插画"]],
  ["photo", ["photo", "photograph", "photography", "照片", "摄影"]],
  ["mockup", ["mockup", "样机"]],
  ["packaging", ["packaging", "package design", "包装"]],
  ["ui", ["ui", "interface", "界面"]],
  ["wallpaper", ["wallpaper", "壁纸"]],
]);

const ASSET_KIND_ALIAS_MAP = new Map(ASSET_KIND_ALIASES);
const ASSET_KIND_ALIAS_REGEX_MAP = new Map(
  ASSET_KIND_ALIASES.flatMap(([, aliases]) => aliases)
    .filter((alias) => /^[a-z0-9][a-z0-9 -]*$/i.test(alias))
    .map((alias) => [alias, new RegExp(`(^|[^a-z0-9])(${escapeRegex(alias)})(?=$|[^a-z0-9])`, "i")]),
);

export const ASSET_SEARCH_WEIGHTS = Object.freeze({
  assetExact: 120,
  idExact: 112,
  tagExact: 108,
  categoryExact: 100,
  groupExact: 96,
  assetContains: 88,
  idContains: 82,
  tagContains: 80,
  categoryContains: 76,
  groupContains: 72,
  styleExact: 68,
  themeExact: 64,
  skillExact: 60,
  styleContains: 54,
  themeContains: 50,
  skillContains: 46,
  promptExact: 44,
  promptContains: 26,
  promptFrequencyStep: 4,
  promptFrequencyCap: 16,
  promptPrefixBonus: 8,
  businessContains: 10,
  sourceContains: 6,
  fallbackContains: 4,
  phraseAssetBonus: 28,
  phraseTagBonus: 24,
  phraseCategoryBonus: 20,
  phraseGroupBonus: 18,
  phrasePromptBonus: 6,
});

export function normalizeAssetSearchQuery(query) {
  return String(query || "").trim().replace(/\s+/gu, " ").toLocaleLowerCase();
}

export function assetSearchTerms(query) {
  const normalized = normalizeAssetSearchQuery(query);
  return normalized ? normalized.split(" ").filter(Boolean) : [];
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function aliasIndex(text, alias) {
  if (!text || !alias) return -1;
  const aliasRegex = ASSET_KIND_ALIAS_REGEX_MAP.get(alias);
  if (aliasRegex) {
    const match = aliasRegex.exec(text);
    return match ? match.index + match[1].length : -1;
  }
  return text.indexOf(alias);
}

function aliasesForKind(kind) {
  return ASSET_KIND_ALIAS_MAP.get(String(kind || "")) || [];
}

export function assetSearchKind(query) {
  const normalized = normalizeAssetSearchQuery(query);
  if (!normalized) return "";
  const matches = ASSET_KIND_ALIASES
    .filter(([, aliases]) => aliases.some((alias) => aliasIndex(normalized, alias) >= 0))
    .map(([kind]) => kind);
  return matches.length === 1 ? matches[0] : "";
}

export function valueMatchesAssetSearchKind(value, kind) {
  const normalized = normalizedScalar(value);
  return aliasesForKind(kind).some((alias) => aliasIndex(normalized, alias) >= 0);
}

// dominantPromptSearchKind runs once per search candidate, on full prompts
// (the SQL kind filter calls it for every match of a kind query, page after
// page). Normalizing each prompt first — trim, collapse whitespace, lowercase —
// copies the whole text several times over. Matching the aliases on the raw
// text instead, with whitespace runs as \s+ and letters case-insensitive,
// finds the same earliest (then longest) alias: the normalization never
// reorders non-space characters, and no alias starts with a space. The
// exceptions are characters whose lowercase form is longer or ASCII (İ, the
// Kelvin sign) and locales with special casing rules; those keep the
// normalizing path. Node keeps the default locale it starts with, so one probe
// at load holds for the process that runs the SQL function.
const PROMPT_KIND_RAW_MATCH_SAFE_LOCALE = "I".toLocaleLowerCase() === "i"
  && "\u00CC".toLocaleLowerCase() === "\u00EC"
  && "I\u0300".toLocaleLowerCase() === "i\u0300";
// U+0130 (İ) lowercases to two characters, U+212A (Kelvin sign) to an ASCII k.
const PROMPT_KIND_RAW_MATCH_UNSAFE_CHARS = /[\u0130\u212A]/;
const PROMPT_KIND_RAW_MATCHER = (() => {
  const kindOfAlias = new Map();
  for (const [kind, aliases] of ASSET_KIND_ALIASES) {
    for (const alias of aliases) if (!kindOfAlias.has(alias)) kindOfAlias.set(alias, kind);
  }
  // Longest first, declaration order among equals: at the leftmost match the
  // first alternative that fits is the alias the normalizing loop would keep.
  const entries = [...kindOfAlias].sort(([a], [b]) => b.length - a.length);
  const alternatives = entries.map(([alias]) => {
    const body = alias.split(" ").map(escapeRegex).join("\\s+");
    return ASSET_KIND_ALIAS_REGEX_MAP.has(alias) ? `(?<![a-z0-9])(${body})(?![a-z0-9])` : `(${body})`;
  });
  return { regex: new RegExp(alternatives.join("|"), "i"), kinds: entries.map(([, kind]) => kind) };
})();

export function dominantPromptSearchKind(prompt) {
  const text = String(prompt || "");
  if (!PROMPT_KIND_RAW_MATCH_SAFE_LOCALE || PROMPT_KIND_RAW_MATCH_UNSAFE_CHARS.test(text)) {
    return dominantPromptSearchKindNormalized(text);
  }
  const match = PROMPT_KIND_RAW_MATCHER.regex.exec(text);
  if (!match) return "";
  for (let group = 1; group < match.length; group += 1) {
    if (match[group] !== undefined) return PROMPT_KIND_RAW_MATCHER.kinds[group - 1];
  }
  return "";
}

// The reference rule: earliest alias in the normalized prompt, longer alias on
// a tie. Exported so tests can hold the raw-text matcher to it.
export function dominantPromptSearchKindNormalized(prompt) {
  const normalized = normalizeAssetSearchQuery(prompt);
  if (!normalized) return "";
  let winner = "";
  let winnerIndex = Number.POSITIVE_INFINITY;
  let winnerAliasLength = 0;
  for (const [kind, aliases] of ASSET_KIND_ALIASES) {
    for (const alias of aliases) {
      const index = aliasIndex(normalized, alias);
      if (index < 0) continue;
      if (index < winnerIndex || (index === winnerIndex && alias.length > winnerAliasLength)) {
        winner = kind;
        winnerIndex = index;
        winnerAliasLength = alias.length;
      }
    }
  }
  return winner;
}

function normalizedScalar(value) {
  return typeof value === "string" || typeof value === "number"
    ? String(value).toLocaleLowerCase()
    : "";
}

// The kind rule's inputs, for stores that persist dominantPromptSearchKind
// results: the alias table, and how this process's default locale lowercases
// the characters whose case mapping differs by locale (Turkish/Azeri dotted
// and dotless I, Lithuanian dot-above). Stored kinds are only valid where
// this fingerprint is the one they were computed under.
export function promptSearchKindRuleFingerprint() {
  const casing = ["I", "\u0130", "\u00CC", "I\u0300", "I\u0307"].map((text) => text.toLocaleLowerCase()).join("|");
  return JSON.stringify({ aliases: ASSET_KIND_ALIASES, casing });
}

// For SQL that tests the structured fields without calling back into
// JavaScript: the aliases of `kind`, each either word-bounded (an ASCII alias:
// no ASCII letter or digit on either side) or a plain substring, as
// valueMatchesAssetSearchKind applies them to lowercased text. The tests are
// exact on text lowercased ASCII-only (SQLite's lower()) when the text holds
// none of `foldUnsafeChars` and `asciiFoldExact` holds for this process's
// locale: then the only case mappings that differ (non-ASCII letters) never
// produce an ASCII letter or digit — the conditions of the raw prompt matcher.
export function searchKindFieldPatterns(kind) {
  return {
    asciiFoldExact: PROMPT_KIND_RAW_MATCH_SAFE_LOCALE,
    foldUnsafeChars: "\u0130\u212A",
    aliases: aliasesForKind(kind).map((alias) => ({ alias, wordBounded: ASSET_KIND_ALIAS_REGEX_MAP.has(alias) })),
  };
}

// Kind matches on the short structured fields only (name, id, category,
// group, style, theme, skill, tags) — the prompt half of the rule lives in
// dominantPromptSearchKind, which SQLite stores pre-computed.
export function assetFieldsMatchSearchKind(asset, kind) {
  if (!kind) return true;
  const structuredValues = [
    asset?.asset,
    asset?.id,
    asset?.category,
    asset?.group,
    asset?.style,
    asset?.theme,
    asset?.skill,
    ...(Array.isArray(asset?.tags) ? asset.tags : []),
  ];
  return structuredValues.some((value) => valueMatchesAssetSearchKind(value, kind));
}

export function assetMatchesSearchKind(asset, kind) {
  if (!kind) return true;
  if (assetFieldsMatchSearchKind(asset, kind)) return true;
  return dominantPromptSearchKind(asset?.prompt) === kind;
}

function assetMatchesKindIntent(asset, query) {
  return assetMatchesSearchKind(asset, assetSearchKind(query));
}

function promptTermScore(prompt, term) {
  if (!prompt || !term || !prompt.includes(term)) return 0;
  if (prompt === term) return ASSET_SEARCH_WEIGHTS.promptExact;
  const occurrences = prompt.split(term).length - 1;
  const frequencyBonus = Math.min(
    ASSET_SEARCH_WEIGHTS.promptFrequencyCap,
    Math.max(0, occurrences - 1) * ASSET_SEARCH_WEIGHTS.promptFrequencyStep,
  );
  const prefixBonus = prompt.trimStart().startsWith(term) ? ASSET_SEARCH_WEIGHTS.promptPrefixBonus : 0;
  return ASSET_SEARCH_WEIGHTS.promptContains + frequencyBonus + prefixBonus;
}

function bestTermScore(asset, term) {
  const name = normalizedScalar(asset?.asset);
  const id = normalizedScalar(asset?.id);
  // Contains-matching runs against the searchable name (machine-generated
  // segments stripped, see searchableAssetName). The exact comparisons stay on
  // the raw full names so a whole id / file name pasted from the Inspector
  // still hits — the SQL twin is the mosa_asset_exact_match helper.
  const searchName = normalizedScalar(searchableAssetName(asset?.asset));
  const searchId = normalizedScalar(searchableAssetName(asset?.id));
  const tags = Array.isArray(asset?.tags) ? asset.tags.map(normalizedScalar).filter(Boolean) : [];
  const category = normalizedScalar(asset?.category);
  const group = normalizedScalar(asset?.group);
  const style = normalizedScalar(asset?.style);
  const theme = normalizedScalar(asset?.theme);
  const skill = normalizedScalar(asset?.skill);
  const prompt = normalizedScalar(asset?.prompt);
  const curationNote = normalizedScalar(asset?.curation_note);
  const businessValues = searchableBusinessFieldValues(asset?.business_fields).map(normalizedScalar).filter(Boolean);
  const sourceValues = searchableSourceValues(asset?.source, canonicalSourceTypeOf(asset)).map(normalizedScalar).filter(Boolean);

  if (name === term) return ASSET_SEARCH_WEIGHTS.assetExact;
  if (id === term) return ASSET_SEARCH_WEIGHTS.idExact;
  if (tags.includes(term)) return ASSET_SEARCH_WEIGHTS.tagExact;
  if (category === term) return ASSET_SEARCH_WEIGHTS.categoryExact;
  if (group === term) return ASSET_SEARCH_WEIGHTS.groupExact;
  if (searchName.includes(term)) return ASSET_SEARCH_WEIGHTS.assetContains;
  if (searchId.includes(term)) return ASSET_SEARCH_WEIGHTS.idContains;
  if (tags.some((value) => value.includes(term))) return ASSET_SEARCH_WEIGHTS.tagContains;
  if (category.includes(term)) return ASSET_SEARCH_WEIGHTS.categoryContains;
  if (group.includes(term)) return ASSET_SEARCH_WEIGHTS.groupContains;
  if (style === term) return ASSET_SEARCH_WEIGHTS.styleExact;
  if (theme === term) return ASSET_SEARCH_WEIGHTS.themeExact;
  if (skill === term) return ASSET_SEARCH_WEIGHTS.skillExact;
  if (style.includes(term)) return ASSET_SEARCH_WEIGHTS.styleContains;
  if (theme.includes(term)) return ASSET_SEARCH_WEIGHTS.themeContains;
  if (skill.includes(term)) return ASSET_SEARCH_WEIGHTS.skillContains;
  const promptScore = promptTermScore(prompt, term);
  if (promptScore) return promptScore;
  if (businessValues.some((value) => value.includes(term))) return ASSET_SEARCH_WEIGHTS.businessContains;
  if (sourceValues.some((value) => value.includes(term))) return ASSET_SEARCH_WEIGHTS.sourceContains;
  if (curationNote.includes(term)) return ASSET_SEARCH_WEIGHTS.fallbackContains;
  return 0;
}

function phraseBonus(asset, phrase) {
  if (!phrase) return 0;
  const name = normalizedScalar(searchableAssetName(asset?.asset));
  const tags = Array.isArray(asset?.tags) ? asset.tags.map(normalizedScalar).filter(Boolean) : [];
  const category = normalizedScalar(asset?.category);
  const group = normalizedScalar(asset?.group);
  const prompt = normalizedScalar(asset?.prompt);
  if (name === phrase || name.includes(phrase)) return ASSET_SEARCH_WEIGHTS.phraseAssetBonus;
  if (tags.some((value) => value === phrase || value.includes(phrase))) return ASSET_SEARCH_WEIGHTS.phraseTagBonus;
  if (category === phrase || category.includes(phrase)) return ASSET_SEARCH_WEIGHTS.phraseCategoryBonus;
  if (group === phrase || group.includes(phrase)) return ASSET_SEARCH_WEIGHTS.phraseGroupBonus;
  if (prompt.includes(phrase)) return ASSET_SEARCH_WEIGHTS.phrasePromptBonus;
  return 0;
}

export function assetSearchScore(asset, query) {
  const terms = assetSearchTerms(query);
  if (!terms.length) return 0;
  if (!assetMatchesKindIntent(asset, query)) return 0;
  let score = 0;
  for (const term of terms) {
    const termScore = bestTermScore(asset, term);
    if (!termScore) return 0;
    score += termScore;
  }
  return score + phraseBonus(asset, normalizeAssetSearchQuery(query));
}

export function compareAssetSearchResults(query, sort, left, right) {
  const rankDifference = assetSearchScore(right, query) - assetSearchScore(left, query);
  return rankDifference || compareAssets(sort, left, right);
}
