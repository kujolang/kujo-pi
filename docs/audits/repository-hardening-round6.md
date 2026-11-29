# kujo-pi security hardening follow-up, November 29, 2026

Audited `main` from `96916a4318ae60b666960fba338ab141908f866e` through code commit `e35e7202aabf1ed5401fc9e39ff7613b09159717`. The review covered Pi extension network tools, approval and receipt binding, registry trust, and process isolation.

| Priority | Area | Finding | Evidence | Correction and status |
|---|---|---|---|---|
| P0 | Credential response boundaries | The authenticated response path inspected a truncated prefix. An incomplete body also prevented checking decoded echoes consistently across service tools. | `src/core.mjs`, `src/extension.ts`, and `tests/extension-contract.ts` | Fixed. Require the complete body to fit the 12,000-character inspection limit for authenticated requests. Check raw and JSON-normalized responses. Existing unauthenticated truncation and reply schemas are preserved. |

## Coverage

Reviewed relevant trust boundaries, input and path handling, failure and resource bounds, concurrency and retry behavior, public contracts, dependencies, fixture checks, package verification and documentation. Prior reports retain the broader inventory. Cleanup, benchmarking and model-context measurements fell outside this security pass. No other repositories require coordinated changes.

## Verification

Baseline and candidate `npm test` passed, including the packaged Pi host, fresh-profile fixture, service contracts, release packaging and performance gate. `npm audit --json` reported zero advisories. `git diff --check` passed.
