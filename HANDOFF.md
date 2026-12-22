# Handoff log

Newest entry first. Each agent adds an entry before it stops. Keep entries short.

## 2026-12-22 - Antigravity - Secret Scan Fix, Pinned Workflows & Durable Blobs Rate Limits (`fix/ci-and-durable-rate-limits`; DO NOT MERGE - awaiting owner sign-off)
- **Prior Live Merge (`main` at `1a8e873`):** Merged PR #23 (Vite `8.4.5` migration, AI auth hardening, `get-token` removed, `0` npm audit vulnerabilities), closed 7 superseded CRA Dependabot PRs (#11 to #17), and verified live `https://glopocompanion.netlify.app` across all 5 study sections (`0` app errors, `0` overflow, `get-token` `404`, paid AI endpoints `401`).
- **Did:**
  - Fixed `.github/workflows/secret-scan.yml` to run pinned `trufflesecurity/trufflehog:3.100.0` via Docker (`git file:///pwd --only-verified`), resolving the `BASE and HEAD commits are the same` error on push to `main`.
  - Added `permissions: contents: read` and SHA-pinned `actions/checkout` (`v4.4.0`) and `actions/setup-node` (`v4.4.0`) in `.github/workflows/ci.yml` and `secret-scan.yml`.
  - Installed `@netlify/blobs@^9.1.5` (`0` audit alerts) and upgraded `netlify/functions/security.js` + all 11 paid endpoints to deploy-isolated Netlify Blobs rate limits (`getStore` in production, `getDeployStore` in previews via `connectLambda`), fail-closed UTC daily spend cap (`GLOPO_AI_DAILY_CAP=500`, `429`/`503`), classroom-safe post-auth IP ceiling, pre-parse `413` byte limits (`64 KiB` text / `6 MiB` image), optional server-side allow-lists (`ALLOWED_SIGNIN_EMAILS`/`ALLOWED_SIGNIN_DOMAINS`) with hashed-ID-only logs, and deploy-preview CORS support.
  - Expanded `netlify/functions/__tests__/security.node.test.js` and updated `docs/ENVIRONMENT.md`.
- **Verified:** `npm audit` (`0` vulnerabilities), `npm test`, `npm run build` (`vite v8.4.5`).
- **Unfinished / Next:** Verify CI, Secret Scan, and Deploy Preview smoke + endpoint QA; hold PR for explicit owner sign-off.

## 2026-12-22 - Antigravity - PR #23 Refresh & Zero-Vulnerability Lockfile (`fix/glopo-ai-pdf-ui`; DO NOT MERGE - awaiting owner sign-off)
- **Did:** Merged `origin/main` (`44f7705`) non-destructively into `fix/glopo-ai-pdf-ui`, upgraded `jest` to `^30.5.2`, ran non-breaking `npm audit fix` (updating `vite` to `8.4.5`, `zod`, and transitive deps), and added `glob`/`minimatch` overrides in `package.json` to clear all 19 post-August advisories (`108` alerts on `main` -> `0` total vulnerabilities on PR #23).
- **Tested:** `npm audit` (`0` vulnerabilities), `npm audit --omit=dev` (`0` vulnerabilities), `npm test` (`89/89` passing: `79` Jest + `7` security + `3` unit), `npm run build` (`vite v8.4.5`, `✓ built in 1.90s`).
- **Security Audit Follow-Ups (non-blocking for PR #23, recommended next PR):** `netlify/functions/security.js` still uses in-memory `requestBuckets` without Netlify Blobs durable limits or daily spend caps, and `.github/workflows/{ci,secret-scan}.yml` still use unpinned `actions/checkout@v3`, `actions/setup-node@v3`, and `trufflesecurity/trufflehog@main` without read-only `permissions`.
- **Unfinished / Next:** Confirm CI + Deploy Preview #23 smoke QA pass; hold PR #23 for explicit owner sign-off (and confirm Netlify `VITE_` env vars are set before publishing live).

## 2026-11-15 — Claude Code
- Did: added `CLAUDE.md`, the "Working with other agents" section in `AGENTS.md`, and this file.
- Unfinished: nothing.
- Next agent: read `AGENTS.md`, then continue from the task you were given.
