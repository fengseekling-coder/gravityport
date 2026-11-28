import { statSync, watch, type FSWatcher, type WatchListener } from "node:fs";

export type WatchImpl = typeof watch;

export interface DirectoryWatch {
  /**
   * Arms the watcher when the root is a directory and none is armed, and drops
   * it when the root is gone. Bridges call it after every scan, so a root that
   * appears late is watched from the next scan on. Returns `watching`.
   */
  ensure(): boolean;
  close(): void;
  readonly watching: boolean;
}

export function isExistingDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

// Task 473: a watcher only counts once its root is known to be a directory.
// Whether watch() throws for a missing root depends on the platform and the
// Node release — Linux's recursive watcher in some Node 24 releases (24.16.0
// among them) returns an inert watcher instead — so the answer comes from the
// file system, both before the call and after it (the root can vanish in
// between). A watcher whose root has been removed watches nothing and would
// not see the root come back, so ensure() drops it.
export function createDirectoryWatch(root: string, onChange: WatchListener<string>, options: { watchImpl?: WatchImpl } = {}): DirectoryWatch {
  const watchImpl = options.watchImpl || watch;
  let watcher: FSWatcher | null = null;

  function close(): void {
    const current = watcher;
    watcher = null;
    current?.close();
  }
  function arm(): FSWatcher | null {
    if (!isExistingDirectory(root)) return null;
    let created: FSWatcher;
    try { created = watchImpl(root, { recursive: true }, onChange); } catch { return null; }
    created.on("error", () => {
      created.close();
      // A late error from a watcher that was already replaced must not
      // clear the one that replaced it.
      if (watcher === created) watcher = null;
    });
    if (!isExistingDirectory(root)) {
      created.close();
      return null;
    }
    return created;
  }
  function ensure(): boolean {
    if (watcher && !isExistingDirectory(root)) close();
    if (!watcher) watcher = arm();
    return watcher !== null;
  }
  return { ensure, close, get watching() { return watcher !== null; } };
}
