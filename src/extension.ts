import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { Type } from "typebox";
import { delimiter, dirname, join } from "node:path";
import { createSetupPlan, setupSummary, setupHome, managedRuntime } from "./setup.mjs";
import { applySetupPlan } from "./setup-install.mjs";
import { CAPABILITIES, CAPABILITY_PACKS, OPTIONAL_TOOLS, capabilityByTool, capabilitySummaries, expandCapabilitySelection } from "./capabilities.mjs";
import { boundedJson, boundedResponse, commandResult, configuredEntrypoint, errorResult, fetchWithRetry, meetsMinimumVersion, requestSignal, sameOriginUrl, truncateOutput, versionFromOutput, workspacePath } from "./core.mjs";
import { APPROVAL_SCHEMA_VERSION, RECEIPT_SCHEMA_VERSION, createOperationDescriptor, digestArtifacts, versionedResult, workspaceDigest } from "./contracts.mjs";
import { findExecutable, inspectIntegrations, integrationById } from "./registry.mjs";
import { presentResult } from "./presentation.mjs";
import { operationArguments, operationContract } from "./operations.mjs";
import { PiTelemetryBridge } from "./telemetry.mjs";
import { childEnvironment, terminateProcessTree } from "./process.mjs";
import { fetchService } from "./service-http.mjs";

function exec(runner: typeof runStreamingCommand, command: string, args: string[], cwd: string, signal?: AbortSignal, timeout = 120_000, onUpdate?: (result: any) => void, environment?: NodeJS.ProcessEnv) {
  const update = (result: any) => {
    try { onUpdate?.(result); }
    catch { onUpdate = undefined; } // The completed tool result remains authoritative if the UI closes.
  };
  if (signal?.aborted) return Promise.resolve(commandResult({ stdout: "", stderr: "", code: null, killed: true, cancelled: true }, command));
  update(toolResult({ ok: true, status: "running", label: command }));
  return runner(command, args, cwd, signal, timeout, update, environment);
}

export function runStreamingCommand(command: string, args: string[], cwd: string, signal: AbortSignal | undefined, timeout: number, onUpdate: (result: any) => void, environment?: NodeJS.ProcessEnv) {
  return new Promise<ReturnType<typeof commandResult> | ReturnType<typeof errorResult> & { label: string }>((resolve) => {
    if (signal?.aborted) {
      const result = commandResult({ stdout: "", stderr: "", code: null, killed: true, cancelled: true }, command);
      onUpdate(toolResult(result));
      resolve(result);
      return;
    }
    const started = Date.now();
    const maxChars = 12_000;
    let stdout = "";
    let stderr = "";
    let killed = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let lastUpdate = 0;
    const env = childEnvironment(environment);
    const child = spawn(command, args, { cwd, env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    const publish = () => {
      const now = Date.now();
      if (now - lastUpdate < 200) return;
      lastUpdate = now;
      onUpdate(toolResult({ ok: true, status: "running", label: command, output: `${stdout}${stderr ? `\n${stderr}` : ""}`.slice(0, maxChars) }));
    };
    const finish = (result: any) => {
      if (settled) return;
      settled = true;
      result.durationMs = Date.now() - started;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      onUpdate(toolResult(result));
      resolve(result);
    };
    const terminate = (reason: "timeout" | "cancelled") => {
      if (settled || killed) return;
      killed = true;
      timedOut = reason === "timeout";
      cancelled = reason === "cancelled";
      terminateProcessTree(child, "SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const cancel = () => terminate("cancelled");
    const timer = setTimeout(() => terminate("timeout"), timeout);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length <= maxChars) { stdout += chunk.slice(0, maxChars + 1 - stdout.length); publish(); }
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length <= maxChars) { stderr += chunk.slice(0, maxChars + 1 - stderr.length); publish(); }
    });
    child.on("error", (error) => finish({ label: command, ...errorResult(error) }));
    if (process.platform !== "win32") child.once("exit", () => terminateProcessTree(child, "SIGKILL"));
    child.on("close", (code) => finish(commandResult({ stdout, stderr, code, killed, timedOut, cancelled }, command)));
  });
}

