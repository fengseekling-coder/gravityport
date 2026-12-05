// Extension requests to the local GravityPort service must not be GET.
//
// Why: Chrome sends no Origin header on a GET from an extension that has host
// permission for the address (a POST does carry it). The service decides who
// may call its web-capture routes by that Origin, so a GET is always refused
// with 403 CROSS_SITE_REQUEST. A Node-driven test that adds Origin by hand
// never sees this; only the real extension does.
//
// Exempt: GET /api/health, which the service answers without an Origin check.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

const EXTENSIONS_DIR = new URL("../extensions/", import.meta.url);
const LOCAL_ROUTE = /\/api\/(?:web-capture|ingest\/web-capture)/;
const CALLEES = ["fetchWithTimeout", "fetch"];

async function* scriptFiles(dirUrl) {
  for (const entry of await readdir(dirUrl, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const child = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dirUrl);
    if (entry.isDirectory()) yield* scriptFiles(child);
    else if (/\.(?:js|mjs)$/.test(entry.name)) yield child;
  }
}

// Returns the text between the call's parentheses, skipping strings/templates.
function callArguments(source, openIndex) {
  let depth = 0;
  let quote = "";
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex + 1, i);
    }
  }
  return source.slice(openIndex + 1);
}

function localServiceCalls(source) {
  const calls = [];
  const pattern = new RegExp(`(?<![\\w.])(?:${CALLEES.join("|")})\\(`, "g");
  for (const match of source.matchAll(pattern)) {
    const args = callArguments(source, match.index + match[0].length - 1);
    if (!LOCAL_ROUTE.test(args)) continue;
    const line = source.slice(0, match.index).split("\n").length;
    calls.push({ line, args });
  }
  return calls;
}

function usesNonGetMethod(args) {
  const method = /\bmethod\s*:\s*["'`]([A-Za-z]+)["'`]/.exec(args);
  return Boolean(method) && method[1].toUpperCase() !== "GET";
}

test("extension requests to the local web-capture service never use GET", async () => {
  const violations = [];
  let checked = 0;
  for await (const fileUrl of scriptFiles(EXTENSIONS_DIR)) {
    const source = await readFile(fileUrl, "utf8");
    for (const call of localServiceCalls(source)) {
      checked += 1;
      if (!usesNonGetMethod(call.args)) {
        violations.push(`${fileUrl.pathname.split("/extensions/")[1]}:${call.line}`);
      }
    }
  }
  assert.ok(checked >= 10, `expected to find the extension's local-service requests, found ${checked}`);
  assert.deepEqual(
    violations,
    [],
    "These extension requests to the local service must set an explicit non-GET method "
      + '(e.g. method: "POST"). Chrome sends no Origin header on an extension GET to an address '
      + "covered by host permissions, so the service cannot verify the caller and answers 403 "
      + "CROSS_SITE_REQUEST. Re-send the request as POST instead of loosening the server check. "
      + `Offending calls: ${violations.join(", ")}`,
  );
});

test("local-service request scanner flags GET and missing methods", () => {
  const bad = localServiceCalls('fetchWithTimeout(`${base}/api/web-capture/pair/${id}`, { cache: "no-cache" }, 1)');
  assert.equal(bad.length, 1);
  assert.equal(usesNonGetMethod(bad[0].args), false);
  const explicitGet = localServiceCalls('fetch(`${b}/api/ingest/web-capture-status`, { method: "GET" })');
  assert.equal(usesNonGetMethod(explicitGet[0].args), false);
  const good = localServiceCalls('fetch(`${b}/api/web-capture/pair`, { method: "POST" })');
  assert.equal(usesNonGetMethod(good[0].args), true);
  assert.equal(localServiceCalls('fetch(`${b}/api/health`, { cache: "no-cache" })').length, 0);
});
