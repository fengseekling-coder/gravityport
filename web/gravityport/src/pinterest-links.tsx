/**
 * Links out of the Pinterest UI: the system browser opener and the business
 * account note shared by the guide page and the settings card.
 */

import { useState } from "react";
import { desktopAPI } from "./desktop.js";
import { pinterestText } from "./pinterest-strings.js";
import type { Language } from "./i18n.js";

const BUSINESS_HELP_PATH = "business/article/get-a-business-account";

/** Pinterest's help page on switching to a business account, in the UI language. */
export function pinterestBusinessHelpUrl(language: Language): string {
  return `https://help.pinterest.com/${language === "zh" ? "zh-hans" : "en"}/${BUSINESS_HELP_PATH}`;
}

/**
 * Open a plain web page: through the desktop bridge when available, falling
 * back to window.open in a browser. Returns false when nothing opened, which
 * the UI reports as "无法打开链接".
 */
export async function openExternalPinterestLink(url: string): Promise<boolean> {
  const desktop = desktopAPI();
  if (desktop?.openExternalLink) {
    try {
      const result = await desktop.openExternalLink(url);
      return Boolean(result?.ok);
    } catch {
      return false;
    }
  }
  const opened = window.open(url, "_blank", "noopener,noreferrer");
  return Boolean(opened);
}

/** 转换方法: opens the business account help page in the system browser. */
export function PinterestConvertLink({ language }: { language: Language }) {
  const t = (text: string) => pinterestText(text, language);
  const [failed, setFailed] = useState(false);
  return (
    <>
      <button
        type="button"
        className="pinterest-link pinterest-convert-link"
        onClick={() => {
          setFailed(false);
          void openExternalPinterestLink(pinterestBusinessHelpUrl(language)).then((ok) => { if (!ok) setFailed(true); });
        }}
      >
        {t("转换方法")}
      </button>
      {failed ? <span className="pinterest-error-text" role="alert">{t("无法打开链接")}</span> : null}
    </>
  );
}

/** The business account note and the link to the conversion steps (inline: the caller owns the paragraph). */
export function PinterestBusinessNote({ language }: { language: Language }) {
  const t = (text: string) => pinterestText(text, language);
  return (
    <>
      {t("个人账号可在 Pinterest 设置中免费转为企业账号。")}{" "}
      <PinterestConvertLink language={language} />
    </>
  );
}
