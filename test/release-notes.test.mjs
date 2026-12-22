// release-notes.test.mjs — unit tests for lib/release-notes.mjs against the
// real module, including the actual release-notes.json shipped in the repo.
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";

import { formatManifestNotes, formatNotesText, notesForVersion, readReleaseNotes } from "../lib/release-notes.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
const repoNotesPath = join(repositoryRoot, "release-notes.json");

let tempRoot;
let fixturePath;

before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "mosa-release-notes-"));
  fixturePath = async (content) => {
    const path = join(tempRoot, `fixture-${fixturePath.sequence++}.json`);
    await writeFile(path, JSON.stringify(content), "utf8");
    return path;
  };
  fixturePath.sequence = 0;
});

after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

const validData = {
  schema: 2,
  unreleased: { zh: ["下个版本的说明"], en: ["Next release note"] },
  releases: [
    { version: "1.1.0", date: "2026-10-01", zh: ["第一条"], en: ["First"] },
    { version: "1.0.0", date: "2026-09-01", zh: ["旧的一条"], en: ["Older"] },
  ],
};

const sectionedData = {
  schema: 2,
  releases: [
    {
      version: "2.0.0",
      date: "2026-10-25",
      zh: { new: ["新功能一"], improved: ["优化一"], fixed: ["修复一"], other: ["其他一"] },
      en: { new: ["New one"], improved: ["Improved one"], fixed: ["Fixed one"], other: ["Other one"] },
    },
  ],
};

describe("readReleaseNotes", () => {
  it("accepts the release-notes.json shipped in the repository", () => {
    const data = readReleaseNotes(repoNotesPath);
    assert.equal(data.schema, 2);
    assert.ok(Array.isArray(data.releases) && data.releases.length > 0);
  });

  it("keeps the newest version within the 3000 characters the update manifest carries", () => {
    // prepare-desktop-release-manifest.mjs and desktop/update-service.mjs cut the text there without an error.
    const data = readReleaseNotes(repoNotesPath);
    const { version } = data.releases[0];
    const entry = notesForVersion(data, version);
    for (const lang of ["zh", "en"]) {
      const { length } = formatManifestNotes(entry[lang], lang).trim();
      assert.ok(length <= 3000, `${version} ${lang} notes have ${length} characters`);
    }
  });

  it("accepts a well-formed fixture", async () => {
    const path = await fixturePath(validData);
    const data = readReleaseNotes(path);
    assert.equal(data.releases.length, 2);
  });

  it("rejects a missing schema with the field position", async () => {
    const { schema: _schema, ...withoutSchema } = validData;
    const path = await fixturePath(withoutSchema);
    assert.throws(() => readReleaseNotes(path), /schema/);
  });

  it("rejects an empty sentence with the exact line position", async () => {
    const path = await fixturePath({
      ...validData,
      releases: [{ version: "1.1.0", date: "2026-10-01", zh: ["  "], en: ["First"] }],
    });
    assert.throws(() => readReleaseNotes(path), /releases\[0\].*zh\[0\]/);
  });

  it("rejects a sentence longer than 300 characters with the exact line position", async () => {
    const path = await fixturePath({
      ...validData,
      releases: [{ version: "1.1.0", date: "2026-10-01", zh: ["一".repeat(301)], en: ["First"] }],
    });
    assert.throws(() => readReleaseNotes(path), /releases\[0\].*zh\[0\].*300/);
  });

  it("rejects a duplicated version with the entry position", async () => {
    const path = await fixturePath({
      ...validData,
      releases: [
        { version: "1.1.0", date: "2026-10-01", zh: ["一条"], en: ["One"] },
        { version: "1.1.0", date: "2026-10-02", zh: ["又一条"], en: ["Two"] },
      ],
    });
    assert.throws(() => readReleaseNotes(path), /releases\[1\].*1\.1\.0.*重复/);
  });

  it("rejects a zh that is not an array", async () => {
    const path = await fixturePath({
      ...validData,
      releases: [{ version: "1.1.0", date: "2026-10-01", zh: "一条", en: ["First"] }],
    });
    assert.throws(() => readReleaseNotes(path), /releases\[0\].*\.zh/);
  });

  it("accepts an empty unreleased but not an empty release entry", async () => {
    const emptyUnreleased = await fixturePath({ ...validData, unreleased: { zh: [], en: [] } });
    assert.doesNotThrow(() => readReleaseNotes(emptyUnreleased));
    const emptyRelease = await fixturePath({
      ...validData,
      releases: [{ version: "1.1.0", date: "2026-10-01", zh: [], en: ["First"] }],
    });
    assert.throws(() => readReleaseNotes(emptyRelease), /releases\[0\].*\.zh/);
  });

  it("accepts a sectioned release entry", async () => {
    const path = await fixturePath(sectionedData);
    const data = readReleaseNotes(path);
    assert.equal(data.releases.length, 1);
  });

  it("accepts a sectioned unreleased, including an all-empty one", async () => {
    const filled = await fixturePath({
      ...validData,
      unreleased: { zh: { new: ["计划中的新功能"] }, en: { new: ["Planned"] } },
    });
    assert.doesNotThrow(() => readReleaseNotes(filled));
    const empty = await fixturePath({
      ...validData,
      unreleased: { zh: { new: [] }, en: { other: [] } },
    });
    assert.doesNotThrow(() => readReleaseNotes(empty));
  });

  it("rejects a key outside the four sections with the field position", async () => {
    const path = await fixturePath({
      ...validData,
      releases: [{ version: "2.0.0", date: "2026-10-25", zh: { new: ["一"], featured: ["二"] }, en: { new: ["One"], featured: ["Two"] } }],
    });
    assert.throws(() => readReleaseNotes(path), /releases\[0\].*zh.*featured/);
  });

  it("rejects zh and en of different shapes", async () => {
    const path = await fixturePath({
      ...validData,
      releases: [{ version: "2.0.0", date: "2026-10-25", zh: ["平铺"], en: { new: ["Sectioned"] } }],
    });
    assert.throws(() => readReleaseNotes(path), /releases\[0\].*同一种形状/);
  });

  it("rejects a release entry whose sections are all empty", async () => {
    const path = await fixturePath({
      ...validData,
      releases: [{ version: "2.0.0", date: "2026-10-25", zh: { new: [] }, en: { other: [] } }],
    });
    assert.throws(() => readReleaseNotes(path), /releases\[0\].*zh.*全为空/);
  });

  it("rejects an empty section line with the section position", async () => {
    const path = await fixturePath({
      ...validData,
      releases: [{ version: "2.0.0", date: "2026-10-25", zh: { new: ["  "] }, en: { new: ["One"] } }],
    });
    assert.throws(() => readReleaseNotes(path), /releases\[0\].*zh\.new\[0\]/);
  });

  it("rejects a section line longer than 300 characters with the section position", async () => {
    const path = await fixturePath({
      ...validData,
      releases: [{ version: "2.0.0", date: "2026-10-25", zh: { fixed: ["一".repeat(301)] }, en: { fixed: ["One"] } }],
    });
    assert.throws(() => readReleaseNotes(path), /releases\[0\].*zh\.fixed\[0\].*300/);
  });
});

