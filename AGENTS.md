# GravityPort Contributor Instructions

## Repository Boundary

- Keep source code, tests, public documentation, and reproducible configuration in this repository.
- Do not commit user libraries, generated media, prompts, metadata exports, session logs, canvas data, deployment snapshots, screenshots, or local paths. Product screenshots endorsed by the maintainer and stored under `docs/images/` are the one exception; every other screenshot stays out.
- Keep third-party plugin code outside this repository. Integrations must use configured paths rather than hard-coded machine-specific locations.
- Keep one-off implementation summaries, delivery reports, restart instructions, and manual test checklists out of the repository root. Fold durable user guidance into the relevant document under `docs/`; leave transient work records outside the checkout.

## Local Development

- Use `npm ci`, `MOSA_QA_RUN=1 npm test`, `npm run lint`, and `npm run check` before proposing a change.
- Interface changes under `web/gravityport` follow `DESIGN.md`: use the existing `--ui-*`, `--space-*`, and `--radius-*` variables, and update `DESIGN.md` in the same change when a token or component rule changes.
- `npm start` and `npm run desktop:start` run against `127.0.0.1:43517` and your default library (`~/GravityPort Library`, or an existing `~/MOSA Library`) for interactive manual use only. Configure non-default locations through the documented environment variables.
- Automated coding agents, previews, and verification runs must never invoke `npm start` or `npm run desktop:start`, connect to port `43517`, touch a live user library, or steal window focus: always pass `MOSA_QA_RUN=1` and run against isolated temporary directories (such as `npm run qa:web`).
- To try a change or preview the interface without touching that library, use `npm run qa:web`. It starts an isolated instance on a free port with a temporary library and data directory, prints both, and removes them on exit; `npm run qa:web -- --keep` leaves them for inspection.
- Run a single test file with `MOSA_QA_RUN=1 node --import ./test/clean-test-env.mjs --test test/<name>.test.mjs`. The preload clears runtime variables inherited from your shell, so the test cannot reach a library configured there.
- `MOSA_QA_RUN=1 npm run test:e2e` runs the desktop and browser flows silently against temporary libraries. `MOSA_E2E_ONLY=<flow>[,<flow>]` selects flows by name.
- On macOS, `MOSA_QA_RUN=1 MOSA_E2E_CI_LIKE=1 MOSA_E2E_REPEAT=3 MOSA_E2E_ONLY=<flow> npm run test:e2e` reproduces the CI window size with a throttled renderer, reduced motion and the light appearance (GitHub's runners render light and the macOS runners turn Reduce Motion on) and repeats the flow. A flow whose check depends on motion or appearance pins the preference itself or works under both. `MOSA_E2E_REPEAT` requires `MOSA_E2E_ONLY` and accepts plugin flow names only, not the built-in `web`, `electron`, `stack`, or `trash`.
- Flow screenshots and kept logs are written to the run's temporary directory and removed with it. Set `MOSA_E2E_SHOT_COPY_TO=<directory>` to keep a copy. A flow writes them with `writeFlowArtifact` or `copyFlowArtifact` from `scripts/e2e-flows/_artifacts.mjs`, never into the checkout or a path tied to one machine.
- The Cowart integration is optional. When it is unavailable, preserve normal library behavior rather than creating plugin-specific files in the checkout.

## Licensing

- GravityPort is source-available under the root `LICENSE` using `PolyForm-Shield-1.0.0`; do not describe it as OSI-approved open-source software.
- Preserve the root `LICENSE`, its `Required Notice` and `Licensor Line of Business` lines, the README license summary, `COMMERCIAL-LICENSE.md`, and the root package license metadata when changing public files.
- Do not grant, imply, or document permission to use GravityPort's code for a competing product, or any other permission beyond the license text, without the copyright holder's separate written authorization.
- Keep third-party dependency licenses unchanged; project licensing metadata and dependency licensing metadata are separate scopes.

## Safety

- Keep all public documentation portable: use relative paths, `$HOME`, or explicit placeholders instead of personal absolute paths.
- Treat imported assets and their Prompt/provenance records as private user data by default.
- Do not widen filesystem allowlists, session roots, or canvas targets merely to make an import succeed.
- Keep browser-extension credentials in local storage, require an explicit ingest Token, and document every captured field and host permission in `PRIVACY.md`.
