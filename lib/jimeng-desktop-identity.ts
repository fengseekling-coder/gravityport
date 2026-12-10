import { createHash } from "node:crypto";

/**
 * Identity mapping for the Jimeng desktop auto-save receipts.
 *
 * A receipt `files` key is `JSON.stringify([provider, resourceKey, renditionKey])`
 * and `resourceKey` is itself a JSON string (see ARCHITECTURE.md, Jimeng
 * desktop channel). The key format is an internal convention of the desktop
 * app without a version marker, so every shape that does not match exactly is
 * treated as unknown: the file is still archived by its content, it just
 * carries no identity.
 */

export type JimengIdentityKind = "creation" | "canvas" | "generic" | "unrecognized";

export interface JimengIdentity {
  kind: JimengIdentityKind;
  /** The desktop app's provider name (creation, canvas, novel, ...), "" when the key is malformed. */
  provider: string;
  /** Matches the extension's `provider_asset_id` for creation-type items; null when no identity is derivable. */
  providerAssetId: string | null;
  conversationId: string | null;
  generationContextId: string | null;
  /** Source of the stack key `web-jimeng:<id>`; null when none is derivable. */
  generationSessionId: string | null;
  /** The canvas project id (canvas) or the session/workspace id (creation types), used to look up a stack title. */
  groupKey: string | null;
  /** True for providers whose files sit flat in the scene folder (no per-session folder, hence no folder title). */
  sharedSceneDirectory: boolean;
}

const CREATION_PROVIDERS = new Set(["creation", "motion", "marketing"]);
const FLAT_SCENE_PROVIDERS = new Set(["motion", "marketing", "novel"]);
const MAIN_RENDITION = "main";

function unrecognized(): JimengIdentity {
  return {
    kind: "unrecognized",
    provider: "",
    providerAssetId: null,
    conversationId: null,
    generationContextId: null,
    generationSessionId: null,
    groupKey: null,
    sharedSceneDirectory: false,
  };
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** Receipt key parts: three non-empty strings, provider lowercase letters only. */
export function parseJimengReceiptKey(key: string): [string, string, string] | null {
  if (typeof key !== "string") return null;
  const parsed = parseJson(key);
  if (!Array.isArray(parsed) || parsed.length !== 3) return null;
  if (!parsed.every((part) => typeof part === "string" && part.length > 0)) return null;
  if (!/^[a-z]+$/u.test(parsed[0])) return null;
  return parsed as [string, string, string];
}

// A session or workspace id is a string or a non-negative integer in the
// app's own key; ids and record ids are normalized to non-empty strings.
function idPart(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return "";
}

function genericIdentity(provider: string, receiptKey: string, directoryPath: string): JimengIdentity {
  return {
    kind: "generic",
    provider,
    providerAssetId: `${provider}:${sha256Hex(receiptKey).slice(0, 32)}`,
    conversationId: null,
    generationContextId: null,
    generationSessionId: directoryPath ? `${provider}:${sha256Hex(directoryPath).slice(0, 32)}` : null,
    groupKey: null,
    sharedSceneDirectory: FLAT_SCENE_PROVIDERS.has(provider),
  };
}

/**
 * Map one receipt key to the ids GravityPort stores. `directoryPath` is the
 * folder that holds the file; it only feeds the stack key of providers whose
 * resource key carries no group id.
 */
export function mapJimengReceiptKey(key: string, { directoryPath = "" }: { directoryPath?: string } = {}): JimengIdentity {
  const parts = parseJimengReceiptKey(key);
  if (!parts) return unrecognized();
  const [provider, resourceKeyText, renditionKey] = parts;
  const resourceKey = parseJson(resourceKeyText);

  if (CREATION_PROVIDERS.has(provider)) {
    if (!Array.isArray(resourceKey) || resourceKey.length !== 3) return unrecognized();
    const sessionOrWorkspace = idPart(resourceKey[0]);
    const recordId = idPart(resourceKey[1]);
    const itemId = idPart(resourceKey[2]);
    if (!recordId || !itemId) return unrecognized();
    // The extension stacks by the workspace window (`web-jimeng:<workspace>`),
    // with "0" meaning "no window yet"; fall back to the generation record.
    const sessionId = sessionOrWorkspace && sessionOrWorkspace !== "0" ? sessionOrWorkspace : recordId;
    return {
      kind: "creation",
      provider,
      // A non-main rendition would collapse onto the main file's id; keep it
      // distinct so no file is silently treated as a duplicate.
      providerAssetId: renditionKey === MAIN_RENDITION ? itemId : `${itemId}:${renditionKey}`,
      conversationId: recordId,
      generationContextId: recordId,
      generationSessionId: sessionId,
      groupKey: sessionOrWorkspace || null,
      sharedSceneDirectory: FLAT_SCENE_PROVIDERS.has(provider),
    };
  }

  if (provider === "canvas") {
    if (!Array.isArray(resourceKey) || resourceKey.length !== 3) return unrecognized();
    if (resourceKey[0] === "resource") {
      const projectId = idPart(resourceKey[1]);
      const resourceId = idPart(resourceKey[2]);
      if (!projectId || !resourceId) return unrecognized();
      return {
        kind: "canvas",
        provider,
        providerAssetId: renditionKey === MAIN_RENDITION ? `canvas:${resourceId}` : `canvas:${resourceId}:${renditionKey}`,
        conversationId: null,
        generationContextId: null,
        generationSessionId: `canvas:${projectId}`,
        groupKey: projectId,
        sharedSceneDirectory: false,
      };
    }
    // Node previews and any other canvas shape are not auto-save outputs the
    // desktop app documents; they take the generic rule.
    return genericIdentity(provider, key, directoryPath);
  }

  return genericIdentity(provider, key, directoryPath);
}
