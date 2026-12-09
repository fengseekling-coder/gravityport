# e2e flows: timing pitfalls a lint cannot catch

`test/e2e-flow-hygiene.test.mjs` already rejects fixed sleeps and raw mouse events. These are the ones it cannot see:

- Do not hold a DOM node captured at mount time. Imports and gallery refreshes replace cards with new nodes, so a held node never changes; query the element again on every poll.
- Wait on the exact condition you assert. If an external program writes a file in several steps, waiting for the first line then asserting the second reads a half-written file on slow disks.
- Window/document key or mouse listeners that re-attach in an effect leave a gap right after a dialog mounts; a handler reading render state in that gap sees stale values. Read from a ref, and reproduce the gap with a MutationObserver that fires on insertion.
- Screenshot comparisons must not sample at a fixed interval that can line up with an animation period (two identical frames). Sample at uneven intervals and stop when the picture changes.
- Compare speed benchmarks by median, not mean; one stall on a shared CI machine ruins an average.
- Run UI or e2e changes under the CI-like mode (`MOSA_E2E_CI_LIKE=1 MOSA_E2E_REPEAT=3`, slowed rendering and a smaller window) before trusting a local green.
