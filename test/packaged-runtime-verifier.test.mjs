import assert from "node:assert/strict";
import { createPackage, createPackageWithOptions } from "@electron/asar";
import { FuseState, FuseV1Options } from "@electron/fuses";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { DESKTOP_FUSES } from "../desktop/forge.config.mjs";
import {
  fuseMismatches,
  missingMcpServerModules,
  packagedAsarPath,
  packagedExecutablePath,
  packagedLipoArch,
  PACKAGED_READ_WORKER_ENTRY,
  verifyPackagedRuntime,
} from "../scripts/verify-packaged-runtime.mjs";
import { READ_WORKER_ENTRY } from "../lib/sqlite-read-worker.mjs";
import { LICENSE_FILES } from "../scripts/third-party-licenses.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

// A fuse wire that matches DESKTOP_FUSES exactly, in the shape
// @electron/fuses getCurrentFuseWire returns (FuseV1Options index → FuseState).
function matchingFuseWire() {
  return Object.fromEntries(
    Object.entries(DESKTOP_FUSES).map(([fuseOption, enabled]) => [
      fuseOption,
      enabled ? FuseState.ENABLE : FuseState.DISABLE,
    ]),
  );
}

const IDENTITY = Object.freeze({
  productVersion: "0.2.1-test",
  gitSha: "0123456789abcdef0123456789abcdef01234567",
  uiFingerprint: "a".repeat(64),
  runtimeFingerprint: "b".repeat(64),
});

async function writeFixtureFile(root, relativePath, contents) {
  const path = join(root, ...relativePath.split("/"));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
}

async function writePackagedLicenses(asarPath) {
  const licensesDir = join(dirname(asarPath), "licenses");
  await mkdir(licensesDir, { recursive: true });
  for (const name of Object.values(LICENSE_FILES)) {
    await writeFile(join(licensesDir, name), name === LICENSE_FILES.notices ? "react\nbetter-sqlite3\nlibvips\n" : `${name}\n`);
  }
  return licensesDir;
}

