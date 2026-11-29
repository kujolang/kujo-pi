# Authorization hardening, 2026-11-29

Baseline commit `8aaf10956923f2e8f7bce38d8ba07b762529d7d5`. This pass used repeated source inspection of the authorization and subprocess boundaries and focused regression checks.

Reviewed interactive tool execution, workspace path resolution, registry preparation, and the setup installer. Approval now refers to canonical targets, and both execution and installation check project trust after human interaction.

The extension contract changes a harmless workspace alias and revokes trust during confirmation in separate cases. Neither case reaches the approved operation. The release-readiness suite runs via `npm test`.
