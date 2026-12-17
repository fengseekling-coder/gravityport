import { MakerZIP } from "@electron-forge/maker-zip";
import { AutoUnpackNativesPlugin } from "@electron-forge/plugin-auto-unpack-natives";
import { FusesPlugin } from "@electron-forge/plugin-fuses";
import { FuseV1Options, FuseVersion } from "@electron/fuses";
import { readFileSync } from "node:fs";
import { access, copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { desktopDistributionFromEnvironment, devChannelBuildFromEnvironment, requiresMacDeveloperIdSigning, requiresPlatformSigning } from "../lib/release-distribution.mjs";
import { resolveReleaseProduct } from "../scripts/release-product.mjs";
import { desktopLicensesOutputDir, writeDesktopLicenses } from "../scripts/third-party-licenses.mjs";
import { windowsSignOptionsFromEnvironment } from "../scripts/windows-signing.mjs";
import { WEB_CAPTURE_RUNTIME_FILES } from "../scripts/web-capture-runtime-files.mjs";
import {
  desktopIconBasePath,
  desktopIconOutputDir,
  generateDesktopIcons,
} from "./icon-assets.mjs";

const PACKAGED_MANIFEST_KEYS = [
  "name",
  "version",
  "private",
  "license",
  "type",
  "main",
  "engines",
  "dependencies",
];

const DESKTOP_PROJECT_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BROWSER_EXTENSION_SOURCE = join(DESKTOP_PROJECT_ROOT, "extensions", "chatgpt-web-capture");

export function desktopBrowserExtensionOutputDir({ outDir = "out", projectRoot = DESKTOP_PROJECT_ROOT } = {}) {
  return resolve(projectRoot, outDir, ".desktop-browser-extension", "browser-extension");
}

// Unlike the Store ZIP, this local copy keeps the pinned extension ID.
export async function prepareBundledBrowserExtension({
  sourceDir = BROWSER_EXTENSION_SOURCE,
  outputDir = desktopBrowserExtensionOutputDir(),
} = {}) {
  const manifest = JSON.parse(await readFile(join(sourceDir, "manifest.json"), "utf8"));
  if (typeof manifest.key !== "string" || !manifest.key.trim()) {
    throw new Error("Desktop browser extension manifest must retain its pinned key");
  }
  const icons = (value) => typeof value === "string"
    ? [value]
    : value && typeof value === "object" ? Object.values(value) : [];
  const files = new Set([
    "manifest.json",
    ...WEB_CAPTURE_RUNTIME_FILES,
    manifest.background?.service_worker,
    manifest.options_page,
    manifest.options_ui?.page,
    manifest.action?.default_popup,
    manifest.side_panel?.default_path,
    ...icons(manifest.icons),
    ...icons(manifest.action?.default_icon),
    ...(manifest.content_scripts || []).flatMap((entry) => [...(entry.js || []), ...(entry.css || [])]),
  ].filter(Boolean));
  for (const file of files) {
    if (typeof file !== "string" || isAbsolute(file) || file.split(/[\\/]/).some((part) => !part || part === "." || part === "..")) {
      throw new Error(`Unsafe desktop browser extension path: ${file}`);
    }
    await access(join(sourceDir, file)).catch(() => {
      throw new Error(`Desktop browser extension is missing manifest/runtime file: ${file}`);
    });
  }
  // Only generated build output is replaced. The user's fixed folder is never deleted.
  await rm(outputDir, { recursive: true, force: true });
  const chromeDir = join(outputDir, "chrome");
  await mkdir(chromeDir, { recursive: true });
  for (const file of files) {
    await mkdir(dirname(join(chromeDir, file)), { recursive: true });
    await copyFile(join(sourceDir, file), join(chromeDir, file));
  }
  const copied = JSON.parse(await readFile(join(chromeDir, "manifest.json"), "utf8"));
  if (copied.key !== manifest.key) throw new Error("Desktop browser extension manifest key changed");
  return { chromeDir, files: [...files].sort() };
}

const COMMON_BUILD_ONLY_RUNTIME_PATHS = [
  "node_modules/better-sqlite3/binding.gyp",
  "node_modules/better-sqlite3/build",
  "node_modules/better-sqlite3/deps",
  "node_modules/better-sqlite3/src",
  "node_modules/better-sqlite3/README.md",
  "node_modules/node-addon-api",
  "node_modules/sharp/install",
  "node_modules/sharp/src",
  "node_modules/sharp/lib",
  "node_modules/sharp/dist/index.d.cts",
  "node_modules/sharp/dist/index.d.mts",
  "node_modules/sharp/README.md",
  "node_modules/@img/colour/index.d.ts",
  "node_modules/@img/colour/README.md",
  "node_modules/detect-libc/index.d.ts",
  "node_modules/detect-libc/README.md",
  "node_modules/semver/bin",
  "node_modules/semver/range.bnf",
  "node_modules/semver/README.md",
];

const DESKTOP_PACKAGING_TARGETS = Object.freeze({
  "darwin-arm64": Object.freeze({
    id: "darwin-arm64",
    platform: "darwin",
    arch: "arm64",
    sqlitePrebuild: "darwin-arm64.node",
    sharpPackages: Object.freeze(["sharp-darwin-arm64", "sharp-libvips-darwin-arm64"]),
    // The @img package whose README/versions.json describe the shipped libvips build.
    libvipsPackage: "sharp-libvips-darwin-arm64",
    asarUnpackDir: "node_modules/@img/sharp-libvips-darwin-arm64",
  }),
  // The Intel (x64) macOS package. `npm ci` on an Apple-silicon Mac does not
  // install these optional Sharp packages; scripts/provision-darwin-x64-natives.mjs
  // fetches them from the registry (integrity-checked against the lockfile)
  // before a darwin-x64 package step runs.
  "darwin-x64": Object.freeze({
    id: "darwin-x64",
    platform: "darwin",
    arch: "x64",
    sqlitePrebuild: "darwin-x64.node",
    sharpPackages: Object.freeze(["sharp-darwin-x64", "sharp-libvips-darwin-x64"]),
    libvipsPackage: "sharp-libvips-darwin-x64",
    asarUnpackDir: "node_modules/@img/sharp-libvips-darwin-x64",
  }),
  "win32-x64": Object.freeze({
    id: "win32-x64",
    platform: "win32",
    arch: "x64",
    sqlitePrebuild: "win32-x64.node",
    sharpPackages: Object.freeze(["sharp-win32-x64"]),
    libvipsPackage: "sharp-win32-x64",
    asarUnpackDir: "node_modules/@img/sharp-win32-x64",
  }),
});

function cliOption(argv, name) {
  const exact = `--${name}`;
  const prefix = `${exact}=`;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === exact) return argv[index + 1] || "";
    if (value.startsWith(prefix)) return value.slice(prefix.length);
  }
  return "";
}

