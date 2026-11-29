# kujo-pi security hardening, November 29, 2026

The `main` review starts at `39ee9def70edc302fc745b42e18bf8ad6fb4cfc6` and ends at code commit `913b259c62961b018e13871f27a4a3305f62bb90`. Kujo Pi adds opt-in Pi tools and commands for local Kujo workflows and uses separate Watchdog, Leash, and Ability Gateway transports.

## Findings

| ID | Priority | Area | Finding | Evidence | Correction | Status |
|---|---|---|---|---|---|---|
| PI-1 | P0 | Credential scope | Local tool and installer children inherited the adapter’s service tokens. | `src/process.mjs`, `src/extension.ts`, `src/setup-install.mjs` | Strip only Pi service tokens when constructing child environments. An actual child process verifies the environment boundary. | Fixed |
| PI-2 | P0 | Gateway requests | The execution handler relied on Pi schema validation for the route. Structured responses could return a credential after JSON decoding. | `src/extension.ts`, `tests/extension-contract.ts` | Validate the same route at dispatch before approval or transport. Withhold decoded echoes before returning structured data. | Fixed |

## Coverage and compatibility

Reviewed tool activation, tool and command schemas, workspace trust, approval and receipt binding, packaged installer and registry verification, local subprocesses, Watchdog queue/replay, service responses, and release provenance. Valid requests and existing payload, approval, receipt, and spool schemas continue to work.

The security-only scope covered input and path admission, process and filesystem resource bounds, failure handling, state and concurrency, public contracts, dependencies, tests, CI, and documentation where they intersect these boundaries. Reviewed discovery, schema registration, retries, handoffs and output limits for security effects. General cleanup, performance tuning and token measurements were outside scope. No package version or source pin changed.

## Verification

`npm ci --ignore-scripts` and baseline `npm test` passed on Node 26.12.1. Candidate `npm test` passed on Node 22.23.4, including the extension, packaged host, fresh profile, release archive and performance budget tests. An earlier loaded Node 26 attempt exceeded the existing filesystem timing budget. `npm audit --json` returned zero advisories and `git diff --check` passed.

The review used offline host and HTTP fixtures. The prior audit’s released-runtime HTTPS limitation was outside this pass.
