import type { Language } from "./i18n.js"

// 任务 359：错误码文案改成中英双份，由 describeError(error, language) 在出口
// 一次翻好，不再靠 i18n 的整句键二次翻译。带 {占位符} 的句子在这里填好：
// HTTP_ERROR 用 error.status，IMPORT_DROP_TOO_LARGE 用 error.maxFiles（
// collect-dropped-files.ts 附上），分组类错误从服务端原文
// （"Group already exists: 名称"）里取名字。
type MessagePack = { zh: string; en: string }

const ERROR_CODE_MESSAGES: Record<string, MessagePack> = {
  ASSET_ALREADY_STACKED: {
    zh: "无法堆叠素材。素材已在其他堆叠中，列表已刷新，请重试。",
    en: "Couldn’t stack assets. An asset is already in another stack. The list was refreshed. Try again.",
  },
  STACK_NOT_FOUND: {
    zh: "无法完成操作。堆叠已不存在，列表已刷新。",
    en: "Couldn’t complete the action. The stack no longer exists. The list was refreshed.",
  },
  STACK_ASSET_ARCHIVED: {
    zh: "无法堆叠已归档的素材。",
    en: "Couldn’t stack archived assets.",
  },
  STACK_NEEDS_MULTIPLE_ASSETS: {
    zh: "无法创建堆叠。堆叠至少需要 2 个素材。",
    en: "Couldn’t create stack. A stack needs at least 2 assets.",
  },
  STACK_COVER_NOT_MEMBER: {
    zh: "无法设置封面。封面须为堆叠中的素材。",
    en: "Couldn’t set cover. The cover must be an asset in the stack.",
  },
  STACK_NAME_EMPTY: {
    zh: "无法重命名堆叠。名称不能为空。",
    en: "Couldn’t rename stack. The name can’t be empty.",
  },
  STACK_ORDER_MISMATCH: {
    zh: "无法更新堆叠。堆叠内容已变化，列表已刷新，请重试。",
    en: "Couldn’t update stack. The stack changed and the list was refreshed. Try again.",
  },
  STACK_MOVE_STALE: {
    zh: "无法调整顺序。堆叠内容已变化，请重新拖动。",
    en: "Couldn’t reorder. The stack changed. Drag again.",
  },
  STACK_MOVE_UNLOADED: {
    zh: "无法调整顺序。部分选中项尚未加载。",
    en: "Couldn’t reorder. Some selected items aren’t loaded yet.",
  },
  STACK_MOVE_TOO_LARGE: {
    zh: "无法调整顺序。单次最多移动 20000 个素材。",
    en: "Couldn’t reorder. Up to 20,000 assets can move at a time.",
  },
  STACK_MOVE_BATCH_SIZE_INVALID: {
    zh: "无法移动素材。单次最多移动 2000 个素材。",
    en: "Couldn’t move assets. Up to 2,000 assets can be moved at a time.",
  },
  ASSET_STACKS_UNAVAILABLE: {
    zh: "无法使用堆叠。当前素材库不支持堆叠。",
    en: "Couldn’t use stacks. This library doesn’t support stacks.",
  },
  ASSET_NOT_FOUND: {
    zh: "无法完成操作。素材已不存在，列表已刷新。",
    en: "Couldn’t complete the action. The asset no longer exists. The list was refreshed.",
  },
  // 标签与备注的长度、数量上限（lib/asset-tags.mjs、lib/asset-curation.mjs）：
  TAG_TOO_LONG: {
    zh: "无法添加标签。标签最多 64 个字符。",
    en: "Couldn’t add the tag. A tag can have up to 64 characters.",
  },
  TAG_LIMIT_EXCEEDED: {
    zh: "无法添加标签。一个素材最多 200 个标签。",
    en: "Couldn’t add the tag. An asset can have up to 200 tags.",
  },
  NOTE_TOO_LONG: {
    zh: "无法保存备注。备注最多 4000 个字符。",
    en: "Couldn’t save the note. A note can have up to 4,000 characters.",
  },
  // 客户端错误码（mosa-api.ts 在抛出时附上）：
  HTTP_ERROR: {
    zh: "无法连接本地服务（HTTP {status}）",
    en: "Couldn’t reach the local service (HTTP {status})",
  },
  SESSION_EXPIRED: {
    zh: "本地服务授权已过期。请重启 GravityPort。",
    en: "Authorization for the local service has expired. Restart GravityPort.",
  },
  BATCH_PARTIAL: {
    zh: "无法更新所选素材",
    en: "Couldn’t update the selected assets",
  },
  GROUP_EXPORT_CANCELLED: {
    zh: "已取消导出分组",
    en: "Group export canceled",
  },
  GROUP_EXPORT_FAILED: {
    zh: "无法导出分组。请重试。",
    en: "Couldn’t export group. Try again.",
  },
  IMPORT_FAILED: {
    zh: "无法导入",
    en: "Couldn’t import",
  },
  IMPORT_DROP_TOO_LARGE: {
    zh: "无法导入。单次最多拖入 {max} 个文件。",
    en: "Couldn’t import. Up to {max} files can be dropped at once.",
  },
  // 服务端 lib/asset-store.mjs 已有的分组错误码（mosa-api 会把 data.code 带上来）：
  GROUP_ALREADY_EXISTS: {
    zh: "已有名为「{group}」的分组。",
    en: "A group named “{group}” already exists.",
  },
  GROUP_NAME_REQUIRED: {
    zh: "无法完成操作。分组名称不能为空。",
    en: "Couldn’t complete the action. The group name can’t be empty.",
  },
  GROUP_NOT_FOUND: {
    zh: "无法完成操作。分组「{group}」已不存在。",
    en: "Couldn’t complete the action. Group “{group}” no longer exists.",
  },
  // 服务端已有的导入/素材文件错误码，任务 366 接上；三个导入码的句子
  // 任务 369 换成用户 11-07 定稿（「导入失败，…」句式，一字不改）：
  STAGING_FILE_TOO_LARGE: {
    zh: "导入失败，文件过大。",
    en: "Import failed. The file is too large.",
  },
  SOURCE_CHANGED_DURING_IMPORT: {
    zh: "导入失败，文件在导入过程中被修改。请重新导入。",
    en: "Import failed. The file was modified during import. Import it again.",
  },
  // 任务 416：导入写文件遇到 ENOSPC，服务端回 507 + DISK_FULL（暂存、批量导入、收图三处）。
  DISK_FULL: {
    zh: "导入失败，磁盘空间不足。",
    en: "Import failed. The disk is full.",
  },
  ASSET_FILE_BUSY: {
    zh: "无法完成操作。素材文件正在使用中，请关闭后重试。",
    en: "Couldn’t complete the action. The asset files are in use. Close them and try again.",
  },
  IMAGE_CONTENT_NOT_MEDIA: {
    zh: "导入失败，文件不是支持的格式。请检查文件格式再重新导入。",
    en: "Import failed. The file format isn’t supported. Check the file format and import again.",
  },
  // 任务 413：HEIC/HEIF 只在 macOS 收（lib/heic-import-gate.mjs 的平台闸）。
  HEIC_UNSUPPORTED_ON_PLATFORM: {
    zh: "Windows 版暂时不能导入 HEIC 照片",
    en: "The Windows version can’t import HEIC photos yet",
  },
};