async function createFixture(t, { platform, arch, packedNatives = false, omitMcpModule = "", runtimeDependencies = {} }) {
  const projectRoot = await mkdtemp(join(tmpdir(), "mosa-package-verifier-"));
  deferTestPathRemoval(projectRoot, { recursive: true, force: true });
  const runtimeRoot = join(projectRoot, "runtime");
  const manifest = { name: "mosa", version: IDENTITY.productVersion };
  // runtimeDependencies: { name: shipped } — every one is installed in the
  // project; only the shipped ones are packed into app.asar.
  if (Object.keys(runtimeDependencies).length) {
    manifest.dependencies = Object.fromEntries(Object.keys(runtimeDependencies).map((name) => [name, "1.0.0"]));
    for (const [name, shipped] of Object.entries(runtimeDependencies)) {
      const packageJson = `${JSON.stringify({ name, version: "1.0.0" })}\n`;
      await writeFixtureFile(projectRoot, `node_modules/${name}/package.json`, packageJson);
      if (shipped) await writeFixtureFile(runtimeRoot, `node_modules/${name}/package.json`, packageJson);
    }
  }
  await writeFixtureFile(projectRoot, "web/gravityport/dist/build-identity.json", `${JSON.stringify(IDENTITY, null, 2)}\n`);
  await writeFixtureFile(projectRoot, "package.json", `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFixtureFile(runtimeRoot, "web/gravityport/dist/build-identity.json", `${JSON.stringify(IDENTITY, null, 2)}\n`);
  await writeFixtureFile(runtimeRoot, "package.json", `${JSON.stringify(manifest, null, 2)}\n`);
  const mcpModules = {
    "mcp/server.mjs": 'import { search } from "../lib/search.mjs";\nimport "../lib/lock.js";\n',
    "lib/search.mjs": 'export { range } from "./time-range.mjs";\nexport const search = () => import("./lazy.mjs");\n',
    "lib/time-range.mjs": "export const range = 1;\n",
    "lib/lazy.mjs": "export default 1;\n",
    "lib/lock.js": "export {};\n",
    "lib/sqlite-read-worker-entry.mjs": 'import { search } from "./search.mjs";\nimport "./read-worker-methods.mjs";\n',
    "lib/read-worker-methods.mjs": "export {};\n",
  };
  for (const [path, contents] of Object.entries(mcpModules)) {
    if (path !== omitMcpModule) await writeFixtureFile(runtimeRoot, path, contents);
  }

  if (platform === "darwin") {
    await writeFixtureFile(runtimeRoot, `node_modules/better-sqlite3/prebuilds/darwin-${arch}.node`, "sqlite-native");
    await writeFixtureFile(runtimeRoot, `node_modules/@img/sharp-darwin-${arch}/lib/sharp-darwin-${arch}.node`, "sharp-native");
    await writeFixtureFile(runtimeRoot, `node_modules/@img/sharp-libvips-darwin-${arch}/lib/libvips.8.dylib`, "libvips-native");
  } else {
    await writeFixtureFile(runtimeRoot, "node_modules/better-sqlite3/prebuilds/win32-x64.node", "sqlite-native");
    await writeFixtureFile(runtimeRoot, "node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64.node", "sharp-native");
    await writeFixtureFile(runtimeRoot, "node_modules/@img/sharp-win32-x64/lib/libvips.dll", "libvips-native");
  }

  const asarPath = packagedAsarPath({ projectRoot, platform, arch });
  await mkdir(dirname(asarPath), { recursive: true });
  if (packedNatives) {
    await createPackage(runtimeRoot, asarPath);
  } else {
    await createPackageWithOptions(runtimeRoot, asarPath, {
      unpack: "*.node",
      unpackDir: platform === "darwin" ? `node_modules/@img/sharp-libvips-darwin-${arch}` : "node_modules/@img/sharp-win32-x64",
    });
  }
  // The fuse-wire check runs against the packaged executable; fixtures only
  // need the file to exist because the reading function is always injected.
  const executablePath = packagedExecutablePath({ outDir: join(projectRoot, "out"), target: { platform, arch } });
  await mkdir(dirname(executablePath), { recursive: true });
  await writeFile(executablePath, "fixture executable (the fuse reader is injected)");
  const licensesDir = await writePackagedLicenses(asarPath);
  return { projectRoot, asarPath, licensesDir };
}

test("packaged runtime verifier accepts a macOS package only when native binaries are unpacked", async (t) => {
  const { projectRoot, asarPath } = await createFixture(t, { platform: "darwin", arch: "arm64" });
  const result = await verifyPackagedRuntime({
    projectRoot,
    platform: "darwin",
    arch: "arm64",
    readPackagedFuses: async () => matchingFuseWire(),
    readPackagedBinaryArch: async () => "arm64\n",
  });
  assert.equal(result.asarPath, asarPath);
  assert.equal(result.target, "darwin-arm64");
  assert.equal(result.productVersion, IDENTITY.productVersion);
  assert.equal(result.nativeBinaries.length, 3);
});

test("packaged runtime verifier refuses a package that leaves a runtime dependency out of app.asar", async (t) => {
  // 463 shipped @anthropic-ai/sdk as a dependency the asar allowlist never let
  // in; the smoke passed only because Node found the repository's copy.
  const missing = await createFixture(t, {
    platform: "darwin",
    arch: "arm64",
    runtimeDependencies: { "@fake-scope/runtime-sdk": false, "fake-helper": true },
  });
  await assert.rejects(
    verifyPackagedRuntime({
      projectRoot: missing.projectRoot,
      platform: "darwin",
      arch: "arm64",
      readPackagedFuses: async () => matchingFuseWire(),
      readPackagedBinaryArch: async () => "arm64\n",
    }),
    /Runtime packages missing from app\.asar: @fake-scope\/runtime-sdk$/,
  );

  const complete = await createFixture(t, {
    platform: "darwin",
    arch: "arm64",
    runtimeDependencies: { "@fake-scope/runtime-sdk": true, "fake-helper": true },
  });
  const result = await verifyPackagedRuntime({
    projectRoot: complete.projectRoot,
    platform: "darwin",
    arch: "arm64",
    readPackagedFuses: async () => matchingFuseWire(),
    readPackagedBinaryArch: async () => "arm64\n",
  });
  assert.equal(result.target, "darwin-arm64");
});

test("packaged runtime verifier verifies the Mach-O architecture of every darwin binary", async (t) => {
  assert.equal(packagedLipoArch("arm64"), "arm64");
  assert.equal(packagedLipoArch("x64"), "x86_64");
  assert.throws(() => packagedLipoArch("ppc64"), /Unsupported packaged architecture for lipo/);

  // An Intel package whose sqlite prebuild is the arm64 binary (a mixed
  // runtime) is refused, naming the offending file.
  const mixed = await createFixture(t, { platform: "darwin", arch: "x64" });
  const seen = [];
  await assert.rejects(
    verifyPackagedRuntime({
      projectRoot: mixed.projectRoot,
      platform: "darwin",
      arch: "x64",
      readPackagedFuses: async () => matchingFuseWire(),
      readPackagedBinaryArch: async (binaryPath) => {
        seen.push(binaryPath);
        return String(binaryPath).includes("prebuilds") ? "arm64" : "x86_64";
      },
    }),
    /has architecture arm64, expected exactly x86_64 for darwin-x64/,
  );
  assert.ok(seen.some((path) => path.includes("prebuilds")), "the verifier lipo-checks the sqlite prebuild too");

  // A fat/unreadable answer is not exactly the expected architecture either.
  const fat = await createFixture(t, { platform: "darwin", arch: "arm64" });
  await assert.rejects(
    verifyPackagedRuntime({
      projectRoot: fat.projectRoot,
      platform: "darwin",
      arch: "arm64",
      readPackagedFuses: async () => matchingFuseWire(),
      readPackagedBinaryArch: async () => "arm64 x86_64",
    }),
    /has architecture arm64 x86_64, expected exactly arm64 for darwin-arm64/,
  );
});

test("packaged runtime verifier rejects the manual repack failure mode with packed .node files", async (t) => {
  const { projectRoot } = await createFixture(t, {
    platform: "darwin",
    arch: "arm64",
    packedNatives: true,
  });
  await assert.rejects(
    verifyPackagedRuntime({ projectRoot, platform: "darwin", arch: "arm64" }),
    /Native binaries must be unpacked from app\.asar:.*\.node/,
  );
});

test("packaged runtime verifier applies the same native gate to Windows packages", async (t) => {
  const { projectRoot, asarPath } = await createFixture(t, { platform: "win32", arch: "x64" });
  const result = await verifyPackagedRuntime({
    projectRoot,
    platform: "win32",
    arch: "x64",
    readPackagedFuses: async () => matchingFuseWire(),
  });
  assert.equal(result.asarPath, asarPath);
  assert.equal(result.target, "win32-x64");
  assert.equal(result.nativeBinaries.length, 3);
});

test("packaged executable paths follow the product layout on both targets", () => {
  assert.equal(
    packagedExecutablePath({ outDir: "/out", target: { platform: "darwin", arch: "arm64" }, product: "GravityPort" }),
    join("/out", "GravityPort-darwin-arm64", "GravityPort.app", "Contents", "MacOS", "GravityPort"),
  );
  assert.equal(
    packagedExecutablePath({ outDir: "/out", target: { platform: "win32", arch: "x64" }, product: "GravityPort" }),
    join("/out", "GravityPort-win32-x64", "GravityPort.exe"),
  );
});

test("packaged runtime verifier rejects a fuse wire that drifts from DESKTOP_FUSES", async (t) => {
  const mismatches = fuseMismatches({
    ...matchingFuseWire(),
    [FuseV1Options.EnableNodeCliInspectArguments]: FuseState.ENABLE,
    [FuseV1Options.RunAsNode]: FuseState.DISABLE,
  });
  assert.equal(mismatches.length, 2);
  assert.match(mismatches[0] + mismatches[1], /EnableNodeCliInspectArguments expected disabled/);
  assert.match(mismatches[0] + mismatches[1], /RunAsNode expected enabled/);

  const { projectRoot } = await createFixture(t, { platform: "darwin", arch: "arm64" });
  await assert.rejects(
    verifyPackagedRuntime({
      projectRoot,
      platform: "darwin",
      arch: "arm64",
      readPackagedFuses: async () => ({
        ...matchingFuseWire(),
        [FuseV1Options.EnableNodeCliInspectArguments]: FuseState.ENABLE,
      }),
    }),
    /Packaged fuses do not match DESKTOP_FUSES:.*EnableNodeCliInspectArguments expected disabled/,
  );
});

test("packaged runtime verifier refuses to judge fuses when the executable is missing", async (t) => {
  const { projectRoot, asarPath } = await createFixture(t, { platform: "darwin", arch: "arm64" });
  const executablePath = packagedExecutablePath({ outDir: join(projectRoot, "out"), target: { platform: "darwin", arch: "arm64" } });
  await rm(executablePath);
  await assert.rejects(
    verifyPackagedRuntime({
      projectRoot,
      platform: "darwin",
      arch: "arm64",
      readPackagedFuses: async () => matchingFuseWire(),
    }),
    new RegExp(`Packaged executable not found: ${executablePath.replace(/\./g, "\\.")}`),
  );
  assert.ok(asarPath);
});

test("packaged runtime verifier rejects the removed visual runtime bundled into the packaged app", async (t) => {
  const projectRoot = await mkdtemp(join(tmpdir(), "mosa-package-verifier-visual-bundle-"));
  deferTestPathRemoval(projectRoot, { recursive: true, force: true });
  const runtimeRoot = join(projectRoot, "runtime");
  const manifest = { name: "mosa", version: IDENTITY.productVersion };
  await writeFixtureFile(projectRoot, "web/gravityport/dist/build-identity.json", `${JSON.stringify(IDENTITY, null, 2)}\n`);
  await writeFixtureFile(projectRoot, "package.json", `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFixtureFile(runtimeRoot, "web/gravityport/dist/build-identity.json", `${JSON.stringify(IDENTITY, null, 2)}\n`);
  await writeFixtureFile(runtimeRoot, "package.json", `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFixtureFile(runtimeRoot, "node_modules/better-sqlite3/prebuilds/darwin-arm64.node", "sqlite-native");
  await writeFixtureFile(runtimeRoot, "node_modules/@img/sharp-darwin-arm64/lib/sharp-darwin-arm64.node", "sharp-native");
  await writeFixtureFile(runtimeRoot, "node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips.8.dylib", "libvips-native");
  await writeFixtureFile(runtimeRoot, "node_modules/onnxruntime-node/dist/index.js", "module.exports = {};\n");
  const asarPath = packagedAsarPath({ projectRoot, platform: "darwin", arch: "arm64" });
  await mkdir(dirname(asarPath), { recursive: true });
  await createPackageWithOptions(runtimeRoot, asarPath, {
    unpack: "*.node",
    unpackDir: "node_modules/@img/sharp-libvips-darwin-arm64",
  });
  await assert.rejects(
    verifyPackagedRuntime({ projectRoot, platform: "darwin", arch: "arm64" }),
    /Removed visual runtime must stay out of GravityPort\.app/,
  );
});

test("packaged runtime verifier requires every license file in Resources/licenses on both targets", async (t) => {
  for (const [platform, arch] of [["darwin", "arm64"], ["win32", "x64"]]) {
    for (const name of Object.values(LICENSE_FILES)) {
      const { projectRoot, licensesDir } = await createFixture(t, { platform, arch });
      await rm(join(licensesDir, name));
      await assert.rejects(
        verifyPackagedRuntime({ projectRoot, platform, arch }),
        new RegExp(`Packaged license file is missing: licenses/${name.replace(/\./g, "\\.")}`),
      );
    }
  }
});

test("packaged runtime verifier rejects empty license files and notices that miss a component", async (t) => {
  const { projectRoot, licensesDir } = await createFixture(t, { platform: "darwin", arch: "arm64" });
  await writeFile(join(licensesDir, LICENSE_FILES.gpl), "");
  await assert.rejects(
    verifyPackagedRuntime({ projectRoot, platform: "darwin", arch: "arm64" }),
    /Packaged license file is empty: licenses\/GPL-3\.0\.txt/,
  );
  await writeFile(join(licensesDir, LICENSE_FILES.gpl), "GPL\n");
  await writeFile(join(licensesDir, LICENSE_FILES.notices), "better-sqlite3\nlibvips\n");
  await assert.rejects(
    verifyPackagedRuntime({ projectRoot, platform: "darwin", arch: "arm64" }),
    /THIRD_PARTY_LICENSES\.txt does not mention react/,
  );
});

test("packaged runtime verifier rejects source/package build identity drift", async (t) => {
  const { projectRoot } = await createFixture(t, { platform: "darwin", arch: "arm64" });
  await writeFixtureFile(projectRoot, "web/gravityport/dist/build-identity.json", `${JSON.stringify({
    ...IDENTITY,
    runtimeFingerprint: "c".repeat(64),
  }, null, 2)}\n`);
  await assert.rejects(
    verifyPackagedRuntime({ projectRoot, platform: "darwin", arch: "arm64" }),
    /Packaged build identity does not match the current source build identity/,
  );
});

test("desktop packaging scripts cannot bypass structural verification and packaged smoke", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  for (const scriptName of [
    "desktop:package",
    "desktop:package:x64",
    "desktop:package:windows",
    "desktop:release:preview",
    "desktop:release:production",
    "desktop:release:preview:x64",
    "desktop:release:production:x64",
    "desktop:release:windows:preview",
    "desktop:release:windows:production",
  ]) {
    const script = String(manifest.scripts?.[scriptName] || "");
    assert.match(script, /verify:desktop:package/);
    assert.match(script, /qa:packaged:smoke/);
  }
  assert.match(String(manifest.scripts?.["desktop:release"] || ""), /desktop:release:preview/);
  assert.match(String(manifest.scripts?.["desktop:release:windows"] || ""), /desktop:release:windows:preview/);
  assert.match(String(manifest.scripts?.["desktop:make"] || ""), /npm run desktop:package/);
  // 387: the Intel release reuses the build the arm64 release just made — it
  // must never rebuild (a second build would drift the shared build identity)
  // and must start from the provenance check.
  for (const scriptName of ["desktop:release:preview:x64", "desktop:release:production:x64"]) {
    const script = String(manifest.scripts?.[scriptName] || "");
    assert.match(script, /^npm run verify:release:provenance/, `${scriptName} verifies provenance first`);
    assert.match(script, /provision:darwin-x64-natives/, `${scriptName} provisions the x64 natives`);
    assert.doesNotMatch(script, /npm run build/, `${scriptName} must not rebuild`);
    assert.match(script, /--arch x64/, `${scriptName} packages the x64 target`);
  }
  assert.match(String(manifest.scripts?.["desktop:make:windows"] || ""), /npm run desktop:package:windows/);
  assert.match(String(manifest.scripts?.["desktop:make:windows"] || ""), /desktop:update-artifact:windows/);
  assert.match(String(manifest.scripts?.["desktop:make:windows"] || ""), /desktop:installer:windows/);
  assert.doesNotMatch(String(manifest.scripts?.["desktop:make:windows"] || ""), /electron-forge make/);
  for (const scriptName of ["desktop:release:windows:preview", "desktop:release:windows:production"]) {
    assert.match(String(manifest.scripts?.[scriptName] || ""), /desktop:update-artifact:windows/);
    // The installer is built last, from the package that passed the smoke test.
    assert.match(String(manifest.scripts?.[scriptName] || ""), /qa:packaged:smoke.*desktop:installer:windows$/);
  }
});

test("packaged runtime verifier rejects a bundled MCP server with a missing module", async (t) => {
  for (const omitted of ["mcp/server.mjs", "lib/time-range.mjs", "lib/lazy.mjs", "lib/lock.js"]) {
    const { projectRoot } = await createFixture(t, { platform: "darwin", arch: "arm64", omitMcpModule: omitted });
    await assert.rejects(
      verifyPackagedRuntime({ projectRoot, platform: "darwin", arch: "arm64" }),
      new RegExp(`Bundled MCP server is incomplete; missing from app.asar: ${omitted.replace(/\./g, "\\.")}`),
    );
  }
});

test("packaged runtime verifier rejects a read worker with a missing module", async (t) => {
  for (const omitted of ["lib/sqlite-read-worker-entry.mjs", "lib/read-worker-methods.mjs"]) {
    const { projectRoot } = await createFixture(t, { platform: "darwin", arch: "arm64", omitMcpModule: omitted });
    await assert.rejects(
      verifyPackagedRuntime({ projectRoot, platform: "darwin", arch: "arm64" }),
      new RegExp(`Read worker is incomplete; missing from app.asar: ${omitted.replace(/\./g, "\\.")}`),
    );
  }
});

test("the read worker entry and its import closure exist in the source tree", async () => {
  const root = new URL("..", import.meta.url);
  const sources = new Map();
  const pending = [PACKAGED_READ_WORKER_ENTRY];
  while (pending.length) {
    const path = pending.pop();
    if (sources.has(path)) continue;
    let text;
    try { text = await readFile(new URL(path, root), "utf8"); } catch { continue; }
    sources.set(path, text);
    for (const [, specifier] of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/gu)) {
      pending.push(new URL(specifier, new URL(path, root)).pathname.slice(new URL(root).pathname.length));
    }
  }
  assert.ok(sources.has("lib/sqlite-asset-store.mjs"));
  assert.deepEqual(missingMcpServerModules([...sources.keys()], (path) => sources.get(path), PACKAGED_READ_WORKER_ENTRY), []);
  // The service side names the same file.
  assert.ok(READ_WORKER_ENTRY.pathname.endsWith(`/${PACKAGED_READ_WORKER_ENTRY}`));
});

test("bundled MCP import closure follows the real server's relative imports", async () => {
  const root = new URL("..", import.meta.url);
  const read = (path) => readFile(new URL(path, root), "utf8");
  const sources = new Map();
  const pending = ["mcp/server.mjs"];
  while (pending.length) {
    const path = pending.pop();
    if (sources.has(path)) continue;
    let text;
    try { text = await read(path); } catch { continue; }
    sources.set(path, text);
    for (const [, specifier] of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/gu)) {
      pending.push(new URL(specifier, new URL(path, root)).pathname.slice(new URL(root).pathname.length));
    }
  }
  assert.ok(sources.has("lib/asset-store.mjs"));
  assert.deepEqual(missingMcpServerModules([...sources.keys()], (path) => sources.get(path)), []);
  const withoutStore = [...sources.keys()].filter((path) => path !== "lib/asset-store.mjs");
  assert.deepEqual(missingMcpServerModules(withoutStore, (path) => sources.get(path)), ["lib/asset-store.mjs"]);
});
