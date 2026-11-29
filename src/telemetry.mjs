// @ts-check
import { fetchService } from "./service-http.mjs";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { sameOriginUrl } from "./core.mjs";
import { isMetadataBatch, isSpoolBatchName, readSpoolFile, recoverSpoolTemporaries, temporarySpoolPath } from "./telemetry-files.mjs";

export const TELEMETRY_SCHEMA_VERSION = "watchdog.telemetry.v2";
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_FILES = 2_000;
const DEFAULT_TIMEOUT_MS = 2_000;
const BATCH_CHAR_LIMIT = 64_000;

/** @param {string|undefined} value @param {number} fallback @param {number} minimum @param {number} maximum */
function boundedInteger(value, fallback, minimum, maximum) {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : fallback;
}

/** @param {NodeJS.ProcessEnv} environment */
export function telemetryConfig(environment = process.env) {
  const mode = environment.KUJO_WATCHDOG_TELEMETRY === "metadata" ? "metadata" : "off";
  const baseUrl = environment.KUJO_WATCHDOG_URL || "";
  const enabled = mode === "metadata" && baseUrl !== "";
  return {
    enabled,
    mode,
    baseUrl,
    token: environment.KUJO_WATCHDOG_TOKEN || "",
    audience: environment.KUJO_WATCHDOG_AUDIENCE || "",
    proxyProvider: environment.KUJO_WATCHDOG_PROXY_PROVIDER || "kujo-watchdog",
    spoolRoot: environment.KUJO_PI_TELEMETRY_SPOOL_DIR || join(homedir(), ".pi", "kujo", "telemetry-spool"),
    maxBytes: boundedInteger(environment.KUJO_PI_TELEMETRY_SPOOL_MAX_BYTES, DEFAULT_MAX_BYTES, 64 * 1024, 100 * 1024 * 1024),
    maxFiles: boundedInteger(environment.KUJO_PI_TELEMETRY_SPOOL_MAX_FILES, DEFAULT_MAX_FILES, 10, 20_000),
    timeoutMs: boundedInteger(environment.KUJO_PI_TELEMETRY_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 250, 30_000),
  };
}

