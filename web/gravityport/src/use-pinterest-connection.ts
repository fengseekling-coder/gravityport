/**
 * Pinterest connection flow shared by the guide page and the settings card.
 *
 * createPinterestConnectionFlow is a plain state machine (no React) so the
 * "one flow at a time / cancel aborts / errors surface as messages" rules are
 * unit-testable; usePinterestConnection bridges it into component state.
 */

import {
  pinterestErrorMessage,
  startPinterestConnect,
  waitForPinterestConnection,
  type PinterestStatus,
} from "./pinterest-api.js";
import { useEffect, useRef, useState } from "react";

// The maintainer's own preview packages (the development channel, built with
// GRAVITYPORT_LOCAL_AI=1; see web/gravityport/local-build-flags.mjs). Released
// builds and CI never set it; unit tests and plain tsc have no such constant.
declare const __GRAVITYPORT_LOCAL_AI_BUILD__: boolean | undefined

function readPinterestConnectOpen(): boolean {
  if (typeof __GRAVITYPORT_LOCAL_AI_BUILD__ === "boolean" && __GRAVITYPORT_LOCAL_AI_BUILD__) return true;
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem("gravityport.dev.pinterest-connect") === "1";
  } catch {
    return false;
  }
}

// First connections stay closed: the connect button gives way to 即将上线 on
// the guide page and the settings card, and the sidebar row says 即将上线.
// Standard access was granted on 2026-12-03, but Pinterest refuses apps
// registered on or after 2026-09-14 (ours included) reading the boards of a
// personal account until it approves pinner data access: on 2026-12-09 a
// personal account connected and then got 403 (Pinterest code 6410) on its
// own board list. Business accounts work. Open this once that access is
// granted. The maintainer's preview packages keep first connections open, so
// an account disconnected there can connect again (2026-12-09: with only a
// reconnect after lost authorization allowed, a deliberate disconnect left no
// way back). Writing localStorage "gravityport.dev.pinterest-connect"="1"
// opens them on one machine, for testing.
export const PINTEREST_CONNECT_OPEN: boolean = readPinterestConnectOpen();

/**
 * Whether the guide page and the settings card may offer a connect button.
 * An account that was connected before and only lost its authorization can
 * always reconnect; a first connection needs PINTEREST_CONNECT_OPEN.
 */
export function pinterestConnectAvailable(
  status: PinterestStatus | null,
  open: boolean = PINTEREST_CONNECT_OPEN
): boolean {
  return open || status?.needsReconnect === true;
}

export type PinterestConnectionPhase =
  | { kind: "idle" }
  | { kind: "connecting" }
  | { kind: "error"; message: string };

export type PinterestConnectionFlow = {
  start: () => void;
  cancel: () => void;
  dispose: () => void;
  /** True while a connect attempt is running; further start() calls are ignored. */
  isBusy: () => boolean;
};

export function createPinterestConnectionFlow(deps: {
  startConnect?: () => Promise<unknown>;
  waitFor?: (options: { signal: AbortSignal }) => Promise<PinterestStatus>;
  onPhase?: (phase: PinterestConnectionPhase) => void;
  onConnected: (status: PinterestStatus) => void;
  onError?: (message: string) => void;
}): PinterestConnectionFlow {
  const startConnect = deps.startConnect || startPinterestConnect;
  const waitFor = deps.waitFor || (({ signal }) => waitForPinterestConnection({ signal }));
  let controller: AbortController | null = null;
  let disposed = false;

  function setPhase(phase: PinterestConnectionPhase) {
    if (!disposed) deps.onPhase?.(phase);
  }

  return {
    isBusy: () => controller !== null,
    start() {
      // Only one connect flow at a time; a second click must not fire a
      // second /connect request.
      if (controller || disposed) return;
      const next = new AbortController();
      controller = next;
      setPhase({ kind: "connecting" });
      void (async () => {
        try {
          await startConnect();
          const status = await waitFor({ signal: next.signal });
          if (next.signal.aborted || disposed) return;
          controller = null;
          setPhase({ kind: "idle" });
          deps.onConnected(status);
        } catch (error) {
          if (next.signal.aborted || disposed) return;
          controller = null;
          const message = pinterestErrorMessage(error);
          setPhase({ kind: "error", message });
          deps.onError?.(message);
        }
      })();
    },
    cancel() {
      if (!controller || disposed) return;
      controller.abort();
      controller = null;
      // Back to the previous state without an error message.
      setPhase({ kind: "idle" });
    },
    dispose() {
      disposed = true;
      controller?.abort();
      controller = null;
    },
  };
}

export function usePinterestConnection(options: {
  onConnected?: (status: PinterestStatus) => void;
  onError?: (message: string) => void;
} = {}): {
  phase: PinterestConnectionPhase;
  start: () => void;
  cancel: () => void;
} {
  const [phase, setPhase] = useState<PinterestConnectionPhase>({ kind: "idle" });
  const callbacksRef = useRef(options);
  callbacksRef.current = options;
  const flowRef = useRef<PinterestConnectionFlow | null>(null);
  // The flow is created per mount: StrictMode mounts, unmounts and remounts
  // once, and a flow created during render would stay disposed after that.
  useEffect(() => {
    const flow = createPinterestConnectionFlow({
      onPhase: setPhase,
      onConnected: (status) => callbacksRef.current.onConnected?.(status),
      onError: (message) => callbacksRef.current.onError?.(message),
    });
    flowRef.current = flow;
    return () => {
      flow.dispose();
      if (flowRef.current === flow) flowRef.current = null;
    };
  }, []);
  return { phase, start: () => flowRef.current?.start(), cancel: () => flowRef.current?.cancel() };
}
