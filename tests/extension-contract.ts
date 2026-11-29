import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { commandResult, errorResult } from "../src/core.mjs";
import { registerKujoPi, runStreamingCommand } from "../src/extension.ts";
import { canonicalJson, sha256 } from "../src/contracts.mjs";

const tools: Array<{ name: string; renderResult?: unknown }> = [];
const commands: string[] = [];
const commandDefinitions = new Map<string, any>();
const handlers: string[] = [];
const eventHandlers = new Map<string, (...args: any[]) => any>();
const execCalls: Array<{ command: string; args: string[]; environment?: NodeJS.ProcessEnv }> = [];
let fixtureHead: string | undefined;
const appendedEntries: Array<{ type: string; data: any }> = [];
let execMode: "success" | "missing" | "timeout" = "success";
let activeTools = ["read"];
const pi = {
  registerCommand(name: string, definition: any) { commands.push(name); commandDefinitions.set(name, definition); },
  registerTool(tool: { name: string; renderResult?: unknown }) { tools.push(tool); },
  on(name: string, handler: (...args: any[]) => any) { handlers.push(name); eventHandlers.set(name, handler); },
  getActiveTools() { return [...activeTools]; },
  setActiveTools(value: string[]) { activeTools = [...value]; },
  appendEntry(type: string, data: any) { appendedEntries.push({ type, data }); },
  async exec(command: string, args: string[], environment?: NodeJS.ProcessEnv) {
    execCalls.push({ command, args, environment });
    if (execMode === "missing") throw new Error("ENOENT: command not found");
    if (execMode === "timeout") throw new Error("operation timed out");
    return { stdout: command === "git" && fixtureHead ? fixtureHead : "kujo 1.2.3", stderr: "", code: 0, killed: false };
  },
} as any;