export function resolveDesktopPackagingTarget({
  platform,
  arch,
  env = process.env,
  argv = process.argv,
} = {}) {
  const requestedPlatform = String(platform || env.MOSA_DESKTOP_PLATFORM || cliOption(argv, "platform") || "darwin").trim();
  const defaultArch = requestedPlatform === "win32" ? "x64" : "arm64";
  const requestedArch = String(arch || env.MOSA_DESKTOP_ARCH || cliOption(argv, "arch") || defaultArch).trim();
  const target = DESKTOP_PACKAGING_TARGETS[`${requestedPlatform}-${requestedArch}`];
  if (!target) {
    throw new Error(`Unsupported MOSA desktop packaging target: ${requestedPlatform}-${requestedArch}. Supported targets: darwin-arm64, darwin-x64, win32-x64.`);
  }
  return target;
}

// 审查 3-6 甲（任务 318）：Electron 关闭保险丝。键是 @electron/fuses 的
// FuseV1Options 编号，值 true=启用、false=禁用；没列出的保险丝写 INHERIT，
// 保持 Electron 出厂默认（启动页 startup.html 走 file://，不许动）。
// - RunAsNode 必须保持启用：设置里复制出的 MCP 配置靠
//   ELECTRON_RUN_AS_NODE=1 用本程序的可执行文件跑打包版 mcp/server.mjs。
// - NodeOptions / NodeCliInspect 关掉：别的本机程序不能再借 NODE_OPTIONS 或
//   --inspect 以 GravityPort 的身份执行代码、继承它的文件夹授权。
//   开发版依赖目录里的 Electron 可执行文件不改，e2e 的 --inspect 不受影响；
//   只有打包版连不上 inspector（见 scripts/qa-gallery-resize.mjs 文件头）。
// - EmbeddedAsarIntegrityValidation + OnlyLoadAppFromAsar：改 app.asar 不再
//   被当作应用代码加载（@electron/packager 默认把 asar 摘要写进签名信息）。
// scripts/verify-packaged-runtime.mjs 会在打包后逐项核对实际值。
export const DESKTOP_FUSES = Object.freeze({
  [FuseV1Options.RunAsNode]: true,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
});