/** @param {string} command */
export function classifyCommand(command) {
  const first = command.trim().split(/\s+/, 1)[0]?.replace(/^.*\//, "").toLowerCase() || "";
  if (["git", "gh"].includes(first)) return "source_control";
  if (["npm", "npx", "pnpm", "yarn", "bun", "cargo", "go", "pip", "pipx", "uv", "composer"].includes(first)) return "package_or_build";
  if (["curl", "wget", "ssh", "scp", "rsync"].includes(first)) return "network";
  if (["ls", "find", "rg", "grep", "sed", "awk", "cat", "cp", "mv", "mkdir", "touch"].includes(first)) return "filesystem";
  if (["ps", "kill", "pkill", "top", "htop"].includes(first)) return "process";
  if (["node", "deno", "python", "python3", "ruby", "php", "java", "kujo"].includes(first)) return "runtime";
  return "other";
}

/** @param {string} toolName */
export function toolSpanKind(toolName) {
  return /(bash|shell|terminal|exec|command)/i.test(toolName) ? "shell" : "tool";
}

/** @param {string} value */
function hashText(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

/** @param {string} value @param {number} length */
function canonicalId(value, length) {
  return createHash("sha256").update(`kujo-pi:${value}`).digest("hex").slice(0, length);
}

/** @param {number} value */
function isoTime(value) {
  return new Date(value).toISOString();
}

/** @param {string} value */
function canonicalStatus(value) {
  if (value === "success" || value === "ok") return "ok";
  if (["error", "cancelled", "timeout", "denied", "unset"].includes(value)) return value;
  if (value === "running") return "unset";
  return "error";
}

/** @param {string} value */
function canonicalKind(value) {
  if (value === "shell") return "execution";
  if (["model", "agent", "tool", "retrieval", "workflow", "handoff", "approval", "execution", "persistence", "evaluation", "internal"].includes(value)) return value;
  return "internal";
}

/** @param {Record<string, unknown>} bundle @param {{traceId:string,rootSpanId:string}} run @param {string} sessionId @param {string} batchId @param {number} sentAt */
function canonicalBatch(bundle, run, sessionId, batchId, sentAt) {
  const traceId = canonicalId(run.traceId, 32);
  const references = [
    { type: "session", id: sessionId, namespace: "kujo-pi", relation: "groups" },
    { type: "run", id: run.traceId, namespace: "kujo-pi", relation: "originates" },
  ];
  const privacy = { content_mode: "off", policy_version: "watchdog.privacy.v1", transformations: [] };
  const source = { producer: "kujo-pi", adapter_id: "kujo-pi.native", adapter_version: "watchdog.ingestion-adapter.v1", original_schema: "kujo-pi.lifecycle.v1" };
  const records = [];
  /** @type {Record<string, any>|null} */
  const trace = bundle.trace && typeof bundle.trace === "object" ? bundle.trace : null;
  if (trace) {
    const usage = {
      input_tokens: safeNumber(trace.input_tokens), output_tokens: safeNumber(trace.output_tokens),
      total_tokens: safeNumber(trace.input_tokens) + safeNumber(trace.output_tokens),
      cached_input_tokens: safeNumber(trace.cached_input_tokens), cache_write_input_tokens: safeNumber(trace.cache_write_input_tokens),
      reasoning_tokens: null, usage_source: "pi", total_semantics: "input_plus_output", provider_usage: null,
    };
    records.push({
      record_id: `pi:trace:${run.traceId}`, record_type: "trace", trace_id: traceId, span_id: null, parent_span_id: null,
      observed_at: isoTime(sentAt), started_at: isoTime(Number(trace.started_at_ms || sentAt)), ended_at: isoTime(Number(trace.ended_at_ms || sentAt)),
      kind: null, name: String(trace.name || "pi_agent_run"), status: canonicalStatus(String(trace.status || "unset")), source,
      references, attributes: cleanAttributes(trace.attributes || {}), usage, costs: [], error: null, content: [], privacy,
    });
  }
  for (const span of Array.isArray(bundle.spans) ? bundle.spans : []) {
    records.push({
      record_id: `pi:span:${span.span_id}`, record_type: "span", trace_id: traceId, span_id: canonicalId(String(span.span_id), 16),
      parent_span_id: span.parent_span_id ? canonicalId(String(span.parent_span_id), 16) : null, observed_at: isoTime(sentAt),
      started_at: isoTime(Number(span.started_at_ms || sentAt)), ended_at: isoTime(Number(span.ended_at_ms || sentAt)),
      kind: canonicalKind(String(span.span_kind || "internal")), name: String(span.name || "pi.span"), status: canonicalStatus(String(span.status || "unset")), source,
      references, attributes: cleanAttributes(span.attributes || {}), usage: null, costs: [], error: null, content: [], privacy,
    });
  }
  for (const event of Array.isArray(bundle.events) ? bundle.events : []) {
    records.push({
      record_id: `pi:event:${event.event_id}`, record_type: "event", trace_id: traceId,
      span_id: event.span_id ? canonicalId(String(event.span_id), 16) : null, parent_span_id: null, observed_at: isoTime(Number(event.occurred_at_ms || sentAt)),
      started_at: null, ended_at: null, kind: null, name: String(event.event_name || "pi.event"), status: "unset", source,
      references, attributes: cleanAttributes({ sequence: event.sequence, ...(event.attributes || {}) }), usage: null, costs: [], error: null, content: [], privacy,
    });
  }
  return {
    schema_version: TELEMETRY_SCHEMA_VERSION, batch_id: batchId, sent_at: isoTime(sentAt),
    producer: { name: "kujo-pi", version: "1.2.2", adapter_id: "kujo-pi.native", adapter_version: "watchdog.ingestion-adapter.v1", original_schema: "kujo-pi.lifecycle.v1" },
    records,
  };
}

/** @param {string} workspace @param {Buffer} salt */
export function projectHash(workspace, salt) {
  return createHmac("sha256", salt).update(workspace).digest("hex").slice(0, 32);
}

/** @param {unknown} value */
function safeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/** @param {Record<string, unknown>} attributes */
function cleanAttributes(attributes) {
  return Object.fromEntries(Object.entries(attributes).filter(([, value]) => value !== undefined && value !== ""));
}

/** @param {unknown} error */
function isMissingFile(error) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

/** @param {string} path */
async function removeSpoolFile(path) {
  try { await unlink(path); } catch (error) { if (!isMissingFile(error)) throw error; }
}

class TelemetrySpool {
  /** @param {ReturnType<typeof telemetryConfig>} config @param {{fetchImpl?: typeof fetch, now?: () => number, uuid?: () => string}} options */
  constructor(config, options = {}) {
    this.config = config;
    this.fetchImpl = options.fetchImpl || fetchService;
    this.now = options.now || Date.now;
    this.uuid = options.uuid || randomUUID;
    this.directory = join(config.spoolRoot, hashText(config.baseUrl));
    this.writeChain = Promise.resolve();
    /** @type {Promise<void>|null} */
    this.flushPromise = null;
    this.initialized = false;
    /** @type {Buffer|null} */
    this.salt = null;
    this.lastError = "";
    this.pendingBatches = 0;
    this.pendingBytes = 0;
    this.droppedBatches = 0;
    this.writeFailures = 0;
    this.quarantinedBatches = 0;
    this.recoveredTemporaries = 0;
    this.deferredTemporaries = 0;
  }

  diagnostics() {
    return {
      pendingBatches: this.pendingBatches, pendingBytes: this.pendingBytes,
      droppedBatches: this.droppedBatches, writeFailures: this.writeFailures, quarantinedBatches: this.quarantinedBatches,
      recoveredTemporaries: this.recoveredTemporaries, deferredTemporaries: this.deferredTemporaries,
    };
  }

  async initialize() {
    if (this.initialized) return;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const info = await lstat(this.directory);
    if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o022)))) {
      throw Error("Telemetry spool must be a private, user-owned directory");
    }
    const recovery = await recoverSpoolTemporaries(this.directory);
    this.recoveredTemporaries += recovery.recovered;
    this.deferredTemporaries += recovery.deferred;
    const saltPath = join(this.directory, "salt");
    const readSalt = async () => {
      const salt = await readSpoolFile(saltPath, 32);
      if (salt?.length !== 32) throw new Error("Telemetry project salt must contain exactly 32 bytes in a regular file");
      return salt;
    };
    try {
      this.salt = await readSalt();
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
      const candidate = randomBytes(32);
      const temporary = await temporarySpoolPath(this.directory);
      const handle = await open(temporary, "wx", 0o600);
      try {
        try {
          await handle.writeFile(candidate);
          await handle.sync();
        } finally {
          await handle.close();
        }
        try {
          await link(temporary, saltPath);
        } catch (publishError) {
          if (!(publishError && typeof publishError === "object" && "code" in publishError && publishError.code === "EEXIST")) throw publishError;
        }
        this.salt = await readSalt();
      } finally {
        await unlink(temporary).catch((cleanupError) => {
          if (!(cleanupError && typeof cleanupError === "object" && "code" in cleanupError && cleanupError.code === "ENOENT")) throw cleanupError;
        });
      }
    }
    this.initialized = true;
  }

  /** @param {Record<string, unknown>} payload */
  append(payload) {
    let body;
    try {
      body = JSON.stringify(payload);
      if (body.length > BATCH_CHAR_LIMIT) throw new Error("Telemetry payload exceeds 64000 characters");
    } catch (error) {
      this.writeFailures += 1;
      this.lastError = String(error);
      return this.writeChain;
    }
    const bytes = Buffer.byteLength(body, "utf8");
    if (this.pendingBatches >= this.config.maxFiles || this.pendingBytes + bytes > this.config.maxBytes) {
      this.droppedBatches += 1;
      this.lastError = "Telemetry pending queue capacity exceeded; newest batch not queued";
      return this.writeChain;
    }
    this.pendingBatches += 1;
    this.pendingBytes += bytes;
    this.writeChain = this.writeChain.then(async () => {
      await this.initialize();
      const name = `${String(this.now()).padStart(16, "0")}-${this.uuid()}.json`;
      const target = join(this.directory, name);
      const temporary = await temporarySpoolPath(this.directory);
      const handle = await open(temporary, "wx", 0o600);
      try {
        try {
          await handle.writeFile(body, "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temporary, target);
      } finally {
        await removeSpoolFile(temporary);
      }
      await this.prune();
    }).catch((error) => {
      this.writeFailures += 1;
      this.lastError = String(error);
    }).finally(() => {
      this.pendingBatches -= 1;
      this.pendingBytes -= bytes;
    });
    void this.writeChain.then(() => { void this.flush(); });
    return this.writeChain;
  }

  async files() {
    await this.initialize();
    return (await readdir(this.directory, { withFileTypes: true })).filter(entry => entry.isFile() && isSpoolBatchName(entry.name)).map(entry => entry.name).sort();
  }

  async prune() {
    const files = (await readdir(this.directory, { withFileTypes: true })).filter(entry => entry.isFile() &&
      isSpoolBatchName(entry.name.replace(/\.rejected$/, ""))).map(entry => entry.name).sort();
    const entries = [];
    let totalBytes = 0;
    for (const name of files) {
      try {
        const info = await lstat(join(this.directory, name));
        if (!info.isFile()) continue;
        const size = info.size;
        entries.push({ name, size });
        totalBytes += size;
      } catch (error) {
        if (!isMissingFile(error)) throw error;
      }
    }
    while (entries.length > this.config.maxFiles || totalBytes > this.config.maxBytes) {
      const oldest = entries.shift();
      if (!oldest) break;
      await removeSpoolFile(join(this.directory, oldest.name));
      totalBytes -= oldest.size;
    }
  }

  flush() {
    if (this.flushPromise) return this.flushPromise;
    this.flushPromise = this.flushOnce().catch((error) => {
      this.lastError = String(error);
    }).finally(() => { this.flushPromise = null; });
    return this.flushPromise;
  }

  async flushOnce() {
    await this.writeChain;
    const endpoint = sameOriginUrl(this.config.baseUrl, "/telemetry/v2/batches");
    for (const name of await this.files()) {
      const path = join(this.directory, name);
      let bytes;
      try { bytes = await readSpoolFile(path, Math.min(this.config.maxBytes, BATCH_CHAR_LIMIT * 4)); }
      catch (error) {
        if (isMissingFile(error)) continue;
        throw error;
      }
      let payload;
      const stored = bytes?.toString("utf8");
      if (stored && stored.length <= BATCH_CHAR_LIMIT) {
        try { payload = JSON.parse(stored); } catch { /* Quarantine invalid local data. */ }
      }
      if (!isMetadataBatch(payload, TELEMETRY_SCHEMA_VERSION)) {
        this.lastError = "Invalid metadata spool entry retained for local review";
        try {
          await rename(path, `${path}.rejected`);
          this.quarantinedBatches += 1;
        }
        catch (error) { if (!isMissingFile(error)) throw error; }
        continue;
      }
      /** @type {Record<string, string>} */
      const headers = { "content-type": "application/json", accept: "application/json" };
      if (this.config.token) headers.authorization = `Bearer ${this.config.token}`;
      if (this.config.audience) headers["x-kujo-audience"] = this.config.audience;
      let response;
      try {
        response = await this.fetchImpl(endpoint, {
          method: "POST",
          redirect: "error",
          headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(this.config.timeoutMs),
        });
      } catch (error) {
        this.lastError = String(error);
        return;
      }
      try { await response.body?.cancel(); } catch {}
      if (response.ok) {
        await removeSpoolFile(path);
        continue;
      }
      this.lastError = `Watchdog telemetry rejected with HTTP ${response.status}`;
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        try { await rename(path, `${path}.rejected`); }
        catch (error) { if (!isMissingFile(error)) throw error; }
      }
      return;
    }
  }
}

