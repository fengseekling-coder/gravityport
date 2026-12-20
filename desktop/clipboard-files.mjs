// Several library files onto the system clipboard (task 198), so they paste
// into Finder, Explorer, chat apps and web pages as that many files. Callers
// pass paths the main process has already canonicalized to library files.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const escapeXml = (value) => String(value)
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;");

/** The property list macOS reads as NSFilenamesPboardType: one <string> per
 *  file. AppKit turns it into one public.file-url item per path. */
export function macFilenamesPlist(paths) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    `<plist version="1.0"><array>${paths.map((path) => `<string>${escapeXml(path)}</string>`).join("")}</array></plist>`,
  ].join("\n");
}

// Electron cannot write CF_HDROP, so Windows goes through Windows PowerShell's
// Set-Clipboard -LiteralPath. The script is a constant: the paths travel in a
// UTF-8 JSON file named by an environment variable, never in the command line.
export const WINDOWS_SET_CLIPBOARD_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  // Windows PowerShell 5.1 emits a JSON array as one object: @(...) around it
  // would nest the list, so cast the output to a string array instead.
  "[string[]]$paths = Get-Content -LiteralPath $env:GRAVITYPORT_CLIPBOARD_FILES -Raw -Encoding UTF8 | ConvertFrom-Json",
  "[Console]::WriteLine('ready')",
  "if ([Console]::ReadLine() -eq 'write') { Set-Clipboard -LiteralPath $paths }",
].join("; ");

// Starting PowerShell can take longer than the next copy. Ask the main
// process for permission *after* startup and parsing, immediately before
// Set-Clipboard. An EOF or a timeout never grants permission.
export const runClipboardScript = (file, args, options, isCurrent, exec = execFile) => new Promise((resolve, reject) => {
  let granted;
  const child = exec(file, args, options, error => {
    if (error) reject(error);
    else if (granted === undefined) reject(new Error("Clipboard writer did not become ready"));
    else resolve(granted);
  });
  // Keep the writer serialized until the child exits even on a broken pipe.
  child.stdin.on("error", () => { granted = undefined; });
  let response = "";
  child.stdout.on("data", bytes => {
    response += bytes;
    if (granted !== undefined || !response.includes("\n")) return;
    granted = response.trim() === "ready" && isCurrent();
    child.stdin.end(granted ? "write\n" : "skip\n");
  });
});

/**
 * Writes `paths` to the clipboard as files. Returns true when written, false
 * on a platform without a file clipboard; throws when the write fails.
 */
export async function writeClipboardFiles(paths, {
  platform = process.platform, clipboard, run = runClipboardScript, isCurrent = () => true,
} = {}) {
  if (!paths.length || !isCurrent()) return false;
  if (platform === "darwin") {
    clipboard.clear();
    clipboard.writeBuffer("NSFilenamesPboardType", Buffer.from(macFilenamesPlist(paths), "utf8"));
    return true;
  }
  if (platform === "win32") {
    const dir = await mkdtemp(join(tmpdir(), "gravityport-clipboard-"));
    const listFile = join(dir, "files.json");
    try {
      await writeFile(listFile, JSON.stringify(paths), "utf8");
      if (!isCurrent()) return false;
      const granted = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", WINDOWS_SET_CLIPBOARD_SCRIPT], {
        env: { ...process.env, GRAVITYPORT_CLIPBOARD_FILES: listFile },
        timeout: 10_000,
        windowsHide: true,
      }, isCurrent);
      return granted !== false;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return false;
}
