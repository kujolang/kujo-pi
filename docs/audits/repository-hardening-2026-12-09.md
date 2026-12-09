# Kujo Pi dependency hardening

Reviewed `main` at `a02bdb706214f9730774587ac2bbc31ee01348dd`. Verified code commit is `759d1234c8b5622d42681436949df284e3089062`. The package installs Kujo tools for the Pi coding agent. This pass traced the development host and plugin dependency tree and preserved host peers and installed application contracts.

| ID | Priority | Area | Finding and remediation | Status |
| --- | --- | --- | --- | --- |
| PI-01 | P1 | Dependency security | The development host tree resolved cross-spawn 7.0.6. Pin patched 7.1.2 under the same major. | Fixed |
| PI-02 | P2 | Dependency security | The existing minimatch override pinned 11.0.9. Upgrade the override to patched 11.0.12. | Fixed |

The audit decreased from four affected package entries including transitive parents to zero. The package still declares the same peer ranges, supported hosts, command APIs and configuration. No new runtime dependencies or performance claims are introduced. These local verification pins do not upgrade the dependency tree of a separately installed Pi host.

| Command | Result |
| --- | --- |
| `npm audit --json --package-lock-only` | Before: 3 critical package entries and 1 low. |
| `npm test` | After: full release readiness passed including the fresh Pi profile, installable package, checksums, SBOM and performance gates. |
| `npm audit --audit-level=low`, `git diff --check` | Passed. |
