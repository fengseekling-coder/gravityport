// Commit message gate, called from .githooks/commit-msg with the message file.
//   1. The first line is an English conventional commit: `type(scope)?: subject`.
//   2. Day-to-day work never bumps the package version; only the release commit
//      (`chore(release): ...`, made after `npm run release:prepare`) may.
//
// CONTRIBUTING.md does not require conventional commits from outside
// contributors, so both rules run only when the machine-local guards are on
// (see local-guards.mjs). Escape hatch: GRAVITYPORT_SKIP_COMMIT_MSG_GUARD=1.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localGuardsEnabled } from "./local-guards.mjs";

export const SKIP_ENV = "GRAVITYPORT_SKIP_COMMIT_MSG_GUARD";
export const COMMIT_TYPES = ["feat", "fix", "chore", "docs", "test", "refactor", "perf", "build", "ci", "style", "revert"];

const CONVENTIONAL = new RegExp(`^(?:${COMMIT_TYPES.join("|")})(?:\\([a-z0-9][a-z0-9._/-]*\\))?!?: \\S`);
const EXEMPT = /^(?:Merge |Revert |fixup! |squash! )/;
const RELEASE_SUBJECT = /^chore\(release\)!?: /;
// CJK ideographs, kana, Hangul, CJK punctuation and full-width forms.
const CJK = /[⺀-鿿가-힯豈-﫿＀-￯]/;

/** First line that is neither empty nor a git comment. */
export function firstMessageLine(message) {
  for (const line of String(message ?? "").split(/\r?\n/)) {
    if (line.startsWith("#")) continue;
    if (line.trim() === "") continue;
    return line;
  }
  return "";
}

/** Pure decision: { allowed, problems }. */
export function evaluateCommitMessage({ localGuards, env = {}, message, versionChanged = false }) {
  if (!localGuards) return { allowed: true, problems: [] };
  if (env[SKIP_ENV] === "1") return { allowed: true, problems: [] };
  const subject = firstMessageLine(message);
  const problems = [];
  if (!EXEMPT.test(subject)) {
    if (CJK.test(subject)) problems.push("the first line must be written in English (no Chinese characters)");
    if (!CONVENTIONAL.test(subject)) {
      problems.push(`the first line must look like \`type(scope): subject\` with type one of ${COMMIT_TYPES.join(", ")}`);
    }
  }
  if (versionChanged && !RELEASE_SUBJECT.test(subject)) {
    problems.push("this commit changes the \"version\" in package.json, but it is not a release commit");
  }
  return { allowed: problems.length === 0, problems };
}

export function refusalMessage(problems, subject) {
  const lines = [
    "Refusing this commit message:",
    ...problems.map((problem) => `  - ${problem}`),
    "",
    `First line: ${subject || "(empty)"}`,
    "",
    "Format: English conventional commits, for example `fix(library): keep tags after a note edit`.",
    "Merge, Revert, fixup! and squash! commits are exempt.",
  ];
  if (problems.some((problem) => problem.includes("package.json"))) {
    lines.push(
      "",
      "Day-to-day development does not bump the version. `npm run release:prepare` changes it for a release,",
      "and that commit is named `chore(release): GravityPort <version> ...`. Undo the version change before committing.",
    );
  }
  lines.push("", `To bypass once: ${SKIP_ENV}=1 git commit ...`);
  return lines.join("\n");
}

function versionOf(source) {
  try { return JSON.parse(source).version ?? null; } catch { return null; }
}

/** True when the staged package.json carries a different version than HEAD. */
function stagedVersionChanged(cwd) {
  const show = (spec) => {
    try {
      return execFileSync("git", ["show", spec], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
    } catch { return null; }
  };
  const staged = show(":package.json");
  const head = show("HEAD:package.json");
  if (staged === null || head === null) return false;
  return versionOf(staged) !== versionOf(head);
}

function main(argv) {
  const file = argv[2];
  if (!file) return 0;
  const cwd = process.cwd();
  const localGuards = localGuardsEnabled({ cwd });
  if (!localGuards) return 0;
  let message;
  try { message = readFileSync(file, "utf8"); } catch { return 0; }
  const decision = evaluateCommitMessage({
    localGuards,
    env: process.env,
    message,
    versionChanged: stagedVersionChanged(cwd),
  });
  if (decision.allowed) return 0;
  console.error(refusalMessage(decision.problems, firstMessageLine(message)));
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv);
}
