export function groupExportFilename(name: string): string {
  const stem = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "")
  const prefix = "gravityport-group-"
  const suffix = ".json"
  const encoder = new TextEncoder()
  let remaining = 255 - encoder.encode(prefix + suffix).length
  let safe = ""
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(stem)) {
    remaining -= encoder.encode(segment).length
    if (remaining < 0) break
    safe += segment
  }
  return `${prefix}${safe || "group"}${suffix}`
}

/** Group manifests may leave the local machine. Recursively remove runtime
 * URLs and filesystem locations while preserving user-authored text. */
const privateKey = /(_path|_url|_dir)$/
export function sanitizeAssetForExport(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeAssetForExport)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(value).filter(([key]) =>
    !privateKey.test(key) && key !== "path" && key !== "prompt_file",
  ).map(([key, item]) => [key, sanitizeAssetForExport(item)]))
}

export const relationTypes = ["edited_from", "variant_of", "derived_from", "based_on"] as const

// 任务 359（MAIN-27m~p）：关系类型的界面叫法（中文作 i18n 键），代码值不变。
export const RELATION_LABELS: Record<(typeof relationTypes)[number], string> = {
  edited_from: "改自",
  variant_of: "变体",
  derived_from: "衍生自",
  based_on: "基于",
}