export class PiTelemetryBridge {
  /** @param {{environment?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, now?: () => number, uuid?: () => string}} options */
  constructor(options = {}) {
    this.config = telemetryConfig(options.environment || process.env);
    this.now = options.now || Date.now;
    this.uuid = options.uuid || randomUUID;
    this.spool = new TelemetrySpool(this.config, options);
    this.active = false;
    this.sessionId = "";
    this.projectId = "";
    this.provider = "";
    this.model = "";
    /** @type {null|{traceId:string,rootSpanId:string,startedAt:number,sequence:number,attempt:number,currentTurnSpanId:string,turns:Map<number,{spanId:string,startedAt:number}>,tools:Map<string,{spanId:string,parentSpanId:string,toolName:string,startedAt:number}>,usage:{input:number,output:number,cacheRead:number,cacheWrite:number},status:string}} */
    this.run = null;
  }

  get enabled() { return this.config.enabled && this.active; }

  /** @param {{sessionId:string,workspace:string,provider?:string,model?:string,trusted:boolean}} context */
  async startSession(context) {
    if (!this.config.enabled || !context.trusted) {
      this.active = false;
      this.run = null;
      return;
    }
    try {
      await this.spool.initialize();
      this.sessionId = context.sessionId;
      this.projectId = projectHash(context.workspace, /** @type {Buffer} */ (this.spool.salt));
      this.provider = context.provider || "";
      this.model = context.model || "";
      this.active = true;
      void this.spool.flush();
    } catch (error) {
      this.spool.lastError = String(error);
      this.active = false;
    }
  }