function desktopFusesPluginConfig() {
  return {
    version: FuseVersion.V1,
    // darwin arm64 上翻保险丝会使 ad-hoc 签名失效；翻完后重新 ad-hoc 签名
    // （发布构建随后由 forge 用正式证书重签）。非 .app 路径（Windows）上
    // @electron/fuses 自己跳过这一步。
    resetAdHocDarwinSignature: true,
    ...DESKTOP_FUSES,
  };
}

const AD_HOC_SIGN_CONFIG = {
  identity: "-",
  identityValidation: false,
  preAutoEntitlements: false,
  // Electron's nested binaries arrive hardened under an upstream identity.
  // A local ad-hoc package must clear that flag on every signed component.
  optionsForFile: () => ({
    hardenedRuntime: false,
    additionalArguments: ["--options=0"],
  }),
  strictVerify: true,
  continueOnError: false,
};

export function macReleasePackagingConfig(env = process.env) {
  const distribution = desktopDistributionFromEnvironment(env);
  if (!requiresMacDeveloperIdSigning(distribution, { devChannel: devChannelBuildFromEnvironment(env) })) {
    return { osxSign: AD_HOC_SIGN_CONFIG };
  }

  const identity = String(env.MOSA_MACOS_SIGN_IDENTITY || "").trim();
  const keychain = String(env.MOSA_MACOS_SIGN_KEYCHAIN || "").trim();
  const teamId = String(env.APPLE_TEAM_ID || "").trim();
  const notaryProfile = String(env.MOSA_NOTARY_KEYCHAIN_PROFILE || "").trim();
  const missing = [
    ["MOSA_MACOS_SIGN_IDENTITY", identity],
    ["MOSA_MACOS_SIGN_KEYCHAIN", keychain],
    ["APPLE_TEAM_ID", teamId],
    ["MOSA_NOTARY_KEYCHAIN_PROFILE", notaryProfile],
  ].filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) {
    throw new Error(`MOSA release build requires: ${missing.join(", ")}`);
  }

  const entitlements = fileURLToPath(new URL("entitlements.mac.plist", import.meta.url));
  return {
    osxSign: {
      identity,
      keychain,
      identityValidation: true,
      preAutoEntitlements: false,
      optionsForFile: () => ({
        entitlements,
        hardenedRuntime: true,
      }),
      strictVerify: true,
      continueOnError: false,
    },
    osxNotarize: {
      keychainProfile: notaryProfile,
    },
  };
}

export function windowsReleasePackagingConfig(env = process.env) {
  // The installer build signs its own executables with the same options.
  const windowsSign = windowsSignOptionsFromEnvironment(env);
  return windowsSign ? { windowsSign } : {};
}

function buildOnlyRuntimePaths(target) {
  return [
    ...COMMON_BUILD_ONLY_RUNTIME_PATHS,
    ...target.sharpPackages.map((name) => `node_modules/@img/${name}/README.md`),
  ];
}