// 任务 369：部分失败时接在「{failed} 个导入失败，」后面的原因尾巴，
// 是上面整句去掉开头的「导入失败，」/「Import failed. 」，不另起句子。
const IMPORT_FAILURE_TAIL_CODES = new Set([
  "IMAGE_CONTENT_NOT_MEDIA",
  "STAGING_FILE_TOO_LARGE",
  "SOURCE_CHANGED_DURING_IMPORT",
  "DISK_FULL",
]);
const IMPORT_FAILED_PREFIX = { zh: "导入失败，", en: "Import failed. " };

const UNKNOWN_MESSAGE: MessagePack = {
  zh: "无法完成操作（{detail}）",
  en: "Couldn’t complete the action ({detail})",
};

/** "Group already exists: 风景" → "风景"；取不到就原样返回。 */
function groupNameFrom(raw: string): string {
  const index = raw.indexOf(":")
  const name = index >= 0 ? raw.slice(index + 1).trim() : ""
  return name || raw.trim()
}

export function messageForErrorCode(code: string, language: Language = "zh"): string {
  if (!code || typeof code !== "string") return "";
  const pack = ERROR_CODE_MESSAGES[code];
  if (!pack) return "";
  return language === "en" ? pack.en : pack.zh;
}

/**
 * Task 369: the reason tail for a partial import failure ("已导入 3 个素材，
 * 2 个导入失败，<tail>"), or "" when the code has no such sentence — the
 * caller then keeps its pre-369 wording.
 */
export function importFailureTail(code: string, language: Language = "zh"): string {
  if (!IMPORT_FAILURE_TAIL_CODES.has(code)) return "";
  const full = messageForErrorCode(code, language);
  const prefix = language === "en" ? IMPORT_FAILED_PREFIX.en : IMPORT_FAILED_PREFIX.zh;
  return full.startsWith(prefix) ? full.slice(prefix.length) : "";
}

type ErrorWithFields = Error & { code?: string; status?: number; maxFiles?: number };

/**
 * The one place an error becomes user-facing text (task 322, reworked by task
 * 359): a recognized error code wins over the raw (often English) server
 * message, and every exit returns a full sentence in the requested language.
 * Unrecognized errors fall back to the ERR-UNKNOWN sentence with the raw
 * detail in parentheses (界面文案规范：技术信息放句末括号).
 */
export function describeError(error: unknown, language: Language = "zh"): string {
  const zh = language !== "en";
  const unknown = (detail: string) => UNKNOWN_MESSAGE[zh ? "zh" : "en"].replace("{detail}", detail);
  if (error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string") {
    const fields = error as ErrorWithFields;
    const code = fields.code || "";
    const pack = ERROR_CODE_MESSAGES[code];
    if (pack) {
      const template = zh ? pack.zh : pack.en;
      if (code === "HTTP_ERROR") {
        return template.replace("{status}", String(fields.status ?? ""));
      }
      if (code === "IMPORT_DROP_TOO_LARGE") {
        return template.replace("{max}", String(fields.maxFiles ?? ""));
      }
      if (code === "GROUP_ALREADY_EXISTS" || code === "GROUP_NOT_FOUND") {
        return template.replace("{group}", groupNameFrom(fields.message || ""));
      }
      return template;
    }
    return unknown(code);
  }
  if (error instanceof Error) return unknown(error.message || "");
  return unknown(String(error));
}

export function errorMessage(error: unknown, language: Language): string {
  return describeError(error, language)
}