async function main() {
registerKujoPi(pi, async (command, args, cwd, signal, timeout, onUpdate, environment) => {
  if (command === process.execPath && args[0] === "--version") return runStreamingCommand(command, args, cwd, signal, timeout, onUpdate, environment);
  if (signal?.aborted) return commandResult({ stdout: "", stderr: "", code: null, killed: true, cancelled: true }, command);
  try { return commandResult(await pi.exec(command, args, environment), command); }
  catch (error) { return { label: command, ...errorResult(error) }; }
}, (url, options) => globalThis.fetch(url, options));

for (const name of ["kujo_tools", "kujo_doctor", "kujo_status", "kujo_scout", "kujo_dispatch_run", "kujo_runledger", "kujo_watchdog", "kujo_leash_approval"]) {
  assert.ok(tools.some((tool) => tool.name === name), `missing registered tool: ${name}`);
}
for (const name of ["kujo_status", "kujo_scout", "kujo_runledger", "kujo_watchdog"]) {
  assert.equal(typeof tools.find((tool) => tool.name === name)?.renderResult, "function", `missing renderer: ${name}`);
}
assert.deepEqual(commands, ["kujo"]);
assert.deepEqual(handlers, [
  "session_start", "session_tree", "before_agent_start", "agent_start", "agent_end", "agent_settled", "turn_start", "turn_end",
  "tool_execution_start", "tool_execution_end", "user_bash", "model_select", "before_provider_headers", "session_shutdown",
]);

activeTools = ["read", "kujo_scout", "kujo_watchdog"];
await eventHandlers.get("session_start")?.({}, {
  cwd: mkdtempSync(join(tmpdir(), "kujo-pi-session-")),
  ui: { setStatus() {} },
  model: undefined,
  isProjectTrusted: () => true,
  sessionManager: { getSessionId: () => "session-fixture", getBranch: () => [] },
});
assert.deepEqual(activeTools, ["read"], "session startup must reset optional activation");

const notifications: string[] = [];
const commandCtx = {
  cwd: mkdtempSync(join(tmpdir(), "kujo-pi-command-")),
  isProjectTrusted: () => true,
  ui: { notify(message: string) { notifications.push(message); } },
};
await commandDefinitions.get("kujo").handler("enable understand", commandCtx);
assert.ok(activeTools.includes("kujo_scout") && activeTools.includes("kujo_scent"), "capability packs must enable their tools");
const stateEntry = [...appendedEntries].reverse().find(({ type }) => type === "kujo-tools-state");
assert.deepEqual(stateEntry?.data.active.sort(), ["kujo_scent", "kujo_scout"]);
activeTools = ["read"];
await eventHandlers.get("session_tree")?.({}, {
  sessionManager: { getBranch: () => [{ type: "custom", customType: "kujo-tools-state", data: stateEntry?.data }] },
});
assert.ok(activeTools.includes("kujo_scout") && activeTools.includes("kujo_scent"), "session tree navigation must restore the latest activation state");
activeTools = ["read", "kujo_scout"];
await eventHandlers.get("session_tree")?.({}, {
  sessionManager: { getBranch: () => [{ type: "custom", customType: "kujo-tools-state", data: { schemaVersion: "kujo.pi.tools-state.v1", active: ["removed_v0_tool", 42] } }] },
});
assert.deepEqual(activeTools, ["read"], "unknown or malformed legacy activation entries must recover to the quiet core set");
const beforeSetup = execCalls.length;
await commandDefinitions.get("kujo").handler("setup plan review", commandCtx);
assert.match(notifications.at(-1) || "", /kujo.pi.setup-plan.v1/);
await commandDefinitions.get("kujo").handler("setup install review", { ...commandCtx, hasUI: true, ui: { ...commandCtx.ui, confirm: async () => false } });
assert.match(notifications.at(-1) || "", process.platform === "win32" ? /setup supports macOS\/Linux/ : /cancelled; no changes/);
await commandDefinitions.get("kujo").handler("setup install review", { ...commandCtx, isProjectTrusted: () => false });
assert.match(notifications.at(-1) || "", /Trust this project/);
await commandDefinitions.get("kujo").handler("setup install review", { ...commandCtx, hasUI: false });
assert.match(notifications.at(-1) || "", /Headless install requires/);
assert.equal(execCalls.length, beforeSetup, "preview, denied and untrusted setup must not execute commands");
await commandDefinitions.get("kujo").handler("packs", commandCtx);
assert.match(notifications.at(-1) || "", /understand:/);
const completions = await commandDefinitions.get("kujo").getArgumentCompletions("enable und");
assert.ok(completions.some(({ label }: any) => label === "understand"), "slash command must complete capability packs");

const byName = (name: string) => tools.find((tool) => tool.name === name) as any;
const ctx = { cwd: mkdtempSync(join(tmpdir(), "kujo-pi-extension-")), hasUI: false, isProjectTrusted: () => true };
const doctorStarted = performance.now();
const doctor = await byName("kujo_doctor").execute("doctor", {}, undefined, undefined, ctx);
assert.ok(performance.now() - doctorStarted < 500, "Doctor mock contract exceeded its startup budget");
assert.equal(doctor.details.registry.signatureVerified, true);
assert.ok(Array.isArray(doctor.details.remediations));
assert.deepEqual(doctor.details.telemetry, { enabled: false, pendingBatches: 0, pendingBytes: 0, droppedBatches: 0, writeFailures: 0, quarantinedBatches: 0, recoveredTemporaries: 0, deferredTemporaries: 0 });
process.env.KUJO_PI_MIN_KUJO_VERSION = "9.0.0";
process.env.KUJO_WATCHDOG_URL = "http://example.com";
process.env.KUJO_LEASH_URL = "https://leash.example.test";
const doctorNeedsFixes = await byName("kujo_doctor").execute("doctor-fixes", {}, undefined, undefined, ctx);
assert.ok(doctorNeedsFixes.details.remediations.some(({ status }: any) => status === "unsupported_version"));
assert.ok(doctorNeedsFixes.details.remediations.some(({ status }: any) => status === "policy_rejected"));
assert.ok(doctorNeedsFixes.details.remediations.some(({ status }: any) => status === "missing_token"));
delete process.env.KUJO_PI_MIN_KUJO_VERSION;
delete process.env.KUJO_WATCHDOG_URL;
delete process.env.KUJO_LEASH_URL;
const repairEntry = join(ctx.cwd, "repair.kujo");
process.env.KUJO_SCOUT_ENTRY = repairEntry;
const brokenDiscovery = await byName("kujo_doctor").execute("broken-discovery", {}, undefined, undefined, ctx);
assert.equal(brokenDiscovery.details.registry.signatureVerified, true);
assert.equal(brokenDiscovery.details.registry.integrations.find(({ id }: any) => id === "scout").available, false);
writeFileSync(repairEntry, "# repaired integration");
await commandDefinitions.get("kujo").handler("setup", commandCtx);
const repairedDiscovery = await byName("kujo_doctor").execute("repaired-discovery", {}, undefined, undefined, ctx);
assert.equal(repairedDiscovery.details.registry.integrations.find(({ id }: any) => id === "scout").available, true);
delete process.env.KUJO_SCOUT_ENTRY;
await commandDefinitions.get("kujo").handler("setup", commandCtx);
const invalidDoctor = await byName("kujo_doctor").execute("invalid-workspace", { workspace: "../escape" }, undefined, undefined, ctx);
assert.equal(invalidDoctor.details.status, "configuration_error");
const success = await byName("kujo_status").execute("1", {}, undefined, undefined, ctx);
assert.equal(success.details.status, "success");
assert.equal(success.details.schemaVersion, "kujo.pi.result.v1");
execMode = "missing";
const missing = await byName("kujo_status").execute("2", {}, undefined, undefined, ctx);
assert.equal(missing.details.status, "dependency_unavailable");
execMode = "timeout";
const timeout = await byName("kujo_status").execute("3", {}, undefined, undefined, ctx);
assert.equal(timeout.details.status, "timeout");
const rejectedPath = await byName("kujo_check").execute("4", { file: "../outside" }, undefined, undefined, ctx);
assert.equal(rejectedPath.details.status, "configuration_error");
const untrustedCtx = { ...ctx, isProjectTrusted: () => false };
const untrusted = await byName("kujo_check").execute("untrusted", { file: "source.kujo" }, undefined, undefined, untrustedCtx);
assert.equal(untrusted.details.status, "project_untrusted");
const untrustedStatus = await byName("kujo_status").execute("untrusted-status", {}, undefined, undefined, untrustedCtx);
assert.equal(untrustedStatus.details.status, "project_untrusted");
const untrustedDoctor = await byName("kujo_doctor").execute("untrusted-doctor", {}, undefined, undefined, untrustedCtx);
assert.equal(untrustedDoctor.details.status, "project_untrusted");
const untrustedEnable = await byName("kujo_tools").execute("enable", { enable: ["kujo_scout"] }, undefined, undefined, untrustedCtx);
assert.equal(untrustedEnable.details.status, "project_untrusted");
const enabledPack = await byName("kujo_tools").execute("enable-pack", { enable: ["review"] }, undefined, undefined, ctx);
assert.deepEqual(enabledPack.details.enabled.sort(), ["kujo_changebucket", "kujo_review_changes"]);
assert.equal(enabledPack.details.enabledPacks[0], "review");
process.env.KUJO_SHIPCHECK_BIN = "fixture-shipcheck";
process.env.KUJO_PATCHBRIEF_BIN = "fixture-patchbrief";
process.env.KUJO_CHANGEBUCKET_BIN = "fixture-changebucket";
process.env.KUJO_RUNLEDGER_BIN = "fixture-runledger";
const approval = await byName("kujo_shipcheck").execute("5", {}, undefined, undefined, ctx);
assert.equal(approval.details.status, "approval_required");
const previousKujoBin = process.env.KUJO_BIN;
process.env.KUJO_BIN = process.execPath;
const updates: any[] = [];
const streamed = await byName("kujo_status").execute("stream", {}, undefined, (update: any) => updates.push(update), ctx);
assert.equal(streamed.details.status, "success");
assert.ok(updates.length >= 2, "streaming execution should publish start and completion updates");
if (previousKujoBin === undefined) delete process.env.KUJO_BIN;
else process.env.KUJO_BIN = previousKujoBin;
execMode = "success";
const missingEntrypoint = await byName("kujo_scout").execute("missing-entry", {}, undefined, undefined, ctx);
assert.equal(missingEntrypoint.details.status, "configuration_error");
const trustedEntrypoint = join(ctx.cwd, "trusted-integration.kujo");
writeFileSync(trustedEntrypoint, "# trusted integration fixture\n");
for (const variable of ["KUJO_SCOUT_ENTRY", "KUJO_SCENT_ENTRY", "KUJO_MCP_ENTRY", "KUJO_AGENTS_SMOKE_ENTRY", "KUJO_RAG_ENTRY", "KUJO_DISPATCH_ENTRY"]) {
  process.env[variable] = trustedEntrypoint;
}
const approvedCtx = { ...ctx, hasUI: true, ui: { confirm: async () => true } };
const deniedCtx = { ...ctx, hasUI: true, ui: { confirm: async () => false } };
const denied = await byName("kujo_shipcheck").execute("denied", { confirm: true }, undefined, undefined, deniedCtx);
assert.equal(denied.details.status, "approval_required", "interactive approval cannot be bypassed with confirm=true");
const dispatchCallsBeforeDenial = execCalls.filter(({ args }) => args[0] === "run" && args[2] === "demo").length;
const deniedDispatch = await byName("kujo_dispatch_run").execute("denied-dispatch", { task: "fixture" }, undefined, undefined, deniedCtx);
assert.equal(deniedDispatch.details.status, "approval_required");
assert.equal(execCalls.filter(({ args }) => args[0] === "run" && args[2] === "demo").length, dispatchCallsBeforeDenial, "denied Dispatch approval must not execute");
const ledgerWithoutApproval = await byName("kujo_runledger").execute("missing-consent", { action: "start" }, undefined, undefined, ctx);
assert.equal(ledgerWithoutApproval.details.status, "approval_required");
const scoutWithoutApproval = await byName("kujo_scout").execute("missing-consent", {}, undefined, undefined, ctx);
assert.equal(scoutWithoutApproval.details.status, "approval_required");
fixtureHead = "a".repeat(40);
const priorShipRuns = execCalls.filter(({ command }) => command === "fixture-shipcheck").length;
const stale = await byName("kujo_shipcheck").execute("stale-approval", {}, undefined, undefined, {
  ...approvedCtx, ui: { confirm: async () => { fixtureHead = "b".repeat(40); return true; } },
});
assert.equal(stale.details.status, "approval_required");
assert.equal(execCalls.filter(({ command }) => command === "fixture-shipcheck").length, priorShipRuns);
let trustedDuringApproval = true;
const gitCalls = () => execCalls.filter(({ command }) => command === "git").length;
const gitCallsBeforeApproval = gitCalls();
const lostTrust = await byName("kujo_shipcheck").execute("changed-trust", {}, undefined, undefined, {
  ...approvedCtx,
  isProjectTrusted: () => trustedDuringApproval,
  ui: { confirm: async () => { trustedDuringApproval = false; return true; } },
});
assert.equal(lostTrust.details.status, "project_untrusted");
assert.equal(gitCalls(), gitCallsBeforeApproval + 1, "revoked trust must prevent the second Git probe");
assert.equal(execCalls.filter(({ command }) => command === "fixture-shipcheck").length, priorShipRuns);
const gitCallsBeforeRevalidation = gitCalls();
const lostTrustDuringRevalidation = await byName("kujo_shipcheck").execute("changed-trust-during-revalidation", {}, undefined, undefined, {
  ...approvedCtx,
  isProjectTrusted: () => gitCalls() < gitCallsBeforeRevalidation + 2,
});
assert.equal(lostTrustDuringRevalidation.details.status, "project_untrusted");
assert.equal(execCalls.filter(({ command }) => command === "fixture-shipcheck").length, priorShipRuns);
if (process.platform !== "win32") {
  const first = join(ctx.cwd, "first-workspace");
  const second = join(ctx.cwd, "second-workspace");
  const alias = join(ctx.cwd, "selected-workspace");
  mkdirSync(first);
  mkdirSync(second);
  symlinkSync(first, alias, "dir");
  const moved = await byName("kujo_shipcheck").execute("changed-workspace", { workspace: "selected-workspace" }, undefined, undefined, {
    ...approvedCtx, ui: { confirm: async () => { unlinkSync(alias); symlinkSync(second, alias, "dir"); return true; } },
  });
  assert.equal(moved.details.status, "approval_required");
  assert.equal(execCalls.filter(({ command }) => command === "fixture-shipcheck").length, priorShipRuns);
}
fixtureHead = undefined;
const fixtures: Array<[string, Record<string, unknown>]> = [
  ["kujo_scout", {}],
  ["kujo_scent", { task: "fixture" }],
  ["kujo_review_changes", {}],
  ["kujo_changebucket", {}],
  ["kujo_shipcheck", { confirm: true }],
  ["kujo_mcp_make", { confirm: true }],
  ["kujo_agents_smoke", { confirm: true }],
  ["kujo_rag_query", { question: "fixture" }],
  ["kujo_dispatch_run", { task: "fixture", confirm: true }],
  ["kujo_runledger", { action: "start" }],
];
for (const [name, params] of fixtures) {
  const result = await byName(name).execute("fixture", params, undefined, undefined, approvedCtx);
  assert.equal(result.details.status, "success", `${name} fixture failed`);
  assert.equal(result.details.schemaVersion, "kujo.pi.result.v1", `${name} must return the versioned result contract`);
}
await byName("kujo_dispatch_run").execute("approval-binding", { task: "binding fixture" }, undefined, undefined, approvedCtx);
const dispatchApproval = [...appendedEntries].reverse().find(({ type, data }) => type === "kujo-approval" && data.operation === "dispatch");
const boundDispatchCall = [...execCalls].reverse().find(({ args }) => args[0] === "run" && args[2] === "demo");
assert.equal(boundDispatchCall?.environment?.KUJO_ISOLATED_IMPORTS, "1");
assert.ok(Object.hasOwn(boundDispatchCall?.environment || {}, "KUJO_MODULE_PATH"));
assert.equal(boundDispatchCall?.environment?.KUJO_MODULE_PATH, undefined);
assert.ok(boundDispatchCall?.args.includes("--yes"), "approved Dispatch execution must carry the non-interactive confirmation flag");
assert.equal(dispatchApproval?.data.argumentsDigest, sha256(canonicalJson(boundDispatchCall?.args)), "approval digest must bind the exact executed Dispatch arguments");
const approvalEntry = appendedEntries.find(({ type }) => type === "kujo-approval");
assert.equal(approvalEntry?.data.schemaVersion, "kujo.pi.approval.v1");
assert.match(approvalEntry?.data.argumentsDigest || "", /^[a-f0-9]{64}$/);
assert.equal(approvalEntry?.data.approvalSource, "interactive_ui");
delete process.env.KUJO_RUNLEDGER_BIN;
process.env.KUJO_RUNLEDGER_ENTRY = trustedEntrypoint;
const ledgerEntry = await byName("kujo_runledger").execute("ledger-entry", { action: "start", task: "fixture", confirm: true }, undefined, undefined, ctx);
assert.equal(ledgerEntry.details.status, "success");
assert.deepEqual(execCalls.at(-1)?.args.slice(0, 4), ["run", realpathSync(trustedEntrypoint), "--", "start"]);
process.env.KUJO_RUNLEDGER_BIN = process.execPath;
await byName("kujo_runledger").execute("ledger-binary", { action: "finish", runId: "run-1", confirm: true }, undefined, undefined, ctx);
assert.equal(execCalls.at(-1)?.command, process.execPath);
assert.equal(execCalls.at(-1)?.args[0], "finish");
delete process.env.KUJO_RUNLEDGER_ENTRY;
delete process.env.KUJO_RUNLEDGER_BIN;
const previousReceipts = process.env.KUJO_PI_RECEIPTS;
process.env.KUJO_PI_RECEIPTS = "1";
await byName("kujo_status").execute("receipt", {}, undefined, undefined, ctx);
const receiptEntry = appendedEntries.find(({ type }) => type === "kujo-receipt");
assert.equal(receiptEntry?.data.schemaVersion, "kujo.pi.receipt.v1");
assert.match(receiptEntry?.data.workspaceHash || "", /^[a-f0-9]{64}$/);
assert.equal("workspace" in (receiptEntry?.data || {}), false);
const originalAppendEntry = pi.appendEntry;
pi.appendEntry = (type: string, data: any) => {
  if (type === "kujo-receipt") throw new Error("fixture receipt disk full");
  originalAppendEntry(type, data);
};
try {
  const before = execCalls.length;
  const receiptFailure = await byName("kujo_status").execute("receipt-failure", {}, undefined, undefined, ctx);
  assert.equal(receiptFailure.details.ok, true, "receipt persistence must not change completed command outcome");
  assert.equal(receiptFailure.details.status, "success");
  assert.match(receiptFailure.details.receiptWarning, /disk full/);
  assert.match(receiptFailure.details.operationId, /^op_/);
  assert.equal(execCalls.length - before, 2, "only revision and one target command; never retry for a receipt");
} finally { pi.appendEntry = originalAppendEntry; }
const wideArtifacts = join(ctx.cwd, "wide-artifacts");
mkdirSync(wideArtifacts);
for (let index = 0; index < 4096; index++) mkdirSync(join(wideArtifacts, String(index)));
const partialReceipt = await byName("kujo_mcp_make").execute("artifact-limit", { artifacts: "wide-artifacts", confirm: true }, undefined, undefined, ctx);
assert.equal(partialReceipt.details.status, "success");
assert.match(partialReceipt.details.receiptWarning, /traversal exceeds/);
const partialReceiptEntry = appendedEntries.at(-1);
assert.equal(partialReceiptEntry?.type, "kujo-receipt");
assert.equal(partialReceiptEntry?.data.artifactDigest, null);
assert.match(partialReceiptEntry?.data.artifactDigestError, /traversal exceeds/);
if (previousReceipts === undefined) delete process.env.KUJO_PI_RECEIPTS;
else process.env.KUJO_PI_RECEIPTS = previousReceipts;
const dispatchCall = execCalls.find(({ args }) => args[0] === "run" && args[2] === "demo");
assert.deepEqual(dispatchCall?.args.slice(0, 3), ["run", realpathSync(trustedEntrypoint), "demo"], "Dispatch must use its configured command surface, not a workspace fallback");
const previousFetch = globalThis.fetch;
let watchdogFetchOptions: RequestInit | undefined;
let watchdogFetchUrl = "";
process.env.KUJO_WATCHDOG_URL = "http://127.0.0.1:4318";
process.env.KUJO_WATCHDOG_TOKEN = "fixture-token";
process.env.KUJO_WATCHDOG_AUDIENCE = "fixture-audience";
globalThis.fetch = async (input, init) => {
  watchdogFetchUrl = String(input);
  watchdogFetchOptions = init;
  return { ok: true, status: 200, text: async () => "ok" } as Response;
};
const watchdog = await byName("kujo_watchdog").execute("health", {}, undefined, undefined, ctx);
assert.equal(watchdog.details.status, "success");
assert.equal(watchdogFetchUrl, "http://127.0.0.1:4318/healthz");
assert.equal(watchdogFetchOptions?.redirect, "error", "Watchdog requests must not follow redirects");
assert.equal((watchdogFetchOptions?.headers as Record<string, string>).authorization, "Bearer fixture-token");
assert.equal((watchdogFetchOptions?.headers as Record<string, string>)["x-kujo-audience"], "fixture-audience");
globalThis.fetch = async () => new Response(JSON.stringify({ message: "fixture-token" }));
const echoed = await byName("kujo_watchdog").execute("credential-echo", {}, undefined, undefined, ctx);
assert.equal(echoed.details.ok, false);
assert.doesNotMatch(JSON.stringify(echoed), /fixture-token/);
assert.match(echoed.details.message, /credential; response withheld/);
globalThis.fetch = async () => new Response("fixture-body-".repeat(1000));
const oversizedAuthenticated = await byName("kujo_watchdog").execute("bounded-health", {}, undefined, undefined, ctx);
assert.equal(oversizedAuthenticated.details.ok, false);
assert.match(oversizedAuthenticated.details.message, /safe inspection limit/);
assert.doesNotMatch(JSON.stringify(oversizedAuthenticated), /fixture-body/);
process.env.KUJO_ABILITY_GATEWAY_URL = "http://127.0.0.1:4318";
const approvalsBeforeInvalidPath = appendedEntries.filter(({ type }) => type === "kujo-approval").length;
globalThis.fetch = async () => assert.fail("an invalid Ability path must never be sent");
const invalidPath = await byName("kujo_ability_call").execute("invalid-path", { executionPath: "/healthz", input: {}, confirm: true }, undefined, undefined, ctx);
assert.equal(invalidPath.details.status, "invalid_input");
assert.equal(appendedEntries.filter(({ type }) => type === "kujo-approval").length, approvalsBeforeInvalidPath);
process.env.KUJO_ABILITY_GATEWAY_TOKEN = "fixture-token";
globalThis.fetch = async () => new Response(String.raw`{"value":"\u0066ixture-token"}`);
const unsafeDiscovery = await byName("kujo_ability_list").execute("credential-echo", {}, undefined, undefined, ctx);
assert.equal(unsafeDiscovery.details.ok, false);
assert.match(unsafeDiscovery.details.message, /credential; response withheld/);
assert.doesNotMatch(JSON.stringify(unsafeDiscovery), /fixture-token/);
delete process.env.KUJO_ABILITY_GATEWAY_TOKEN;
for (const body of ["{not-json", '"' + "x".repeat(12000) + '"']) {
  globalThis.fetch = async () => new Response(body);
  const invalidDiscovery = await byName("kujo_ability_list").execute("invalid-discovery", {}, undefined, undefined, ctx);
  assert.equal(invalidDiscovery.details.ok, false);
  assert.equal(invalidDiscovery.details.status, "invalid_response");
  const invalidExecution = await byName("kujo_ability_call").execute("invalid-execution", { executionPath: "/v1/abilities/test/test/run", input: {}, confirm: true }, undefined, undefined, ctx);
  assert.equal(invalidExecution.details.ok, false);
  assert.equal(invalidExecution.details.status, "invalid_response");
}
globalThis.fetch = async () => new Response('{"tools":[]}');
assert.equal((await byName("kujo_ability_list").execute("valid-discovery", {}, undefined, undefined, ctx)).details.status, "success");
process.env.KUJO_PI_RECEIPTS = "1";
let failedRequests = 0;
globalThis.fetch = async () => { failedRequests++; throw new Error("fixture connection lost"); };
const failedAbility = await byName("kujo_ability_call").execute("failed-ability", { executionPath: "/v1/abilities/test/test/run", input: {}, confirm: true }, undefined, undefined, ctx);
assert.equal(failedRequests, 1, "approved POSTs must not be automatically retried");
const failedApproval = appendedEntries.filter(({ type }) => type === "kujo-approval").at(-1);
const failedReceipt = appendedEntries.filter(({ type }) => type === "kujo-receipt").at(-1);
assert.equal(failedAbility.details.operationId, failedApproval?.data.operationId);
assert.equal(failedReceipt?.data.operationId, failedApproval?.data.operationId);
assert.equal(failedReceipt?.data.ok, false);
if (previousReceipts === undefined) delete process.env.KUJO_PI_RECEIPTS;
else process.env.KUJO_PI_RECEIPTS = previousReceipts;
delete process.env.KUJO_ABILITY_GATEWAY_URL;
globalThis.fetch = previousFetch;
delete process.env.KUJO_WATCHDOG_URL;
delete process.env.KUJO_WATCHDOG_TOKEN;
delete process.env.KUJO_WATCHDOG_AUDIENCE;
for (const variable of ["KUJO_SCOUT_ENTRY", "KUJO_SCENT_ENTRY", "KUJO_MCP_ENTRY", "KUJO_AGENTS_SMOKE_ENTRY", "KUJO_RAG_ENTRY", "KUJO_DISPATCH_ENTRY"]) {
  delete process.env[variable];
}
const alreadyAborted = new AbortController();
alreadyAborted.abort();
const cancelledBeforeSpawn: any = await runStreamingCommand(join(ctx.cwd, "nonexistent-command"), [], ctx.cwd, alreadyAborted.signal, 5_000, () => {});
assert.equal(cancelledBeforeSpawn.status, "cancelled", "pre-cancelled commands must not even attempt spawn");
const cancelledTool = await byName("kujo_status").execute("pre-cancelled", {}, alreadyAborted.signal, undefined, ctx);
assert.equal(cancelledTool.details.status, "cancelled");
const stdinResult: any = await runStreamingCommand(process.execPath, ["-e", "process.stdin.resume();process.stdin.on('end',()=>console.log('eof'))"], ctx.cwd, undefined, 5_000, () => {});
assert.ok(Number.isFinite(stdinResult.durationMs) && stdinResult.durationMs >= 0);
assert.equal(stdinResult.status, "success", "noninteractive command stdin must reach EOF");
assert.equal(stdinResult.output, "eof");
const serviceCredentials = ["KUJO_WATCHDOG_TOKEN", "KUJO_ABILITY_GATEWAY_TOKEN", "KUJO_LEASH_TOKEN"];
const isolatedChild: any = await runStreamingCommand(process.execPath, ["-e", `console.log(JSON.stringify(${JSON.stringify(serviceCredentials)}.map(key => key in process.env)))`], ctx.cwd, undefined, 5_000, () => {}, Object.fromEntries(serviceCredentials.map(key => [key, "fixture"])));
assert.equal(isolatedChild.output, "[false,false,false]");
const overflow: any = await runStreamingCommand(process.execPath, ["-e", "process.stdout.write('x'.repeat(12001))"], ctx.cwd, undefined, 5_000, () => {});
assert.equal(overflow.output, "x".repeat(12000) + "\n\n[output truncated at 12000 characters]");
const whitespaceOverflow: any = await runStreamingCommand(process.execPath, ["-e", "process.stdout.write('x'.repeat(12000)+' '+ 'y'.repeat(100))"], ctx.cwd, undefined, 5_000, () => {});
assert.match(whitespaceOverflow.output, /output truncated/);
const unicode: any = await runStreamingCommand(process.execPath, ["-e", "const b=Buffer.from('é😀');function send(i){if(i<b.length)process.stdout.write(b.subarray(i,i+1),()=>setImmediate(()=>send(i+1)));}send(0)"], ctx.cwd, undefined, 5_000, () => {});
assert.equal(unicode.output, "é😀", "UTF-8 must survive subprocess chunk boundaries");
const controller = new AbortController();
const cancellation = runStreamingCommand(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], ctx.cwd, controller.signal, 5_000, () => {});
setTimeout(() => controller.abort(), 25);
const cancelled = await cancellation;
assert.equal(cancelled.status, "cancelled");
if (process.platform !== "win32") {
  const marker = join(ctx.cwd, "descendant-finished");
  const ownChild = `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "fixture"), 600)`;
  const leader = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(ownChild)}], { stdio: "ignore" }).unref();`;
  assert.equal((await runStreamingCommand(process.execPath, ["-e", leader], ctx.cwd, undefined, 5000, () => {})).status, "success");
  await delay(825);
  assert.equal(existsSync(marker), false, "owned descendants must stop when their command finishes");
}
console.log("extension contract validation passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