function text(value: unknown) {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function toolResult(value: unknown, operationId: string | null = null) {
  const details = versionedResult(value, operationId);
  return { content: [{ type: "text" as const, text: text(details) }], details };
}

function renderResult(result: any, options: any, theme: any) {
  const view = presentResult(result.details || {});
  if (!options.expanded) return new Text(theme.fg(view.tone, view.summary), 0, 0);
  return new Text(`${theme.fg(view.tone, view.summary)}\n${theme.fg("toolOutput", view.output)}`, 0, 0);
}

function recordReceipt(pi: ExtensionAPI, operation: string, workspace: string, result: any, descriptor?: any) {
  if (process.env.KUJO_PI_RECEIPTS !== "1") return;
  let artifactDigest = null;
  let artifactDigestError: string | null = null;
  try { artifactDigest = digestArtifacts(descriptor?.outputRoot); }
  catch (error) {
    artifactDigestError = truncateOutput(String(error), 1_000);
    result.receiptWarning = `Artifact digest unavailable: ${artifactDigestError}`;
  }
  try {
    pi.appendEntry("kujo-receipt", {
      schemaVersion: RECEIPT_SCHEMA_VERSION,
      operationId: descriptor?.operationId || `op_${randomUUID()}`,
      operation,
      workspaceHash: workspaceDigest(workspace),
      ok: result.ok,
      status: result.status,
      code: result.code ?? null,
      durationMs: result.durationMs ?? null,
      revision: descriptor?.revision ?? null,
      argumentsDigest: descriptor?.argumentsDigest ?? null,
      artifactDigest,
      ...(artifactDigestError ? { artifactDigestError } : {}),
      recordedAt: new Date().toISOString(),
    });
  } catch (error) {
    const message = `Receipt persistence failed: ${truncateOutput(String(error), 1_000)}`;
    result.receiptWarning = result.receiptWarning ? `${result.receiptWarning}; ${message}` : message;
  }
}

async function approve(pi: ExtensionAPI, ctx: any, title: string, descriptor: any, requested: boolean) {
  const message = [
    `Operation: ${descriptor.operation}`,
    `Command: ${descriptor.command}`,
    `Entrypoint: ${descriptor.entrypoint || "none"}`,
    `Workspace: ${descriptor.workspace}`,
    `Revision: ${descriptor.revision || "unversioned"}`,
    `Arguments digest: ${descriptor.argumentsDigest}`,
    `Payload digest: ${descriptor.payloadDigest}`,
    `Output: ${descriptor.outputRoot || "none"}`,
  ].join("\n");
  const approved = ctx.hasUI ? await ctx.ui.confirm(title, message) : requested;
  if (approved) {
    pi.appendEntry("kujo-approval", {
      ...descriptor,
      schemaVersion: APPROVAL_SCHEMA_VERSION,
      approvalSource: ctx.hasUI ? "interactive_ui" : "trusted_headless_confirm",
      approvedAt: new Date().toISOString(),
    });
  }
  return approved;
}

function trustFailure(ctx: any) {
  if (ctx.isProjectTrusted?.() === true) return null;
  return toolResult({
    ok: false,
    status: "project_untrusted",
    message: "Trust this project in Pi before running Kujo tools.",
  });
}

const shortText = (description: string) => Type.String({ minLength: 1, maxLength: 256, description });
const taskText = (description: string) => Type.String({ minLength: 1, maxLength: 8_192, description });
const workspaceText = Type.String({ maxLength: 1_024, description: "Workspace subdirectory relative to Pi's current project" });
const optionalWorkspacePath = (description: string) => Type.Optional(Type.String({ minLength: 1, maxLength: 1_024, description }));
const abilityExecutionPath = /^\/v1\/abilities\/[a-z0-9-]+\/[a-z0-9-]+\/run$/;

function configuredCommand(name: string, fallback: string) {
  return process.env[name] || fallback;
}

function withWorkspace(parameters: any) {
  return Type.Intersect([Type.Object({ workspace: Type.Optional(workspaceText) }), parameters]);
}

function serviceHeaders(prefix: string) {
  const headers: Record<string, string> = { accept: "application/json" };
  const token = process.env[`${prefix}_TOKEN`];
  const audience = process.env[`${prefix}_AUDIENCE`];
  if (token) headers.authorization = `Bearer ${token}`;
  if (audience) headers["x-kujo-audience"] = audience;
  return headers;
}

async function serviceBody(response: Response, headers: Record<string, string>) {
  const credential = headers.authorization?.slice("Bearer ".length);
  const raw = await boundedResponse(response, 12_000, Boolean(credential));
  if (credential) {
    const escaped = JSON.stringify(credential).slice(1, -1);
    let decoded: unknown;
    try { decoded = JSON.parse(raw); } catch { /* Inspect plain text below. */ }
    const normalized = decoded === undefined ? undefined : JSON.stringify(decoded);
    if (raw.includes(credential) || raw.includes(escaped) || normalized?.includes(escaped)) {
      throw Error("Service echoed its credential; response withheld");
    }
  }
  return raw;
}

async function abilityResponse(response: Response, headers: Record<string, string>) {
  const raw = await serviceBody(response, headers);
  try { return { valid: true, body: JSON.parse(raw) }; }
  catch { return { valid: false, body: { ok: false, status: "invalid_response", message: "Ability gateway returned non-JSON" } }; }
}

function integrationTarget(registry: ReturnType<typeof inspectIntegrations> | null, id: string) {
  const integration = registry ? integrationById(registry, id) : null;
  if (!integration?.available) return null;
  if (integration.binaryPath) return { mode: "binary", path: integration.binaryPath };
  if (integration.entrypointPath) return { mode: "entrypoint", path: integration.entrypointPath };
  return null;
}

export function commandFor(operation: string, params: any, cwd: string, registry: ReturnType<typeof inspectIntegrations> | null): [string, string[], NodeJS.ProcessEnv?] {
  const entry = (name: string) => process.env[name];
  const requiredEntry = (name: string) => configuredEntrypoint(entry(name), name);
  const privateRuntime = managedRuntime(setupHome());
  const kujo = entry("KUJO_BIN") || (existsSync(privateRuntime) ? privateRuntime : findExecutable("kujo") || "kujo");
  const isolatedEnvironment = { KUJO_MODULE_PATH: undefined, KUJO_ISOLATED_IMPORTS: "1", KUJO_SCRIPT_ARGS_JSON: undefined, KUJO_SCRIPT_ARGS: undefined };
  const entryEnvironment = (entrypoint: string) => {
    let directory = dirname(entrypoint);
    while (directory !== dirname(directory)) {
      if (existsSync(join(directory, "kennel.toml"))) {
        if (directory.includes(delimiter)) throw Error("Integration module root cannot contain the path-list separator");
        return { ...isolatedEnvironment, KUJO_MODULE_PATH: directory };
      }
      directory = dirname(directory);
    }
    return isolatedEnvironment;
  };
  const resolved = (id: string, binaryEnv: string, entryEnv: string, binaryArgs: string[], entryArgs: string[]) => {
    const overrideBinary = entry(binaryEnv);
    if (overrideBinary) return [overrideBinary, binaryArgs, isolatedEnvironment] as [string, string[], NodeJS.ProcessEnv];
    if (entry(entryEnv)) {
      const entrypoint = requiredEntry(entryEnv);
      return [kujo, ["run", entrypoint, ...entryArgs], entryEnvironment(entrypoint)] as [string, string[], NodeJS.ProcessEnv];
    }
    const managed = registry ? integrationById(registry, id) : null;
    if (managed?.source === "kennel" && managed.available) {
      return [kujo, ["run", managed.entrypointPath, "--interpreter", "--isolated-imports", "--", ...binaryArgs], { ...(id === "dispatch" ? { DISPATCH_ROOT: dirname(managed.entrypointPath) } : {}), ...isolatedEnvironment, KUJO_MODULE_PATH: managed.modulePaths.join(delimiter), KUJO_BIN: kujo }] as [string, string[], NodeJS.ProcessEnv];
    }
    const target = integrationTarget(registry, id);
    if (target?.mode === "binary") return [target.path, binaryArgs, isolatedEnvironment] as [string, string[], NodeJS.ProcessEnv];
    if (target?.mode === "entrypoint") return [kujo, ["run", target.path, ...entryArgs], {
      ...isolatedEnvironment, KUJO_MODULE_PATH: managed?.modulePaths?.join(delimiter),
    }] as [string, string[], NodeJS.ProcessEnv];
    throw new Error(`No verified ${id} integration found; set ${binaryEnv}, ${entryEnv}, or KUJO_ECOSYSTEM_ROOT`);
  };
  switch (operation) {
    case "status": return [kujo, ["--version"]];
    case "check": return [kujo, ["check", workspacePath(cwd, params.file)]];
    default: {
      const contract = operationContract(operation);
      if (!contract) throw new Error(`Unsupported Kujo operation: ${operation}`);
      const args = operationArguments(operation, params, cwd);
      return resolved(contract.integration, contract.binaryEnvironment, contract.entrypointEnvironment, args.binary, args.entrypoint);
    }
  }
}

function outputRootFor(operation: string, params: any, cwd: string) {
  if (operation === "dispatch") return workspacePath(cwd, params.output || ".kujo/pi/dispatch", true);
  if (operation === "mcp") return workspacePath(cwd, params.artifacts || ".kujo/pi/mcp", true);
  return null;
}

async function workspaceRevision(runner: typeof runStreamingCommand, cwd: string, signal?: AbortSignal) {
  try {
    const result = await runner("git", ["rev-parse", "HEAD"], cwd, signal, 5_000, () => {});
    return result.ok && "output" in result && /^[a-f0-9]{40,64}$/i.test(result.output) ? result.output : null;
  } catch {
    return null;
  }
}

export default function kujoPi(pi: ExtensionAPI) {
  registerKujoPi(pi, runStreamingCommand);
}

export function registerKujoPi(pi: ExtensionAPI, runner: typeof runStreamingCommand, serviceFetch = fetchService) {
  const telemetry = new PiTelemetryBridge();
  let registry: ReturnType<typeof inspectIntegrations> | null = null;
  let registryError: string | null = null;
  const refreshRegistry = (onlyId?: string) => {
    try {
      const inspected = inspectIntegrations(process.env, onlyId);
      if (onlyId) return inspected;
      registry = inspected;
      registryError = null;
    } catch (error) {
      if (onlyId) return null;
      registry = null;
      registryError = String(error);
    }
    return registry;
  };
  refreshRegistry();
  const allTools = CAPABILITIES.map(({ tool }) => tool);
  const stateType = "kujo-tools-state";
  const persistActiveTools = () => {
    pi.appendEntry(stateType, {
      schemaVersion: "kujo.pi.tools-state.v1",
      active: pi.getActiveTools().filter((name) => OPTIONAL_TOOLS.includes(name)),
    });
  };
  const restoreActiveTools = (ctx: any) => {
    const entries = ctx.sessionManager?.getBranch?.() || [];
    const saved = [...entries].reverse().find((entry: any) => entry.type === "custom" && entry.customType === stateType);
    const restored = Array.isArray(saved?.data?.active)
      ? saved.data.active.filter((name: unknown) => typeof name === "string" && OPTIONAL_TOOLS.includes(name))
      : [];
    const nonOptional = pi.getActiveTools().filter((name) => !OPTIONAL_TOOLS.includes(name));
    pi.setActiveTools([...new Set([...nonOptional, ...restored])]);
  };
  const promptHints = (name: string) => {
    const capability = capabilityByTool(name);
    return capability ? {
      promptSnippet: capability.prompt,
      promptGuidelines: [
        `${capability.label}: ${capability.sideEffect}.`,
        capability.approval ? "Obtain explicit user approval before execution." : "Use only when it directly supports the user's request.",
      ],
    } : {};
  };

  pi.registerCommand("kujo", {
    description: "List, enable, or disable Kujo capabilities",
    getArgumentCompletions: (prefix) => {
      const options = [
        ["list", "List every capability"], ["packs", "List task-oriented packs"], ["active", "Show active tools"],
        ["setup", "Check readiness and preview installation"], ["demo", "Read-only change-footprint demo"], ["enable", "Enable a tool or pack"], ["disable", "Disable a tool or pack"],
        ["init", "Create the local .kujo/pi directory"],
      ];
      const [action, partial = ""] = prefix.split(/\s+/, 2);
      if (action === "enable" || action === "disable") {
        return [...CAPABILITY_PACKS.map(({ id, description }) => ({ value: `${action} ${id}`, label: id, description })),
          ...CAPABILITIES.map(({ tool, prompt }) => ({ value: `${action} ${tool}`, label: tool, description: prompt }))]
          .filter(({ label }) => label.startsWith(partial));
      }
      return options.filter(([value]) => value.startsWith(prefix)).map(([value, description]) => ({ value, label: value, description }));
    },
    handler: async (args, ctx) => {
      const requested = args.trim();
      if (!requested) {
        ctx.ui.notify("Kujo is ready. Use /kujo setup, /kujo packs, or /kujo enable <pack>.", "info");
        return;
      }
      const [action, ...names] = requested.split(/\s+/);
      if (action === "list") {
        ctx.ui.notify(CAPABILITIES.map(({ tool, pack, defaultActive }) => `${tool} [${pack}; ${defaultActive ? "active" : "opt-in"}]`).join("\n"), "info");
        return;
      }
      if (action === "packs") {
        ctx.ui.notify(CAPABILITY_PACKS.map(({ id, description, tools }) => `${id}: ${description} (${tools.join(", ")})`).join("\n"), "info");
        return;
      }
      if (action === "setup") {
        try {
          refreshRegistry();
          if (!registry) throw new Error(registryError || "Signed registry unavailable");
          const subcommand = names[0] || "summary";
          const pack = ["plan", "install"].includes(subcommand) ? names[1] || "understand" : subcommand === "summary" ? "understand" : subcommand;
          const plan = createSetupPlan(registry, pack);
          if (subcommand === "plan") {
            ctx.ui.notify(JSON.stringify(plan, null, 2), "info");
          } else if (subcommand === "install") {
            if (ctx.isProjectTrusted?.() !== true) throw new Error("Trust this project before installing a toolchain");
            if (!ctx.hasUI) throw new Error("Headless install requires kujo-pi-setup apply PACK --approve-plan DIGEST after a separate plan preview");
            if (!plan.steps.length) throw new Error(plan.note);
            const approved = await ctx.ui.confirm("Install Kujo tools?", JSON.stringify(plan, null, 2));
            if (!approved) { ctx.ui.notify("Setup cancelled; no changes made.", "info"); return; }
            if (ctx.isProjectTrusted?.() !== true) throw new Error("Project trust changed during setup approval");
            // Recompute after the approval UI in case the registry or environment changed.
            const current = createSetupPlan(refreshRegistry(), pack);
            await applySetupPlan(current, plan.digest, message => ctx.ui.notify(message, "info"));
            refreshRegistry();
            const missing = current.packages.filter((p: any) => !registry?.integrations.find((e: any) => e.id === p.id)?.available);
            if (missing.length) throw new Error(`Installed but not ready: ${missing.map((p: any) => p.id).join(", ")}. Run /kujo setup for diagnostics.`);
            ctx.ui.notify(setupSummary(registry, current), "info");
          } else ctx.ui.notify(setupSummary(registry, plan), "info");
        } catch (error) { ctx.ui.notify(`Kujo setup: ${String(error)}`, "error"); }
        return;
      }
      if (action === "demo") {
        if (ctx.isProjectTrusted?.() !== true) { ctx.ui.notify("Trust this project before running the read-only demo.", "warning"); return; }
        try {
          const [command, args, environment] = commandFor("changebucket", {}, ctx.cwd, refreshRegistry("changebucket"));
          const result: any = await exec(runner, command, args, ctx.cwd, undefined, 120_000, undefined, environment);
          ctx.ui.notify(`Kujo demo: ${result.status}\n${result.output || result.message || ""}`, result.ok ? "info" : "error");
        } catch (error) { ctx.ui.notify(`Kujo demo: ${String(error)}. Run /kujo setup review.`, "error"); }
        return;
      }
      if (action === "active") {
        ctx.ui.notify(`Active Kujo tools: ${pi.getActiveTools().filter((name) => allTools.includes(name)).join(", ") || "none"}`, "info");
        return;
      }
      if (action === "init") {
        if (ctx.isProjectTrusted?.() !== true) {
          ctx.ui.notify("Trust this project in Pi before creating Kujo project files.", "warning");
          return;
        }
        const target = workspacePath(ctx.cwd, ".kujo/pi");
        const readme = workspacePath(ctx.cwd, ".kujo/pi/README.md");
        if (existsSync(readme)) {
          ctx.ui.notify("Kujo project setup already exists; no files were changed.", "info");
          return;
        }
        mkdirSync(target, { recursive: true });
        writeFileSync(readme, "# Kujo Pi project data\n\nThis directory is managed by explicitly enabled Kujo Pi integrations.\n", { flag: "wx" });
        ctx.ui.notify("Initialized .kujo/pi without overwriting existing files.", "info");
        return;
      }
      if (action === "enable" || action === "disable") {
        if (action === "enable" && ctx.isProjectTrusted?.() !== true) {
          ctx.ui.notify("Trust this project in Pi before enabling optional Kujo tools.", "warning");
          return;
        }
        const { tools: selected, packs, unknown } = expandCapabilitySelection(names);
        const active = new Set(pi.getActiveTools());
        for (const name of selected) action === "enable" ? active.add(name) : active.delete(name);
        pi.setActiveTools([...active]);
        persistActiveTools();
        const packText = packs.length ? ` pack${packs.length === 1 ? "" : "s"} ${packs.join(", ")};` : "";
        ctx.ui.notify(`${action}d${packText} ${selected.join(", ") || "no tools"}${unknown.length ? `; unknown: ${unknown.join(", ")}` : ""}`, "info");
        return;
      }
      ctx.ui.notify("Usage: /kujo setup | /kujo packs | /kujo list | /kujo active | /kujo enable <tool|pack> | /kujo disable <tool|pack> | /kujo init", "warning");
    },
  });

  pi.registerTool({
    name: "kujo_tools", label: "Kujo tools",
    description: "List Kujo Pi capabilities and enable optional integrations for this session.",
    promptSnippet: "Discover Kujo capabilities and enable a task-oriented pack when the user asks for it.",
    promptGuidelines: ["Keep optional Kujo tools inactive until they directly support the user's request."],
    parameters: Type.Object({ enable: Type.Optional(Type.Array(shortText("Registered Kujo tool name or capability pack"), { maxItems: 32, uniqueItems: true })) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const all = allTools;
      const { tools: enabled, packs, unknown } = expandCapabilitySelection(params.enable || []);
      if (enabled.some((name: string) => OPTIONAL_TOOLS.includes(name)) && ctx.isProjectTrusted?.() !== true) {
        return toolResult({ ok: false, status: "project_untrusted", available: all, active: pi.getActiveTools(), enabled: [], optional: OPTIONAL_TOOLS, unknown, message: "Trust this project in Pi before enabling optional Kujo tools." });
      }
      if (enabled.length) {
        pi.setActiveTools([...new Set([...pi.getActiveTools(), ...enabled])]);
        persistActiveTools();
      }
      return toolResult({ capabilities: capabilitySummaries(), packs: CAPABILITY_PACKS, available: all, active: pi.getActiveTools(), enabled, enabledPacks: packs, optional: OPTIONAL_TOOLS, unknown, note: "Optional tools are inactive until explicitly enabled." });
    },
  });

  const registerKujoCliTool = (name: string, label: string, description: string, parameters: any, operation: string, requiresApproval = false) => {
    pi.registerTool({
      name, label, description, parameters, ...promptHints(name),
      renderResult,
      async execute(_id, params: any, signal, onUpdate, ctx) {
        try {
          const trustError = trustFailure(ctx);
          if (trustError) return trustError;
          if (signal?.aborted) return toolResult({ ok: false, status: "cancelled" });
          const selected = () => workspacePath(ctx.cwd, params.workspace || ".", requiresApproval);
          const cwd = selected();
          const inputs = { ...params, confirm: params.confirm === true };
          const integration = operationContract(operation)?.integration;
          const prepare = () => {
            const [command, args, environment] = commandFor(operation, inputs, cwd, integration ? refreshRegistry(integration) : null);
            return { command: findExecutable(command) || command, args, environment };
          };
          const prepared = prepare();
          const { command, args, environment } = prepared;
          const descriptor = createOperationDescriptor({
            operation,
            command,
            args,
            workspace: cwd,
            revision: await workspaceRevision(runner, cwd, signal),
            entrypoint: args[0] === "run" && args[1] ? args[1] : null,
            outputRoot: outputRootFor(operation, params, cwd),
            payload: params,
          });
          const approved = requiresApproval && await approve(pi, ctx, `${label} approval`, descriptor, params.confirm === true);
          if (requiresApproval && !approved) {
            return toolResult({ ok: false, status: "approval_required", message: "No approval was granted." }, descriptor.operationId);
          }
          const trustAfterApproval = trustFailure(ctx);
          if (trustAfterApproval) return trustAfterApproval;
          if (approved && (await workspaceRevision(runner, cwd, signal) !== descriptor.revision ||
              selected() !== cwd ||
              outputRootFor(operation, inputs, cwd) !== descriptor.outputRoot ||
              JSON.stringify(prepare()) !== JSON.stringify(prepared))) {
            return toolResult({ ok: false, status: "approval_required", message: "Execution changed after approval. Review a fresh request." }, descriptor.operationId);
          }
          const trustChanged = trustFailure(ctx);
          if (trustChanged) return trustChanged;
          const result = await exec(runner, command, args, cwd, signal, 120_000, onUpdate, environment);
          recordReceipt(pi, operation, cwd, result, descriptor);
          return toolResult(result, descriptor.operationId);
        } catch (error) {
          return toolResult({ ok: false, status: "configuration_error", message: String(error) });
        }
      },
    });
  };

  pi.registerTool({
    name: "kujo_doctor", label: "Kujo doctor", description: "Inspect Kujo Pi configuration and local tool availability without running project workflows.", ...promptHints("kujo_doctor"),
    parameters: withWorkspace(Type.Object({})),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const trustError = trustFailure(ctx);
      if (trustError) return trustError;
      let workspace: string;
      try { workspace = workspacePath(ctx.cwd, params.workspace || "."); }
      catch (error) { return toolResult({ ok: false, status: "configuration_error", message: String(error) }); }
      const registry = refreshRegistry();
      const binaries = {
        kujo: process.env.KUJO_BIN || (existsSync(managedRuntime(setupHome())) ? managedRuntime(setupHome()) : "kujo"),
        patchbrief: configuredCommand("KUJO_PATCHBRIEF_BIN", "patchbrief"),
        changebucket: configuredCommand("KUJO_CHANGEBUCKET_BIN", "changebucket"),
        shipcheck: configuredCommand("KUJO_SHIPCHECK_BIN", "shipcheck"),
        runledger: configuredCommand("KUJO_RUNLEDGER_BIN", "runledger"),
      };
      const availability = Object.fromEntries(await Promise.all(Object.entries(binaries).map(async ([name, binary]) => [
        name, name !== "kujo" && integrationTarget(registry, name)
          ? { command: integrationTarget(registry, name)?.path, ok: true, status: "success", label: integrationTarget(registry, name)?.path, output: "Local integration available; see registry details for source and checksum verification." }
          : { command: binary, ...(await exec(runner, binary, ["--version"], workspace, signal, 10_000) as any) },
      ]))) as Record<string, unknown>;
      const kujoResult: any = availability.kujo;
      const actualVersion = versionFromOutput(kujoResult.output || "");
      const minimumText = process.env.KUJO_PI_MIN_KUJO_VERSION || registry?.installation?.runtimeVersion;
      const minimumVersion = minimumText ? versionFromOutput(minimumText) : null;
      const minimumSatisfied = meetsMinimumVersion(actualVersion, minimumVersion);
      const servicePolicy = (name: string, base: string | undefined, healthPath: string, needsToken = false) => {
        if (!base) return { configured: false, status: "not_configured", remediation: null };
        if (needsToken && !process.env[`${name}_TOKEN`]) return { configured: true, status: "missing_token", remediation: `Set ${name}_TOKEN from the host secret manager.` };
        try {
          sameOriginUrl(base, healthPath);
          return { configured: true, status: "policy_ready", remediation: null };
        } catch (error) {
          return { configured: true, status: "policy_rejected", remediation: `Fix ${name}_URL: ${String(error)}` };
        }
      };
      const network = {
        watchdog: servicePolicy("KUJO_WATCHDOG", process.env.KUJO_WATCHDOG_URL, "/healthz"),
        leash: servicePolicy("KUJO_LEASH", process.env.KUJO_LEASH_URL, "/health", true),
      };
      const registrySummary = registry ? registry.integrations.map(({ id, version, capabilities, source, binaryPath, entrypointPath, actualSha256, checksumVerified, available, error }: any) => ({
        id, version, capabilities, source, path: binaryPath || entrypointPath, actualSha256, checksumVerified, available,
        ...(error ? { error } : {}),
        remediation: available ? null : `Run /kujo setup to preview the matching pack installation, or set the documented ${id} override for an existing installation.`,
      })) : [];
      const setup = registry?.installation ? createSetupPlan(registry, "understand") : null;
      const telemetryStatus = { enabled: telemetry.enabled, ...telemetry.spool.diagnostics() };
      const remediations = [
        ...(telemetryStatus.deferredTemporaries ? [{ name: "telemetry", status: "cleanup_deferred", fix: "Some orphan temporary files were busy or inaccessible. Check local spool permissions; recovery is retried at the next initialization." }] : []),
        ...(telemetryStatus.droppedBatches || telemetryStatus.writeFailures ? [{ name: "telemetry", status: "data_loss", fix: "Inspect local spool storage and event pressure; pending queue limits reuse KUJO_PI_TELEMETRY_SPOOL_MAX_FILES/MAX_BYTES. Counters are cumulative for this Pi process." }] : []),
        ...(telemetryStatus.quarantinedBatches ? [{ name: "telemetry", status: "invalid_local_batch", fix: "Review the quarantined .rejected metadata batch files in the configured spool." }] : []),
        ...Object.entries(availability)
          .filter(([, value]: any) => !value.ok)
          .map(([name, value]: any) => ({ name, status: value.status, command: value.label, fix: `Install ${name} on PATH or set its documented KUJO_*_BIN override.`, detail: value.output || value.message || null })),
        ...(minimumSatisfied === false ? [{ name: "kujo", status: "unsupported_version", fix: `Upgrade KUJO_BIN to Kujo ${minimumText} or newer.`, detail: kujoResult.output || null }] : []),
        ...registrySummary.filter(({ available }: any) => !available).map(({ id, remediation, error }: any) => ({ name: id, status: "integration_unavailable", fix: remediation, ...(error ? { detail: error } : {}) })),
        ...Object.entries(network).filter(([, state]) => state.remediation).map(([name, state]) => ({ name, status: state.status, fix: state.remediation })),
        ...(!registry ? [{ name: "integration_registry", status: "signature_invalid", fix: "Restore the packaged signed registry or configure absolute registry, signature, and public-key paths.", detail: registryError }] : []),
      ];
      return toolResult({
        ok: true,
        status: remediations.length === 0 ? "ready" : "needs_configuration",
        workspace,
        projectTrusted: ctx.isProjectTrusted?.() ?? "unknown",
        setup,
        telemetry: telemetryStatus,
        availability,
        compatibility: {
          actualVersion,
          minimumVersion,
          meetsMinimum: minimumSatisfied,
          configuration: minimumText ? "KUJO_PI_MIN_KUJO_VERSION" : "not configured",
          remediation: minimumSatisfied === false ? `Upgrade KUJO_BIN to Kujo ${minimumText} or newer.` : null,
        },
        network,
        registry: registry ? {
          schemaVersion: registry.schemaVersion,
          registryVersion: registry.registryVersion,
          signatureVerified: registry.signatureVerified,
          issuedAt: registry.issuedAt,
          ecosystemRoot: registry.ecosystemRoot,
          integrations: registrySummary,
        } : { signatureVerified: false, error: registryError, remediation: "Restore the packaged signed registry or configure absolute registry, signature, and public-key paths." },
        remediations,
        entrypoints: {
          scout: integrationTarget(registry, "scout")?.path || process.env.KUJO_SCOUT_BIN || process.env.KUJO_SCOUT_ENTRY || "not configured",
          scent: integrationTarget(registry, "scent")?.path || process.env.KUJO_SCENT_BIN || process.env.KUJO_SCENT_ENTRY || "not configured",
          mcp: integrationTarget(registry, "mcp")?.path || process.env.KUJO_MCP_ENTRY || "not configured",
          dispatch: integrationTarget(registry, "dispatch")?.path || process.env.KUJO_DISPATCH_ENTRY || "not configured",
          agents: integrationTarget(registry, "agents")?.path || process.env.KUJO_AGENTS_SMOKE_ENTRY || "not configured",
          rag: integrationTarget(registry, "rag")?.path || process.env.KUJO_RAG_ENTRY || "not configured",
        },
      });
    },
  });

  registerKujoCliTool("kujo_status", "Kujo status", "Check that the Kujo CLI is installed.", withWorkspace(Type.Object({})), "status");
  registerKujoCliTool("kujo_check", "Kujo check", "Validate a Kujo source file without changing it.", withWorkspace(Type.Object({ file: shortText("Kujo source path inside the selected workspace") })), "check");
  registerKujoCliTool("kujo_scout", "Kujo Scout", "Create a repository intelligence report after explicit approval.", withWorkspace(Type.Object({ path: optionalWorkspacePath("Repository path inside the selected workspace"), quick: Type.Optional(Type.Boolean()), confirm: Type.Optional(Type.Boolean()) })), "scout", true);
  registerKujoCliTool("kujo_scent", "Kujo Scent", "Prepare scoped context with provenance and redaction metadata.", withWorkspace(Type.Object({ task: taskText("Task to scope the context pack around"), path: optionalWorkspacePath("Repository path inside the selected workspace") })), "scent");
  registerKujoCliTool("kujo_review_changes", "Kujo review changes", "Generate a PatchBrief handoff for current changes.", withWorkspace(Type.Object({})), "review");
  registerKujoCliTool("kujo_changebucket", "Kujo ChangeBucket", "Measure current change footprint and blast radius.", withWorkspace(Type.Object({})), "changebucket");
  registerKujoCliTool("kujo_shipcheck", "Kujo ShipCheck", "Run release-readiness checks; use only when explicitly requested.", withWorkspace(Type.Object({ confirm: Type.Optional(Type.Boolean()) })), "shipcheck", true);
  registerKujoCliTool("kujo_mcp_make", "Kujo MCP make", "Generate a guarded, repo-specific MCP server and review artifacts.", withWorkspace(Type.Object({ path: optionalWorkspacePath("Repository path inside the selected workspace"), artifacts: optionalWorkspacePath("Artifact directory inside the selected workspace"), confirm: Type.Optional(Type.Boolean()) })), "mcp", true);
  registerKujoCliTool("kujo_agents_smoke", "Kujo Agents SDK smoke", "Run the deterministic offline Agents SDK example suite.", withWorkspace(Type.Object({ confirm: Type.Optional(Type.Boolean()) })), "agents", true);
  registerKujoCliTool("kujo_rag_query", "Kujo RAG query", "Query a configured local Kujo RAG index and return citations.", withWorkspace(Type.Object({ question: taskText("Question for the configured RAG index"), namespace: Type.Optional(shortText("RAG namespace")) })), "rag");
  registerKujoCliTool("kujo_dispatch_run", "Kujo Dispatch run", "Run a resumable, reviewable Dispatch workflow after explicit approval.", withWorkspace(Type.Object({ task: taskText("Task for the Dispatch workflow"), workflow: Type.Optional(shortText("Dispatch workflow name")), output: optionalWorkspacePath("Dispatch output directory inside the selected workspace"), confirm: Type.Optional(Type.Boolean()) })), "dispatch", true);

  registerKujoCliTool("kujo_runledger", "Kujo RunLedger", "Start or finish a local RunLedger receipt after explicit approval.", withWorkspace(Type.Union([
    Type.Object({ action: Type.Literal("start"), task: Type.Optional(taskText("Task associated with the run")), provider: Type.Optional(shortText("Model provider")), model: Type.Optional(shortText("Model name")), confirm: Type.Optional(Type.Boolean()) }),
    Type.Object({ action: Type.Literal("finish"), runId: Type.String({ minLength: 1, maxLength: 96, pattern: "^[a-zA-Z0-9._-]+$" }), status: Type.Optional(shortText("Final run status")), verdict: Type.Optional(taskText("Final run verdict")), confirm: Type.Optional(Type.Boolean()) }),
  ])), "runledger", true);

  pi.registerTool({
    name: "kujo_ability_list", label: "Kujo Ability discovery", description: "List the canonical Abilities available from the configured application gateway.", ...promptHints("kujo_ability_list"),
    parameters: Type.Object({}), renderResult,
    async execute(_id, _params: any, signal, _onUpdate, ctx) {
      const trustError = trustFailure(ctx); if (trustError) return trustError;
      const base = process.env.KUJO_ABILITY_GATEWAY_URL;
      if (!base) return toolResult({ ok: false, status: "not_configured", message: "Set KUJO_ABILITY_GATEWAY_URL to opt into Ability discovery." });
      try {
        const endpoint = sameOriginUrl(base, "/v1/ai/mcp/tools");
        const headers = serviceHeaders("KUJO_ABILITY_GATEWAY");
        const response = await fetchWithRetry((requestSignal) => serviceFetch(endpoint, { signal: requestSignal, redirect: "error", headers }), signal);
        const { valid, body } = await abilityResponse(response, headers);
        return toolResult({ ok: response.ok && valid, status: !response.ok ? "remote_rejected" : valid ? "success" : "invalid_response", code: response.status, body });
      } catch (error) { return toolResult(errorResult(error)); }
    },
  });

  pi.registerTool({
    name: "kujo_ability_call", label: "Kujo Ability execution", description: "Run one explicitly approved Ability through the configured application gateway.", ...promptHints("kujo_ability_call"),
    parameters: Type.Object({
      executionPath: Type.String({ minLength: 1, maxLength: 512, pattern: abilityExecutionPath.source }),
      input: Type.Record(Type.String({ minLength: 1, maxLength: 256 }), Type.Unknown()),
      invocationId: Type.Optional(Type.String({ minLength: 1, maxLength: 240 })),
      idempotencyKey: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
      approvalId: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
      confirm: Type.Optional(Type.Boolean()),
    }), renderResult,
    async execute(_id, params: any, signal, _onUpdate, ctx) {
      const trustError = trustFailure(ctx); if (trustError) return trustError;
      const base = process.env.KUJO_ABILITY_GATEWAY_URL;
      if (!base) return toolResult({ ok: false, status: "not_configured", message: "Set KUJO_ABILITY_GATEWAY_URL to opt into Ability execution." });
      let descriptor: ReturnType<typeof createOperationDescriptor> | undefined;
      try {
        const { executionPath } = params;
        if (typeof executionPath !== "string" || executionPath.length > 512 || executionPath !== executionPath.trim() || !abilityExecutionPath.test(executionPath)) {
          return toolResult({ ok: false, status: "invalid_input", message: "Choose an Ability execution path from the configured gateway catalog." });
        }
        const endpoint = sameOriginUrl(base, executionPath);
        const invocationId = params.invocationId || `pi-${randomUUID()}`;
        const payload = { input: params.input, invocation_id: invocationId, ...(params.approvalId ? { approval_id: params.approvalId } : {}) };
        const encoded = boundedJson(payload);
        const headers = { ...serviceHeaders("KUJO_ABILITY_GATEWAY"), "content-type": "application/json", ...(params.idempotencyKey ? { "idempotency-key": params.idempotencyKey } : {}), ...(params.approvalId ? { "x-ability-approval": params.approvalId } : {}) };
        descriptor = createOperationDescriptor({ operation: "ability", command: endpoint.href, args: [], workspace: ctx.cwd, payload: { ...payload, idempotency_key: params.idempotencyKey ?? null } });
        if (signal?.aborted) return toolResult({ ok: false, status: "cancelled" }, descriptor.operationId);
        if (!(await approve(pi, ctx, "Kujo Ability approval", descriptor, params.confirm === true))) return toolResult({ ok: false, status: "approval_required" }, descriptor.operationId);
        const trustChanged = trustFailure(ctx);
        if (trustChanged) return trustChanged;
        if (signal?.aborted) return toolResult({ ok: false, status: "cancelled" }, descriptor.operationId);
        const response = await serviceFetch(endpoint, { method: "POST", signal: requestSignal(signal), redirect: "error", headers, body: encoded });
        const { valid, body } = await abilityResponse(response, headers);
        const result = { ok: response.ok && valid, status: !response.ok ? "remote_rejected" : valid ? "success" : "invalid_response", code: response.status, body };
        recordReceipt(pi, "ability", ctx.cwd, result, descriptor);
        return toolResult(result, descriptor.operationId);
      } catch (error) { const result = errorResult(error); recordReceipt(pi, "ability", ctx.cwd, result, descriptor); return toolResult(result, descriptor?.operationId); }
    },
  });

  pi.registerTool({
    name: "kujo_watchdog", label: "Kujo Watchdog", description: "Read optional local Watchdog telemetry; network calls require an explicit configured URL.", ...promptHints("kujo_watchdog"),
    parameters: Type.Object({ path: Type.Optional(Type.String({ minLength: 1, maxLength: 2_048, pattern: "^/", description: "Absolute path on the configured Watchdog origin" })) }),
    renderResult,
    async execute(_id, params: any, signal, _onUpdate, ctx) {
      const trustError = trustFailure(ctx);
      if (trustError) return trustError;
      const base = process.env.KUJO_WATCHDOG_URL;
      if (!base) return toolResult({ ok: false, status: "not_configured", message: "Set KUJO_WATCHDOG_URL to opt into Watchdog telemetry." });
      let descriptor: ReturnType<typeof createOperationDescriptor> | undefined;
      try {
        const endpoint = sameOriginUrl(base, params.path || "/healthz");
        descriptor = createOperationDescriptor({ operation: "watchdog", command: endpoint.href, args: [], workspace: ctx.cwd, payload: { path: params.path || "/healthz" } });
        const headers = serviceHeaders("KUJO_WATCHDOG");
        const response = await fetchWithRetry((requestSignal) => serviceFetch(endpoint, { signal: requestSignal, redirect: "error", headers }), signal);
        const result = { ok: response.ok, status: response.status >= 500 ? "remote_failure" : response.ok ? "success" : "remote_rejected", code: response.status, body: await serviceBody(response, headers) };
        recordReceipt(pi, "watchdog", ctx.cwd, result, descriptor);
        return toolResult(result, descriptor.operationId);
      } catch (error) {
        const result = errorResult(error);
        recordReceipt(pi, "watchdog", ctx.cwd, result, descriptor);
        return toolResult(result, descriptor?.operationId);
      }
    },
  });

  pi.registerTool({
    name: "kujo_leash_approval", label: "Kujo Leash approval", description: "Send an explicit approval request to a configured local Leash daemon.", ...promptHints("kujo_leash_approval"),
    parameters: Type.Object({ event: Type.Record(Type.String({ minLength: 1, maxLength: 256 }), Type.Unknown()), confirm: Type.Optional(Type.Boolean()) }),
    renderResult,
    async execute(_id, params: any, signal, _onUpdate, ctx) {
      const trustError = trustFailure(ctx);
      if (trustError) return trustError;
      const base = process.env.KUJO_LEASH_URL;
      const token = process.env.KUJO_LEASH_TOKEN;
      if (!base || !token) return toolResult({ ok: false, status: "not_configured", message: "Set KUJO_LEASH_URL and KUJO_LEASH_TOKEN to opt into Leash." });
      let descriptor: ReturnType<typeof createOperationDescriptor> | undefined;
      try {
        const endpoint = sameOriginUrl(base, "/v1/intervention-events");
        const body = boundedJson(params.event);
        const headers = { ...serviceHeaders("KUJO_LEASH"), authorization: `Bearer ${token}`, "content-type": "application/json" };
        descriptor = createOperationDescriptor({ operation: "leash", command: endpoint.href, args: [], workspace: ctx.cwd, payload: params.event });
        if (signal?.aborted) return toolResult({ ok: false, status: "cancelled" }, descriptor.operationId);
        if (!(await approve(pi, ctx, "Leash approval", descriptor, params.confirm === true))) return toolResult({ ok: false, status: "approval_required" }, descriptor.operationId);
        const trustChanged = trustFailure(ctx);
        if (trustChanged) return trustChanged;
        if (signal?.aborted) return toolResult({ ok: false, status: "cancelled" }, descriptor.operationId);
        const response = await serviceFetch(endpoint, { method: "POST", signal: requestSignal(signal), redirect: "error", headers, body });
        const result = { ok: response.ok, status: response.status >= 500 ? "remote_failure" : response.ok ? "success" : "remote_rejected", code: response.status, body: await serviceBody(response, headers) };
        recordReceipt(pi, "leash", ctx.cwd, result, descriptor);
        return toolResult(result, descriptor.operationId);
      } catch (error) {
        const result = errorResult(error);
        recordReceipt(pi, "leash", ctx.cwd, result, descriptor);
        return toolResult(result, descriptor?.operationId);
      }
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    ctx.ui.setStatus("kujo", "Kujo: opt-in tools available");
    restoreActiveTools(ctx);
    await telemetry.startSession({
      sessionId: ctx.sessionManager.getSessionId(),
      workspace: ctx.cwd,
      provider: ctx.model?.provider,
      model: ctx.model?.id,
      trusted: ctx.isProjectTrusted?.() === true,
    });
  });

  pi.on("session_tree", (_event, ctx) => { restoreActiveTools(ctx); });

  pi.on("before_agent_start", async () => { await telemetry.startRun(); });
  pi.on("agent_start", () => { telemetry.agentStart(); });
  pi.on("agent_end", (event: any) => { telemetry.agentEnd(event.willRetry === true); });
  pi.on("agent_settled", async () => { await telemetry.finishRun("success"); });
  pi.on("turn_start", (event) => { telemetry.turnStart(event.turnIndex, event.timestamp); });
  pi.on("turn_end", (event) => { telemetry.turnEnd(event.turnIndex, event.message); });
  pi.on("tool_execution_start", (event) => { telemetry.toolStart(event.toolCallId, event.toolName); });
  pi.on("tool_execution_end", (event) => { telemetry.toolEnd(event.toolCallId, event.toolName, event.isError); });
  pi.on("user_bash", (event) => { telemetry.userBash(event.command, event.excludeFromContext); });
  pi.on("model_select", (event) => { telemetry.modelSelect(event.model.provider, event.model.id, event.source); });
  pi.on("before_provider_headers", (event, ctx) => { telemetry.correlateProviderHeaders(event.headers, ctx.model?.provider || ""); });
  pi.on("session_shutdown", async (event) => { await telemetry.shutdown(event.reason); });
}
