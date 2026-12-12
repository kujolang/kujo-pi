# Workspace path and output handling

Starting revision `cbde64c197eb35121be23794a2bcc0414be3d113` on `main`.

- Workspace path handling treats an absent component as an expected lookup result and reuses the resolved existing ancestor when it is the root. An additional fixture covers a canonical result through a symlink inside the workspace.
- String and HTTP response truncation preserve whole surrogate pairs at the existing UTF-16 budget boundary and retain the truncation suffix.
- The large-output performance test warms Node's web-stream implementation before starting the timer. It keeps the 5 MB workload and the original time limit.

An alternating Node 24.22.1 benchmark ran seven rounds per version. Each run resolved and verified 1,000 nonexistent workspace paths. The baseline median was 1,097 ms and the candidate median was 460 ms.

The complete offline `npm test` suite passed under Node 24.22.1, including the packaged host, fresh profile, performance, and release artifact checks. `npm audit --omit=dev` reported zero vulnerabilities. Earlier runs hit variable timing limits and an out-of-space error. The final pass used a task-owned temporary directory.
