import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OPTIONAL_TOOLS, boundedJson, boundedResponse, commandResult, configuredEntrypoint, errorResult, fetchWithRetry, meetsMinimumVersion, receiptPath, requestSignal, sameOriginUrl, truncateOutput, versionFromOutput, workspacePath } from "../src/core.mjs";

assert.ok(OPTIONAL_TOOLS.includes("kujo_dispatch_run"));
assert.ok(OPTIONAL_TOOLS.includes("kujo_shipcheck"));
const root = mkdtempSync(join(tmpdir(), "kujo-pi-"));
assert.equal(workspacePath(root, "src/index.ts"), join(root, "src/index.ts"));
assert.throws(() => workspacePath(root, "../outside"), /inside/);
mkdirSync(join(root, "safe"));
mkdirSync(join(root, "..cache"));
assert.equal(workspacePath(root, "..cache/file"), join(root, "..cache/file"));
symlinkSync(join(root, "..cache"), join(root, "dot-link"), "dir");
assert.equal(workspacePath(root, "dot-link/file"), join(root, "dot-link/file"));
assert.equal(workspacePath(root, "dot-link/file", true), join(realpathSync(root), "..cache", "file"));
symlinkSync(join(tmpdir(), "missing-kujo-pi-target"), join(root, "dangling"), "dir");
assert.throws(() => workspacePath(root, "dangling/file"), /ENOENT/);
symlinkSync(tmpdir(), join(root, "escape"));
assert.throws(() => workspacePath(root, "escape/file.txt"), /inside/);
const entrypoint = join(root, "trusted.kujo");
writeFileSync(entrypoint, "# trusted fixture\n");
assert.equal(configuredEntrypoint(entrypoint, "KUJO_TEST_ENTRY"), realpathSync(entrypoint));
assert.throws(() => configuredEntrypoint(undefined, "KUJO_TEST_ENTRY"), /Set KUJO_TEST_ENTRY/);
assert.throws(() => configuredEntrypoint("trusted.kujo", "KUJO_TEST_ENTRY"), /absolute/);
assert.equal(truncateOutput("abcdef", 3), "abc\n\n[output truncated at 3 characters]");
assert.throws(() => truncateOutput("x", 0), /positive integer/);
assert.deepEqual(commandResult({ stdout: "ok", stderr: "", code: 0, killed: false }, "test"), {
  ok: true, status: "success", label: "test", code: 0, killed: false, output: "ok",
});
assert.equal(commandResult({ stdout: "", stderr: "", code: null, killed: true, timedOut: true }, "test").status, "timeout");
assert.equal(commandResult({ stdout: "", stderr: "", code: null, killed: true, cancelled: true }, "test").status, "cancelled");
assert.equal(receiptPath(root, "run-1"), join(root, ".kujo", "pi", "receipts", "run-1.json"));
assert.throws(() => receiptPath(root, "../bad"), /runId/);
assert.equal(sameOriginUrl("http://127.0.0.1:4318", "/health").href, "http://127.0.0.1:4318/health");
assert.throws(() => sameOriginUrl("http://127.0.0.1:4318", "https://example.com/"), /begin with/);
assert.throws(() => sameOriginUrl("http://127.0.0.1:4318", "//example.com/"), /configured origin/);
assert.throws(() => sameOriginUrl("http://example.com", "/health"), /HTTPS/);
assert.equal(boundedJson({ ok: true }), '{"ok":true}');
assert.throws(() => boundedJson("x".repeat(100), 10), /exceeds/);
assert.throws(() => boundedJson(undefined), /serializable/);
assert.equal(errorResult(new Error("ENOENT: command not found")).status, "dependency_unavailable");
assert.deepEqual(versionFromOutput("kujo 1.2.3"), [1, 2, 3]);
assert.equal(meetsMinimumVersion([1, 3, 0], [1, 2, 9]), true);
assert.equal(meetsMinimumVersion([1, 2, 3], [1, 2, 3]), true);
let requests = 0;
let retryBodyCancelled = false;
const retried = await fetchWithRetry(async () => ++requests === 1
  ? { status: 503, body: { cancel: async () => { retryBodyCancelled = true; } } }
  : { status: 200 }, undefined);
assert.equal(retried.status, 200);
assert.equal(retryBodyCancelled, true);
await assert.rejects(fetchWithRetry(async () => ({ status: 200 }), undefined, 0), /attempts/);
const controller = new AbortController();
const combined = requestSignal(controller.signal, 1_000);
controller.abort();
await new Promise((resolve) => setImmediate(resolve));
assert.equal(combined.aborted, true);
const response = { text: async () => "x".repeat(20_000) };
assert.equal((await boundedResponse(response, 10)).length, 47);
let cancelled = false;
const streamedResponse = {
  body: new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(20_000))); },
    cancel() { cancelled = true; },
  }),
};
assert.equal((await boundedResponse(streamedResponse, 10)).length, 47);
assert.equal(cancelled, true);

for (const limit of [0, -1, 1.5, NaN, Infinity]) {
  await assert.rejects(boundedResponse(new Response("abc"), limit), /positive integer/);
}
for (const value of ["", "abc", "é😀", "abcd"]) {
  const expected = truncateOutput(value, 3);
  assert.equal(await boundedResponse(new Response(value), 3), expected);
  const bytes = new TextEncoder().encode(value);
  const split = new Response(new ReadableStream({
    start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); },
  }));
  assert.equal(await boundedResponse(split, 3), expected);
}
const clippedEmoji = "a\n\n[output truncated at 2 characters]";
assert.equal(truncateOutput("a😀b", 2), clippedEmoji);
assert.equal(await boundedResponse(new Response("a😀b"), 2), clippedEmoji);
assert.equal(await boundedResponse(new Response("a😀b"), 3), "a😀\n\n[output truncated at 3 characters]");
let abortedRequests = 0;
await assert.rejects(fetchWithRetry(async () => { abortedRequests++; return { status: 200 }; }, controller.signal));
assert.equal(abortedRequests, 0, "already-cancelled reads must not invoke request callbacks");
await assert.rejects(fetchWithRetry(async () => { abortedRequests++; return { status: 200 }; }, undefined, 3, 0), /timeoutMs/);
assert.equal(abortedRequests, 0);
rmSync(root, { recursive: true, force: true });
console.log("core contract validation passed");
