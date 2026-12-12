/**
 * A capture bridge's reconcile() only queues another pass while a scan is
 * already running (a watcher or poller started it), and returns at once with
 * `queued: true`. Tests that write a file and then assert on the result need a
 * pass that started after the write, so wait the running scan out and ask
 * again until a pass actually runs.
 */
export async function reconcileNow(bridge, { timeoutMs = 10_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await bridge.reconcile();
    if (!result?.queued) return result;
    if (Date.now() > deadline) throw new Error("reconcileNow: the bridge kept queuing; is it started?");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