export async function preparePackagedRuntime(buildPath, target = resolveDesktopPackagingTarget()) {
  await Promise.all(
    buildOnlyRuntimePaths(target).map((path) =>
      rm(join(buildPath, path), { recursive: true, force: true }),
    ),
  );

  const prebuildDir = join(buildPath, "node_modules", "better-sqlite3", "prebuilds");
  const prebuilds = await readdir(prebuildDir).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  await Promise.all(
    prebuilds
      .filter((name) => name !== target.sqlitePrebuild)
      .map((name) => rm(join(prebuildDir, name), { force: true })),
  );

  await access(join(prebuildDir, target.sqlitePrebuild)).catch(() => {
    throw new Error(`Missing better-sqlite3 runtime for ${target.id}: ${target.sqlitePrebuild}`);
  });
  for (const packageName of target.sharpPackages) {
    await access(join(buildPath, "node_modules", "@img", packageName)).catch(() => {
      const canonicalHost = target.platform === "win32" ? "Windows/CI" : "macOS/CI";
      throw new Error(
        `Missing Sharp runtime for ${target.id}: @img/${packageName}. `
        + `Build ${target.id} on ${canonicalHost}; cross-packaging requires the target OS optional Sharp package to be provisioned explicitly.`,
      );
    });
  }

  const manifestPath = join(buildPath, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const runtimeManifest = Object.fromEntries(
    PACKAGED_MANIFEST_KEYS.filter((key) => manifest[key] !== undefined).map((key) => [key, manifest[key]]),
  );
  await writeFile(manifestPath, `${JSON.stringify(runtimeManifest, null, 2)}\n`);
}

/**
 * Every package the shipped code can load: the production dependency closure
 * of package.json "dependencies", read from the installed tree (a nested copy
 * under a package's own node_modules ships with that package). The app.asar
 * allowlist and the packaged-runtime verifier both derive from it, so a new
 * runtime dependency cannot be left out silently. 463 added the Claude SDK
 * while the old hand-kept list stayed at better-sqlite3 + sharp; the packaged
 * smoke still passed because out/ sits inside the repository and Node's module
 * lookup climbed into the repository's node_modules — an installed app would
 * have failed to start. The closure is generated, never hand-listed; to prove a
 * packaged build really loads, run it from a copy outside the repository, where
 * no outer node_modules can fill in a missing package.
 */
export function runtimeDependencyClosure({ projectRoot = DESKTOP_PROJECT_ROOT } = {}) {
  const readManifest = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const topLevel = new Set();
  const seenDirs = new Set();
  const pending = Object.keys(readManifest(projectRoot).dependencies || {})
    .map((name) => ({ name, fromDir: projectRoot }));
  while (pending.length) {
    const { name, fromDir } = pending.pop();
    const nestedDir = join(fromDir, "node_modules", ...name.split("/"));
    const hoistedDir = join(projectRoot, "node_modules", ...name.split("/"));
    let dir = hoistedDir;
    if (fromDir !== projectRoot) {
      try {
        readManifest(nestedDir);
        dir = nestedDir;
      } catch { /* hoisted */ }
    }
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    let manifest;
    try {
      manifest = readManifest(dir);
    } catch (error) {
      throw new Error(`Runtime dependency ${name} is not installed under node_modules; run npm ci before packaging.`, { cause: error });
    }
    if (dir === hoistedDir) topLevel.add(name);
    for (const dependency of Object.keys(manifest.dependencies || {})) pending.push({ name: dependency, fromDir: dir });
  }
  return [...topLevel].sort();
}

/** Runtime packages that must be present in app.asar (build-only ones are removed after pruning). */
export function shippedRuntimePackages({ projectRoot = DESKTOP_PROJECT_ROOT } = {}) {
  const removed = new Set(COMMON_BUILD_ONLY_RUNTIME_PATHS);
  return runtimeDependencyClosure({ projectRoot }).filter((name) => !removed.has(`node_modules/${name}`));
}

function nodeModulesAllowPattern(packageNames) {
  const unscoped = [];
  const scoped = new Map();
  for (const name of [...new Set(packageNames)].sort()) {
    if (name.startsWith("@")) {
      const [scope, packageName] = name.split("/");
      if (!scoped.has(scope)) scoped.set(scope, []);
      scoped.get(scope).push(packageName);
    } else {
      unscoped.push(name);
    }
  }
  const allowed = [];
  if (unscoped.length) allowed.push(`(?:${unscoped.map(escapeRegex).join("|")})(?:/|$)`);
  // The packager matches directory entries too, so the bare scope folder stays allowed.
  for (const [scope, packageNames] of scoped) {
    allowed.push(`${escapeRegex(scope)}(?:/(?:${packageNames.map(escapeRegex).join("|")})(?:/|$)|$)`);
  }
  return new RegExp(`^/node_modules/(?!${allowed.join("|")}).+`);
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function packageIgnorePatternsForTarget(
  target = resolveDesktopPackagingTarget(),
  { runtimePackages = runtimeDependencyClosure() } = {},
) {
  return [
  // The desktop bundle has one runtime surface plus the MCP server. Everything else at the
  // repository root is development, documentation, or another distribution.
  // The shared UI ships from the built web/gravityport/dist/; /web itself must
  // stay allowed (the packager matches directory entries too) while everything
  // under /web outside that build output is ignored.
  /^\/(?!web(?:\/|$)|desktop(?:\/|$)|lib(?:\/|$)|mcp(?:\/|$)|node_modules(?:\/|$)|LICENSE$|NOTICE$|package\.json$).+/,
  // The bundled MCP server: Settings → Connections hands AI clients a config
  // that runs it with the app's own executable in Node mode.
  /^\/mcp\/(?!server\.mjs$).+/,
  /^\/web\/(?!gravityport(?:\/|$)).+/,
  /^\/web\/gravityport\/(?!dist(?:\/|$)).+/,
  /^\/desktop\/assets(?:\/|$)/,
  // License texts ship once, in Resources/licenses/ (see scripts/third-party-licenses.mjs).
  /^\/desktop\/licenses(?:\/|$)/,
  /^\/desktop\/(?:forge\.config\.mjs|icon-assets\.mjs|entitlements\.mac\.plist)$/,
  /^\/lib\/.*(?:\.ts|\.js\.map)$/,
  /^\/node_modules\/\.package-lock\.json$/,
  // Runtime packages only: the dependency closure plus this target's Sharp
  // natives (optional dependencies, so not in the closure).
  nodeModulesAllowPattern([...runtimePackages, ...target.sharpPackages.map((name) => `@img/${name}`)]),
  // Type declarations, source maps and the SDK's TypeScript sources and CLI never load at runtime.
  /^\/node_modules\/.+\.(?:map|d\.[cm]?ts)$/,
  /^\/node_modules\/@anthropic-ai\/sdk\/(?:src|bin)(?:\/|$)/,
  ];
}

// Runs on the pruned app tree. The license folder is generated from what is
// left after pruning, so it lists exactly the runtime packages that ship.
export async function finalizePrunedApp(buildPath, target, { licensesDir, projectRoot } = {}) {
  await preparePackagedRuntime(buildPath, target);
  await writeDesktopLicenses({
    projectRoot,
    buildPath,
    platform: target.platform,
    libvipsPackage: target.libvipsPackage,
    outputDir: licensesDir,
  });
}

const activeTarget = resolveDesktopPackagingTarget();
export const packageIgnorePatterns = packageIgnorePatternsForTarget(activeTarget);

export function createForgeConfig({ target = activeTarget, env = process.env } = {}) {
  const macPackaging = target.platform === "darwin" ? macReleasePackagingConfig(env) : {};
  const windowsPackaging = target.platform === "win32" ? windowsReleasePackagingConfig(env) : {};
  const ignore = packageIgnorePatternsForTarget(target);
  const outDir = env.MOSA_FORGE_OUT_DIR || "out";
  const iconOutputDir = desktopIconOutputDir({ outDir });
  const icon = desktopIconBasePath({ outDir });
  const licensesDir = desktopLicensesOutputDir({ outDir });
  const browserExtensionDir = desktopBrowserExtensionOutputDir({ outDir });
  return {
  // Forge normally writes to repository-local out/. QA environments may route
  // generated packages elsewhere without changing the release layout.
  outDir,
  packagerConfig: {
    name: resolveReleaseProduct(env),
    icon,
    ...(target.platform === "darwin" ? { appBundleId: "com.azhuilab.mosa" } : {}),
    ...macPackaging,
    ...windowsPackaging,
    ignore,
    // Copied into Resources/ after packageAfterPrune writes it and before signing.
    extraResource: [licensesDir, browserExtensionDir],
    asar: {
      // Sharp's target package contains native siblings that must stay outside
      // app.asar. The exact package differs between macOS and Windows.
      unpackDir: target.asarUnpackDir,
    },
  },
  rebuildConfig: {},
  hooks: {
    // Keep one SVG source of truth in the repository and create native icon
    // containers immediately before Forge packages a desktop target.
    generateAssets: async () => {
      await generateDesktopIcons({ outputDir: iconOutputDir });
    },
    // Electron Forge passes the actual target into this hook. Prune only to
    // that native runtime and fail closed if the target dependency is absent.
    packageAfterPrune: async (_config, buildPath, _electronVersion, platform, arch) => {
      const hookTarget = resolveDesktopPackagingTarget({ platform, arch, env: {}, argv: [] });
      await finalizePrunedApp(buildPath, hookTarget, { licensesDir });
      await prepareBundledBrowserExtension({ outputDir: browserExtensionDir });
    },
  },
  plugins: [
    new AutoUnpackNativesPlugin(),
    // Flips DESKTOP_FUSES on the packaged Electron binary during
    // packageAfterCopy, before forge signs the bundle. The dev dependency
    // install is never touched: the hook only sees the packaged output tree.
    new FusesPlugin(desktopFusesPluginConfig()),
  ],
  makers: [
    // The Windows ZIP is the in-app update package; first installs download
    // the one-file installer from scripts/make-windows-installer.mjs. macOS
    // distribution is built as a DMG by scripts/make-macos-dmg.mjs so users
    // get the standard drag-to-Applications replacement flow instead of
    // accumulating extracted apps.
    new MakerZIP({}, ["win32"]),
  ],
  };
}

export default createForgeConfig();
