import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { localAiBuildFromEnv } from "../web/gravityport/local-build-flags.mjs";

// Released builds must keep the AI line behind its localStorage switch; only a
// local preview package built with GRAVITYPORT_LOCAL_AI=1 shows it.
test("GRAVITYPORT_LOCAL_AI turns the local AI build on only for the exact string 1", () => {
  assert.equal(localAiBuildFromEnv({ GRAVITYPORT_LOCAL_AI: "1" }), true);
  for (const value of [undefined, "", "0", "true", "yes", " 1", "1 "]) {
    assert.equal(localAiBuildFromEnv({ GRAVITYPORT_LOCAL_AI: value }), false, JSON.stringify(value));
  }
  assert.equal(localAiBuildFromEnv({}), false);
  assert.equal(localAiBuildFromEnv(undefined), false);
});

test("release workflows never set GRAVITYPORT_LOCAL_AI", async () => {
  const { readdir } = await import("node:fs/promises");
  const dir = new URL("../.github/workflows/", import.meta.url);
  for (const file of await readdir(dir)) {
    const text = await readFile(new URL(file, dir), "utf8");
    assert.doesNotMatch(text, /GRAVITYPORT_LOCAL_AI/, `${file} must not build the local AI preview`);
  }
});

test("both AI entry points honour the local AI build", async () => {
  for (const file of ["ai-entry.ts", "learning-library-entry.ts"]) {
    const text = await readFile(new URL(`../web/gravityport/src/${file}`, import.meta.url), "utf8");
    assert.match(text, /import\.meta\.env\.DEV \|\| \(typeof __GRAVITYPORT_LOCAL_AI_BUILD__ === "boolean" && __GRAVITYPORT_LOCAL_AI_BUILD__\)/, file);
  }
  const config = await readFile(new URL("../web/gravityport/vite.config.ts", import.meta.url), "utf8");
  assert.match(config, /__GRAVITYPORT_LOCAL_AI_BUILD__: JSON\.stringify\(localAiBuildFromEnv\(env\)\)/);
});

// The development channel also keeps Pinterest first connections open: the
// maintainer can connect again after disconnecting while they are closed for
// everyone else. dev-channel/publish.mjs refuses a package that still carries
// either localStorage switch.
test("Pinterest first connections honour the local build", async () => {
  const text = await readFile(new URL("../web/gravityport/src/use-pinterest-connection.ts", import.meta.url), "utf8");
  assert.match(text, /if \(typeof __GRAVITYPORT_LOCAL_AI_BUILD__ === "boolean" && __GRAVITYPORT_LOCAL_AI_BUILD__\) return true;/);
  const publish = await readFile(new URL("../scripts/dev-channel/publish.mjs", import.meta.url), "utf8");
  assert.match(publish, /const PINTEREST_CONNECT_SWITCH_KEY = "gravityport\.dev\.pinterest-connect";/);
  assert.match(publish, /packagedAsar\.includes\(PINTEREST_CONNECT_SWITCH_KEY\)\) die\(/);
  assert.match(text, /localStorage\.getItem\("gravityport\.dev\.pinterest-connect"\)/);
});