describe("notesForVersion", () => {
  it("finds an entry and wraps a legacy flat list into one sectionless group", () => {
    assert.deepEqual(notesForVersion(validData, "1.1.0"), {
      zh: [{ key: null, lines: ["第一条"] }],
      en: [{ key: null, lines: ["First"] }],
      date: "2026-10-01",
    });
  });

  it("normalizes a sectioned entry into the fixed-order groups, skipping empty ones", () => {
    const data = {
      schema: 2,
      releases: [{
        version: "2.0.0",
        date: "2026-10-25",
        zh: { fixed: ["修复一"], new: ["新功能一"], other: [] },
        en: { new: ["New one"] },
      }],
    };
    assert.deepEqual(notesForVersion(data, "2.0.0"), {
      zh: [{ key: "new", lines: ["新功能一"] }, { key: "fixed", lines: ["修复一"] }],
      en: [{ key: "new", lines: ["New one"] }],
      date: "2026-10-25",
    });
  });

  it("matches a v-prefixed query against a plain version", () => {
    assert.equal(notesForVersion(validData, "v1.0.0").date, "2026-09-01");
  });

  it("returns null for an unknown version", () => {
    assert.equal(notesForVersion(validData, "9.9.9"), null);
    assert.equal(notesForVersion(validData, ""), null);
  });
});

describe("formatNotesText", () => {
  it("joins one bullet-prefixed sentence per line", () => {
    assert.equal(formatNotesText(["第一条", "第二条"]), "• 第一条\n• 第二条");
    assert.equal(formatNotesText(["only"]), "• only");
  });
});