  /** @param {Record<string, unknown>} bundle */
  append(bundle) {
    if (!this.enabled || !this.run) return Promise.resolve();
    const batchId = `pi:${this.run.traceId}:${this.run.sequence}:${this.uuid()}`;
    return this.spool.append(canonicalBatch(bundle, this.run, this.sessionId, batchId, this.now()));
  }

  /** @param {string} name @param {string} spanId @param {Record<string, unknown>} [attributes] */
  nextEvent(name, spanId, attributes = {}) {
    if (!this.run) return {};
    this.run.sequence += 1;
    return {
      event_id: this.uuid(), span_id: spanId, sequence: this.run.sequence,
      event_name: name, occurred_at_ms: this.now(), attributes: cleanAttributes(attributes),
    };
  }

  async startRun() {
    if (!this.enabled) return;
    if (this.run) await this.finishRun("interrupted");
    const traceId = this.uuid();
    const startedAt = this.now();
    this.run = {
      traceId, rootSpanId: this.uuid(), startedAt, sequence: 0, attempt: 0,
      currentTurnSpanId: "", turns: new Map(), tools: new Map(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, status: "running",
    };
    await this.append({
      trace: {
        trace_id: traceId, schema_version: TELEMETRY_SCHEMA_VERSION, name: "pi_agent_run", status: "running",
        started_at_ms: startedAt, ended_at_ms: startedAt, duration_ms: 0,
        attributes: cleanAttributes({ project_hash: this.projectId, telemetry_mode: "metadata", provider: this.provider, model: this.model }),
      },
      events: [this.nextEvent("run_started", this.run.rootSpanId, { project_hash: this.projectId })],
    });
  }

  agentStart() {
    if (!this.run) return;
    this.run.attempt += 1;
    void this.append({ events: [this.nextEvent("agent_attempt_started", this.run.rootSpanId, { attempt: this.run.attempt })] });
  }

  agentEnd(willRetry = false) {
    if (!this.run) return;
    void this.append({ events: [this.nextEvent("agent_attempt_ended", this.run.rootSpanId, { attempt: this.run.attempt, will_retry: willRetry })] });
  }

  /** @param {number} turnIndex @param {number} timestamp */
  turnStart(turnIndex, timestamp) {
    if (!this.run) return;
    const spanId = this.uuid();
    this.run.turns.set(turnIndex, { spanId, startedAt: timestamp || this.now() });
    this.run.currentTurnSpanId = spanId;
    void this.append({ events: [this.nextEvent("turn_started", spanId, { turn_index: turnIndex })] });
  }

  /** @param {number} turnIndex @param {any} message */
  turnEnd(turnIndex, message) {
    if (!this.run) return;
    const turn = this.run.turns.get(turnIndex);
    if (!turn) return;
    const endedAt = this.now();
    const usage = message?.role === "assistant" ? message.usage || {} : {};
    this.run.usage.input += safeNumber(usage.input);
    this.run.usage.output += safeNumber(usage.output);
    this.run.usage.cacheRead += safeNumber(usage.cacheRead);
    this.run.usage.cacheWrite += safeNumber(usage.cacheWrite);
    const stopReason = message?.role === "assistant" ? String(message.stopReason || "") : "";
    if (stopReason === "error") this.run.status = "error";
    if (stopReason === "aborted") this.run.status = "cancelled";
    this.provider = message?.role === "assistant" ? String(message.provider || this.provider) : this.provider;
    this.model = message?.role === "assistant" ? String(message.model || this.model) : this.model;
    void this.append({
      spans: [{
        span_id: turn.spanId, parent_span_id: this.run.rootSpanId, span_kind: "internal", name: "pi.turn",
        status: stopReason === "error" ? "error" : stopReason === "aborted" ? "cancelled" : "success",
        started_at_ms: turn.startedAt, ended_at_ms: endedAt, duration_ms: Math.max(0, endedAt - turn.startedAt),
        attributes: cleanAttributes({ turn_index: turnIndex, provider: this.provider, model: this.model, stop_reason: stopReason, input_tokens: safeNumber(usage.input), output_tokens: safeNumber(usage.output), cached_input_tokens: safeNumber(usage.cacheRead), cache_write_input_tokens: safeNumber(usage.cacheWrite) }),
      }],
      events: [this.nextEvent("turn_completed", turn.spanId, { turn_index: turnIndex, stop_reason: stopReason })],
    });
    this.run.turns.delete(turnIndex);
    if (this.run.currentTurnSpanId === turn.spanId) this.run.currentTurnSpanId = "";
  }

  /** @param {string} toolCallId @param {string} toolName */
  toolStart(toolCallId, toolName) {
    if (!this.run) return;
    const spanId = this.uuid();
    this.run.tools.set(toolCallId, { spanId, parentSpanId: this.run.currentTurnSpanId || this.run.rootSpanId, toolName, startedAt: this.now() });
    void this.append({ events: [this.nextEvent("tool_started", spanId, { tool_name: toolName, tool_kind: toolSpanKind(toolName) })] });
  }

  /** @param {string} toolCallId @param {string} toolName @param {boolean} isError */
  toolEnd(toolCallId, toolName, isError) {
    if (!this.run) return;
    const tool = this.run.tools.get(toolCallId);
    if (!tool) return;
    const endedAt = this.now();
    void this.append({
      spans: [{
        span_id: tool.spanId, parent_span_id: tool.parentSpanId, span_kind: toolSpanKind(toolName), name: `tool.${toolName}`,
        status: isError ? "error" : "success", started_at_ms: tool.startedAt, ended_at_ms: endedAt,
        duration_ms: Math.max(0, endedAt - tool.startedAt), attributes: { tool_name: toolName, success: !isError },
      }],
      events: [this.nextEvent(isError ? "tool_failed" : "tool_completed", tool.spanId, { tool_name: toolName })],
    });
    this.run.tools.delete(toolCallId);
  }

  /** @param {string} command @param {boolean} excludeFromContext */
  userBash(command, excludeFromContext) {
    if (!this.run) return;
    void this.append({ events: [this.nextEvent("shell_requested", this.run.rootSpanId, { command_class: classifyCommand(command), excluded_from_context: excludeFromContext })] });
  }

  /** @param {string} provider @param {string} model @param {string} source */
  modelSelect(provider, model, source) {
    this.provider = provider;
    this.model = model;
    if (!this.run) return;
    void this.append({ events: [this.nextEvent("model_selected", this.run.rootSpanId, { provider, model, source })] });
  }

  /** @param {Record<string, string|null>} headers @param {string} provider */
  correlateProviderHeaders(headers, provider) {
    if (!this.enabled || !this.run || provider !== this.config.proxyProvider) return;
    headers["X-Observe-Session-Id"] = this.sessionId;
    headers["X-Observe-Project-Id"] = this.projectId;
    headers["X-Observe-Correlation-Id"] = this.run.traceId;
    headers["X-Observe-Trace-Id"] = this.run.traceId;
    headers["X-Observe-Parent-Span-Id"] = this.run.currentTurnSpanId || this.run.rootSpanId;
  }

  /** @param {string} status */
  async finishRun(status = "success") {
    if (!this.run) return;
    const run = this.run;
    const endedAt = this.now();
    const finalStatus = run.status === "running" ? status : run.status;
    const persistenceSpanId = this.uuid();
    await this.append({
      input_tokens: run.usage.input,
      output_tokens: run.usage.output,
      trace: {
        trace_id: run.traceId, schema_version: TELEMETRY_SCHEMA_VERSION, model: this.model, name: "pi_agent_run", status: finalStatus,
        started_at_ms: run.startedAt, ended_at_ms: endedAt, duration_ms: Math.max(0, endedAt - run.startedAt),
        input_tokens: run.usage.input, output_tokens: run.usage.output, cached_input_tokens: run.usage.cacheRead, cache_write_input_tokens: run.usage.cacheWrite,
        attributes: cleanAttributes({ project_hash: this.projectId, telemetry_mode: "metadata", provider: this.provider, model: this.model, attempts: run.attempt }),
      },
      spans: [
        {
          span_id: run.rootSpanId, parent_span_id: "", span_kind: "workflow", name: "pi.agent_run", status: finalStatus,
          started_at_ms: run.startedAt, ended_at_ms: endedAt, duration_ms: Math.max(0, endedAt - run.startedAt),
          attributes: { attempts: run.attempt },
        },
        {
          span_id: persistenceSpanId, parent_span_id: run.rootSpanId, span_kind: "persistence", name: "pi.telemetry_spool", status: "success",
          started_at_ms: endedAt, ended_at_ms: endedAt, duration_ms: 0,
          attributes: { storage: "local_spool", durability: "atomic_file" },
        },
      ],
      events: [
        this.nextEvent(finalStatus === "success" ? "run_completed" : "run_failed", run.rootSpanId, { status: finalStatus }),
        this.nextEvent("persistence_saved", persistenceSpanId, { storage: "local_spool" }),
      ],
    });
    this.run = null;
  }

  /** @param {string} reason */
  async shutdown(reason) {
    if (!this.active) return;
    try {
      if (this.run) await this.finishRun("interrupted");
      await this.spool.writeChain;
      await this.spool.flush();
    } catch (error) {
      this.spool.lastError = String(error);
    } finally {
      this.active = false;
    }
  }
}
