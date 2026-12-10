import { homedir, tmpdir } from "node:os";
import * as nodePath from "node:path";

const SOURCE_ENV_KEYS = Object.freeze({
  codexImagesDir: "CODEX_GENERATED_IMAGES_DIR",
  codexSessionsDir: "CODEX_SESSIONS_DIR",
  codexThreadHistoryDir: "CODEX_THREAD_HISTORY_DIR",
  grokSessionsDir: "GROK_SESSIONS_DIR",
  jimengDesktopDir: "MOSA_JIMENG_DESKTOP_DIR",
  cowartCanvasDir: "COWART_MOSA_CANVAS_DIR",
  cowartRegistryPath: "MOSA_COWART_REGISTRY_PATH",
} as const);

export interface SourceLocationOverrides {
  codexImagesDir?: string;
  codexSessionsDir?: string;
  codexThreadHistoryDir?: string;
  grokSessionsDir?: string;
  jimengDesktopDir?: string;
  cowartCanvasDir?: string;
  cowartRegistryPath?: string;
}

export interface SourceLocationEnvironment {
  CODEX_HOME?: string;
  CODEX_GENERATED_IMAGES_DIR?: string;
  CODEX_SESSIONS_DIR?: string;
  CODEX_THREAD_HISTORY_DIR?: string;
  GROK_SESSIONS_DIR?: string;
  MOSA_JIMENG_DESKTOP_DIR?: string;
  COWART_MOSA_CANVAS_DIR?: string;
  MOSA_COWART_REGISTRY_PATH?: string;
  [key: string]: string | undefined;
}

export interface SourceLocations {
  codexImagesDir: string;
  codexSessionsDir: string;
  codexThreadHistoryDir: string;
  grokSessionsDir: string;
  /** The Jimeng desktop app's receipt folder (`local-outputs`); never the folder its files are saved to. */
  jimengDesktopDir: string;
  cowartCanvasDir: string;
  cowartRegistryPath: string;
}

// Set by the test preload (test/clean-test-env.mjs); same marker as
// lib/test-host-source-guard.mjs.
const TEST_HOST_SOURCE_ROOTS_ENV = "TEST_GRAVITYPORT_HOST_SOURCE_ROOTS";

/**
 * The Jimeng desktop app keeps its receipts in its Electron user-data folder.
 * Only the macOS and Windows locations are documented; other platforms get the
 * conventional Electron path, which simply does not exist there.
 */
function jimengDesktopDefaultDir(home: string, env: SourceLocationEnvironment | undefined, platform: string, pathApi: typeof nodePath): string {
  if (platform === "darwin") return pathApi.join(home, "Library", "Application Support", "dreamina-desktop", "local-outputs");
  if (platform === "win32") return pathApi.join(env?.APPDATA || pathApi.join(home, "AppData", "Roaming"), "dreamina-desktop", "local-outputs");
  return pathApi.join(env?.XDG_CONFIG_HOME || pathApi.join(home, ".config"), "dreamina-desktop", "local-outputs");
}

/**
 * Hard guard: a QA or test run that did not name a Jimeng receipt folder must
 * never resolve to the real app-data folder. It gets an inert, nonexistent
 * location instead (the bridge never creates it and reports "not found").
 */
function isolatedRunWithoutJimengDir(env: SourceLocationEnvironment | undefined, isolatedRun: boolean | undefined): boolean {
  if (isolatedRun) return true;
  const qa = String(env?.MOSA_QA_RUN ?? "").trim();
  if (qa && qa !== "0") return true;
  return Boolean(env?.[TEST_HOST_SOURCE_ROOTS_ENV]);
}

export function resolveSourceLocations({
  home = homedir(),
  env,
  overrides = {},
  pathApi = nodePath,
  platform = process.platform,
  isolatedRun,
}: {
  home?: string;
  env?: SourceLocationEnvironment;
  overrides?: SourceLocationOverrides;
  pathApi?: typeof nodePath;
  platform?: string;
  /** The caller knows this is a QA/test run (the runtime's own qaRun option). */
  isolatedRun?: boolean;
} = {}): SourceLocations {
  const codexRoot = pathApi.resolve(env?.CODEX_HOME || pathApi.join(home, ".codex"));
  const envValue = (name: keyof typeof SOURCE_ENV_KEYS): string | undefined => (
    env ? env[SOURCE_ENV_KEYS[name]] : undefined
  );
  const configured = (name: keyof SourceLocationOverrides, fallback: string): string => pathApi.resolve(
    overrides[name] || envValue(name) || fallback,
  );

  return {
    codexImagesDir: configured("codexImagesDir", pathApi.join(codexRoot, "generated_images")),
    codexSessionsDir: configured("codexSessionsDir", pathApi.join(codexRoot, "sessions")),
    codexThreadHistoryDir: configured("codexThreadHistoryDir", codexRoot),
    grokSessionsDir: configured("grokSessionsDir", pathApi.join(home, ".grok", "sessions")),
    jimengDesktopDir: configured("jimengDesktopDir", isolatedRunWithoutJimengDir(env, isolatedRun)
      ? pathApi.join(tmpdir(), "gravityport-isolated-run-no-jimeng-desktop")
      : jimengDesktopDefaultDir(home, env, platform, pathApi)),
    cowartCanvasDir: configured("cowartCanvasDir", pathApi.join(codexRoot, "cowart-data", "mosa")),
    cowartRegistryPath: configured("cowartRegistryPath", pathApi.join(codexRoot, "mosa", "cowart-projects.json")),
  };
}