describe("formatManifestNotes", () => {
  it("prefixes sectioned entries so old App versions render a readable flat list", () => {
    const groups = [
      { key: "new", lines: ["新功能一", "新功能二"] },
      { key: "fixed", lines: ["修复一"] },
    ];
    assert.equal(formatManifestNotes(groups, "zh"), "• 新增：新功能一\n• 新增：新功能二\n• 修复：修复一");
    assert.equal(formatManifestNotes(groups, "en"), "• New: 新功能一\n• New: 新功能二\n• Fixed: 修复一");
  });

  it("leaves legacy flat groups unprefixed", () => {
    assert.equal(formatManifestNotes([{ key: null, lines: ["第一条", "第二条"] }], "zh"), "• 第一条\n• 第二条");
    assert.equal(formatManifestNotes([{ key: null, lines: ["First"] }], "en"), "• First");
  });
});

// ---------------------------------------------------------------------------
// Build gate (scripts/write-build-identity.mjs) — runs the real script as a
// subprocess inside a temp mini-repo (scripts/ + lib/ + server.mjs copied,
// minimal dist/ and package.json) so the real dist/ is never touched.
// ---------------------------------------------------------------------------

describe("write-build-identity release-notes gate", () => {
  const gateVersion = "0.0.0-gate-test";
  let gateRoot;

  before(async () => {
    gateRoot = await mkdtemp(join(tmpdir(), "mosa-release-notes-gate-"));
    await mkdir(join(gateRoot, "scripts"), { recursive: true });
    await mkdir(join(gateRoot, "web", "gravityport", "dist"), { recursive: true });
    await cp(join(repositoryRoot, "lib"), join(gateRoot, "lib"), { recursive: true });
    await cp(join(repositoryRoot, "scripts", "write-build-identity.mjs"), join(gateRoot, "scripts", "write-build-identity.mjs"));
    await cp(join(repositoryRoot, "server.mjs"), join(gateRoot, "server.mjs"));
    await writeFile(join(gateRoot, "package.json"), JSON.stringify({ version: gateVersion }), "utf8");
    await writeFile(join(gateRoot, "web", "gravityport", "dist", "index.html"), "<!doctype html>", "utf8");
  });

  after(async () => {
    await rm(gateRoot, { recursive: true, force: true });
  });

  async function runGate({ distribution, releaseNotes }) {
    if (releaseNotes === undefined) {
      await rm(join(gateRoot, "release-notes.json"), { force: true });
    } else {
      await writeFile(join(gateRoot, "release-notes.json"), JSON.stringify(releaseNotes), "utf8");
    }
    const env = { ...process.env };
    if (distribution) env.MOSA_RELEASE_DISTRIBUTION = distribution;
    else delete env.MOSA_RELEASE_DISTRIBUTION;
    try {
      const stdout = execFileSync(process.execPath, [join(gateRoot, "scripts", "write-build-identity.mjs")], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { ok: true, stdout: String(stdout) };
    } catch (error) {
      return { ok: false, stderr: String(error?.stderr || "") };
    }
  }

  const gateNotes = {
    schema: 2,
    unreleased: { zh: ["一条"], en: ["One"] },
    releases: [{ version: gateVersion, date: "2026-10-17", zh: ["说明"], en: ["Note"] }],
  };

  it("fails a preview build when the version has no release-notes entry", async () => {
    const result = await runGate({ distribution: "preview", releaseNotes: { ...gateNotes, releases: [] } });
    assert.equal(result.ok, false);
    assert.match(result.stderr, new RegExp(`release-notes\\.json 缺少 ${gateVersion} 的更新说明`));
  });

  it("writes the identity once the version has a release-notes entry", async () => {
    const result = await runGate({ distribution: "preview", releaseNotes: gateNotes });
    assert.equal(result.ok, true, result.stderr);
    const identity = JSON.parse(await readFile(join(gateRoot, "web", "gravityport", "dist", "build-identity.json"), "utf8"));
    assert.equal(identity.productVersion, gateVersion);
    assert.equal(identity.distribution, "preview");
  });

  it("does not require a version entry for a development build", async () => {
    const result = await runGate({ distribution: null, releaseNotes: { ...gateNotes, releases: [] } });
    assert.equal(result.ok, true, result.stderr);
  });

  it("still validates the file format for a development build", async () => {
    const result = await runGate({
      distribution: null,
      releaseNotes: { schema: 3, unreleased: {}, releases: [] },
    });
    assert.equal(result.ok, false);
    assert.match(result.stderr, /schema/);
  });
});

// ---------------------------------------------------------------------------
// Wording gate. Mechanical part of the release-note style (formal verb-first
// product prose, results only). "Starts with a verb" cannot be judged by a
// machine and stays a review item.
//
// Scope: `unreleased` and every release from STYLE_ENFORCED_FROM on. The style
// was fixed on 2026-11-23 (0.3.17); earlier published entries use "you", "一下"
// and similar wording and stay untouched, since they are already shipped.
// The rule set itself is checked against those older entries below so a rule
// that stops catching anything is noticed.
// ---------------------------------------------------------------------------

const STYLE_ENFORCED_FROM = "0.3.17";
const MAX_LINE_LENGTH = { zh: 120, en: 300 };

// Colloquial or second-person wording that reads like a spoken explanation.
const COLLOQUIAL_ZH = ["一眼", "一下", "搞定", "顺手", "就能", "啥", "咋", "贼", "超级", "秒懂", "小伙伴", "你", "您"];
const FIRST_PERSON_ZH = ["我们", "咱"];
const COLLOQUIAL_EN = [
  /\byou(?:r|rs|rself)?\b/i, /\bjust\b/i, /\beasily\b/i, /\bsimply\b/i, /\bawesome\b/i, /\bsuper\b/i,
  /\bgonna\b/i, /\bkinda\b/i, /\bstuff\b/i, /\ba bit\b/i, /\b\w+n't\b/i, /\b\w+'(?:ve|re|ll|d)\b/i,
];
const FIRST_PERSON_EN = [/\bwe\b/i, /\bour\b/i, /\bus\b/i, /\bI\b/, /\bmy\b/i];
// Task numbers, issue numbers, task-sheet ids, branch names and file paths.
const INTERNAL_TRACES = [
  { label: "issue or PR number", pattern: /#\d+/ },
  { label: "task number", pattern: /(?:任务|单号)\s*\d+|\b[Tt]ask\s*\d+/ },
  { label: "task-sheet id", pattern: /\bN\d{2}[A-Za-z0-9]*\b/ },
  { label: "branch name", pattern: /\b(?:batch|chore|feat|fix|release|hotfix)\/[\w./-]+/ },
  { label: "file path", pattern: /(?:^|[\s(（「])(?:\.{0,2}\/)?[\w.-]+\/[\w./-]*[\w-]\.\w{1,5}\b|\b[\w-]+\.(?:mjs|cjs|ts|tsx|json|md|yml|yaml|sh)\b|\/Users\/|~\// },
];

/** Returns the wording problems of one release-note sentence (empty when clean). */
function lintReleaseNote(line, lang) {
  const problems = [];
  const text = String(line);
  if (lang === "zh") {
    for (const word of COLLOQUIAL_ZH) if (text.includes(word)) problems.push(`colloquial or second-person wording "${word}"`);
    for (const word of FIRST_PERSON_ZH) if (text.includes(word)) problems.push(`first person "${word}"`);
    // Ends with 。, optionally closed by a quote/bracket or followed by a trailing "（...）" tag.
    if (!/。[」）”"'’]?(?:（[^（）]*）)?$/.test(text)) problems.push("a Chinese sentence must end with 。");
  } else {
    for (const pattern of COLLOQUIAL_EN) { const m = text.match(pattern); if (m) problems.push(`colloquial or second-person wording "${m[0]}"`); }
    for (const pattern of FIRST_PERSON_EN) { const m = text.match(pattern); if (m) problems.push(`first person "${m[0]}"`); }
    if (!/\.[)"”']?(?:\s\([^()]*\))?$/.test(text)) problems.push("an English sentence must end with a period");
  }
  for (const { label, pattern } of INTERNAL_TRACES) { const m = text.match(pattern); if (m) problems.push(`internal trace (${label}) "${m[0].trim()}"`); }
  if (text.length > MAX_LINE_LENGTH[lang]) problems.push(`longer than ${MAX_LINE_LENGTH[lang]} characters`);
  return problems;
}

function noteLines(group) {
  if (Array.isArray(group)) return group;
  return Object.values(group || {}).flat();
}

function versionAtLeast(version, floor) {
  const parse = (value) => String(value).split("-")[0].split(".").map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parse(version), parse(floor)];
  for (let i = 0; i < 3; i += 1) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return !String(version).includes("-");
}

describe("release-note wording gate", () => {
  const data = readReleaseNotes(repoNotesPath);
  const scoped = [
    { name: "unreleased", entry: data.unreleased || {} },
    ...data.releases.filter((release) => versionAtLeast(release.version, STYLE_ENFORCED_FROM)).map((release) => ({ name: release.version, entry: release })),
  ];

  it("keeps unreleased and the releases since 0.3.17 free of colloquial wording, first person, internal traces and bad endings", () => {
    const failures = [];
    for (const { name, entry } of scoped) {
      for (const lang of ["zh", "en"]) {
        for (const line of noteLines(entry[lang])) {
          for (const problem of lintReleaseNote(line, lang)) failures.push(`${name} ${lang}: ${problem} :: ${line.slice(0, 60)}`);
        }
      }
    }
    assert.deepEqual(failures, []);
  });

  it("covers at least the published releases from 0.3.17 on", () => {
    assert.ok(scoped.length >= 3, "the gate must see unreleased plus 0.3.17 to the latest release");
  });

  it("rejects colloquial and second-person wording", () => {
    assert.ok(lintReleaseNote("点一下就完成更新。", "zh").length > 0);
    assert.ok(lintReleaseNote("你的指令会保留。", "zh").length > 0);
    assert.ok(lintReleaseNote("Settings lets you pick a folder.", "en").length > 0);
    assert.ok(lintReleaseNote("Just click Update.", "en").length > 0);
    assert.ok(lintReleaseNote("It doesn't reload any more.", "en").length > 0);
  });

  it("rejects first person", () => {
    assert.ok(lintReleaseNote("我们修复了导入问题。", "zh").length > 0);
    assert.ok(lintReleaseNote("咱们的备份更快。", "zh").length > 0);
    assert.ok(lintReleaseNote("We fixed the import.", "en").length > 0);
  });

  it("rejects internal traces", () => {
    assert.ok(lintReleaseNote("修复导入失败的问题（#369）。", "zh").length > 0);
    assert.ok(lintReleaseNote("修复 N06R7 提到的重复问题。", "zh").length > 0);
    assert.ok(lintReleaseNote("按任务 437 调整发版。", "zh").length > 0);
    assert.ok(lintReleaseNote("Fixed a bug on batch/2026-12-04b.", "en").length > 0);
    assert.ok(lintReleaseNote("Fixed a crash in lib/sqlite-asset-store.mjs.", "en").length > 0);
    assert.ok(lintReleaseNote("Fixed a crash in server.mjs.", "en").length > 0);
    assert.ok(lintReleaseNote("修复 scripts/release-prepare.mjs 的问题。", "zh").length > 0);
  });

  it("rejects wrong sentence endings", () => {
    assert.ok(lintReleaseNote("修复导入失败的问题", "zh").length > 0);
    assert.ok(lintReleaseNote("修复导入失败的问题.", "zh").length > 0);
    assert.ok(lintReleaseNote("Fixed the import", "en").length > 0);
    assert.ok(lintReleaseNote("Fixed the import。", "en").length > 0);
  });

  it("rejects an over-long sentence", () => {
    assert.ok(lintReleaseNote(`${"修复".repeat(70)}。`, "zh").length > 0);
    assert.ok(lintReleaseNote(`${"Fixed ".repeat(60)}.`, "en").length > 0);
  });

  it("accepts the formal wording the style asks for", () => {
    assert.deepEqual(lintReleaseNote("重新设计浏览器扩展设置页，集中展示与 GravityPort 的连接状态，并新增英文界面。", "zh"), []);
    assert.deepEqual(lintReleaseNote("修复删除图片后，详情栏未落到第一张的问题。（浏览器扩展 0.15.44）", "zh"), []);
    assert.deepEqual(lintReleaseNote("Redesigned the browser extension settings page to surface the connection status with GravityPort, and added an English interface.", "en"), []);
    assert.deepEqual(lintReleaseNote("Requires Node.js 22 or newer.", "en"), []);
  });

  it("still catches wording in the older entries, which are exempt on purpose", () => {
    const older = data.releases.filter((release) => !versionAtLeast(release.version, STYLE_ENFORCED_FROM));
    const hits = older.flatMap((release) => ["zh", "en"].flatMap((lang) => noteLines(release[lang]).flatMap((line) => lintReleaseNote(line, lang))));
    assert.ok(hits.length > 0, "the rules should still flag the pre-0.3.17 wording they were derived from");
  });
});
