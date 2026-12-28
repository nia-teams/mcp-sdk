import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

export interface HttpMcpTunnelTarget {
  url: string;
  headers?: Record<string, string>;
}

export interface HandlerMcpTunnelTarget {
  handle: (
    message: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<Record<string, unknown> | undefined>;
}

export type McpTunnelServerTarget = HttpMcpTunnelTarget | HandlerMcpTunnelTarget;
export type LocalMcpConfig = Record<string, HttpMcpTunnelTarget>;

export interface McpTunnelOptions {
  baseUrl: string;
  getToken: (signal: AbortSignal) => string | Promise<string>;
  refreshToken?: () => Promise<unknown>;
  servers: Record<string, McpTunnelServerTarget>;
  fetchImpl?: typeof fetch;
  reconnectMs?: number;
  watchdogMs?: number;
  maxResponseBytes?: number;
  onError?: (error: Error) => void;
}

export interface McpTunnelHandle {
  readonly serverNames: readonly string[];
  start(): Promise<void>;
  close(): Promise<void>;
}

const SERVER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
const RESERVED_SERVER_NAMES = new Set([
  "nia",
  "video",
  "routine",
  "agent-settings",
  "e2a",
  "voice-call",
]);
const MAX_LOCAL_MCP_SERVERS = 16;
const MAX_URL_LENGTH = 2048;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 180_000;
const RESULT_RETRY_STATUSES = new Set([408, 429, 502, 503, 504]);
const RESULT_RETRY_DELAYS_MS = [250, 750];

class UpstreamHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

class TunnelHttpError extends Error {
  constructor(
    public readonly status: number,
    route: string,
  ) {
    super(`MCP tunnel HTTP ${status} (${route})`);
  }
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const formatErr = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

export function isValidTunnelServerName(name: string): boolean {
  if (!SERVER_NAME_RE.test(name)) return false;
  const lower = name.toLowerCase();
  if (RESERVED_SERVER_NAMES.has(lower)) return false;
  if (lower.startsWith("mac-") || lower.startsWith("win-")) return false;
  return true;
}

export async function loadLocalMcpConfig(
  configPath: string,
): Promise<LocalMcpConfig> {
  const raw = await readFile(configPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Invalid local MCP config JSON (${configPath}): ${formatErr(error)}`,
    );
  }
  const root = asRecord(parsed);
  const servers = asRecord(root?.mcpServers);
  if (!servers) {
    throw new Error(
      `Local MCP config must contain a "mcpServers" object (${configPath})`,
    );
  }
  const out: LocalMcpConfig = {};
  const seen = new Set<string>();
  for (const [name, entry] of Object.entries(servers)) {
    if (!isValidTunnelServerName(name)) {
      throw new Error(
        `Invalid local MCP server name "${name}" (must match ${SERVER_NAME_RE}, cannot be reserved or start with mac-/win-)`,
      );
    }
    const lower = name.toLowerCase();
    if (seen.has(lower)) {
      throw new Error(
        `Duplicate local MCP server name "${name}" (names are matched case-insensitively)`,
      );
    }
    seen.add(lower);
    if (seen.size > MAX_LOCAL_MCP_SERVERS) {
      throw new Error(
        `Local MCP config supports at most ${MAX_LOCAL_MCP_SERVERS} servers`,
      );
    }
    const spec = asRecord(entry);
    const urlStr = typeof spec?.url === "string" ? spec.url.trim() : "";
    if (!urlStr)
      throw new Error(`Local MCP server "${name}" requires a nonempty "url"`);
    if (urlStr.length > MAX_URL_LENGTH) {
      throw new Error(
        `Local MCP server "${name}" URL exceeds ${MAX_URL_LENGTH} characters`,
      );
    }
    let url: URL;
    try {
      url = new URL(urlStr);
    } catch {
      throw new Error(`Local MCP server "${name}" has an invalid URL: ${urlStr}`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(
        `Local MCP server "${name}" URL must use http or https`,
      );
    }
    let headers: Record<string, string> | undefined;
    if (spec?.headers !== undefined) {
      const rawHeaders = asRecord(spec.headers);
      if (!rawHeaders)
        throw new Error(`Local MCP server "${name}" headers must be an object`);
      headers = Object.create(null) as Record<string, string>;
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (typeof v !== "string")
          throw new Error(
            `Local MCP server "${name}" header "${k}" must be a string`,
          );
        Object.defineProperty(headers, k, { value: v, enumerable: true, writable: true, configurable: true });
      }
      try {
        new Headers(headers);
      } catch (error) {
        throw new Error(
          `Local MCP server "${name}" has invalid headers: ${formatErr(error)}`,
        );
      }
    }
    out[name] = { url: url.toString(), ...(headers ? { headers } : {}) };
  }
  return out;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  let completed = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`Local MCP response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
    return new TextDecoder("utf-8").decode(Buffer.concat(chunks, total));
  } finally {
    if (!completed) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readBoundedSseJsonRpc(
  response: Response,
  expectedId: unknown,
  maxBytes: number,
): Promise<Record<string, unknown> | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let total = 0;
  let dataLines: string[] = [];
  let fallback: Record<string, unknown> | undefined;
  let completed = false;
  const flush = (): Record<string, unknown> | undefined => {
    if (!dataLines.length) return undefined;
    const data = dataLines.join("\n").trim();
    dataLines = [];
    if (!data || data === "[DONE]") return undefined;
    try {
      const msg = asRecord(JSON.parse(data));
      if (!msg) return undefined;
      if (expectedId !== undefined && expectedId !== null) {
        if (msg.id === expectedId && (Object.hasOwn(msg, "result") || Object.hasOwn(msg, "error"))) {
          return msg;
        }
      } else if (Object.hasOwn(msg, "result") || Object.hasOwn(msg, "error")) {
        fallback = msg;
      }
    } catch {
      /* ignore non-JSON SSE event */
    }
    return undefined;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        buffer += decoder.decode();
        break;
      }
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`Local MCP SSE response exceeded ${maxBytes} bytes`);
      }
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf("\n")) >= 0) {
        const rawLine = buffer.slice(0, newlineIdx).replace(/\r$/, "");
        buffer = buffer.slice(newlineIdx + 1);
        if (rawLine === "") {
          const matched = flush();
          if (matched) return matched;
        } else if (rawLine.startsWith("data:")) {
          dataLines.push(rawLine.slice(5).replace(/^ /, ""));
        }
      }
    }
    for (const rawLine of buffer.split(/\r?\n/)) {
      if (rawLine === "") {
        const matched = flush();
        if (matched) return matched;
      } else if (rawLine.startsWith("data:")) {
        dataLines.push(rawLine.slice(5).replace(/^ /, ""));
      }
    }
    return flush() ?? fallback;
  } finally {
    if (!completed) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function* parseTunnelSse(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<{ event: string; payload: Record<string, unknown> }> {
  let buffer = "";
  let event = "";
  let size = 0;
  let data: string[] = [];
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).replace(/\r$/, "");
        buffer = buffer.slice(end + 1);
        if (!line) {
          if (data.length && event === "mcp_rpc") {
            const payload = asRecord(JSON.parse(data.join("\n")));
            if (payload) yield { event, payload };
          }
          event = "";
          data = [];
          size = 0;
        } else if (line.startsWith("event:")) {
          event = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          const part = line.slice(5).replace(/^ /, "");
          data.push(part);
          size += part.length + 1;
        }
        if (size > 16 * 1024 * 1024) throw new Error("MCP tunnel frame too large");
      }
      if (buffer.length + size > 16 * 1024 * 1024)
        throw new Error("MCP tunnel frame too large");
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function connectMcpTunnel(options: McpTunnelOptions): McpTunnelHandle {
  const baseUrl = options.baseUrl.trim().replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  const serverNames = Object.keys(options.servers);
  if (!serverNames.length) {
    throw new Error("connectMcpTunnel requires at least one server");
  }
  if (serverNames.length > MAX_LOCAL_MCP_SERVERS) {
    throw new Error(`connectMcpTunnel supports at most ${MAX_LOCAL_MCP_SERVERS} servers`);
  }
  const seenLower = new Set<string>();
  for (const name of serverNames) {
    if (!isValidTunnelServerName(name)) {
      throw new Error(`Invalid MCP tunnel server name "${name}"`);
    }
    const lower = name.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`Duplicate MCP tunnel server name "${name}"`);
    }
    seenLower.add(lower);
  }

  const controller = new AbortController();
  const mcpSessionIds = new Map<string, string>();
  const reinitInFlight = new Map<string, Promise<void>>();
  const activeTasks = new Set<Promise<void>>();
  let running: Promise<void> | undefined;

  async function postToHttpUpstream(
    serverName: string,
    spec: HttpMcpTunnelTarget,
    message: Record<string, unknown>,
    signal: AbortSignal,
    timeoutMs = UPSTREAM_TIMEOUT_MS,
  ): Promise<Record<string, unknown> | undefined> {
    const isInit = message.method === "initialize";
    const headers = new Headers(spec.headers);
    headers.set("content-type", "application/json");
    headers.set("accept", "application/json, text/event-stream");
    const sid = isInit ? undefined : mcpSessionIds.get(serverName);
    if (sid) headers.set("mcp-session-id", sid);
    else headers.delete("mcp-session-id");

    const response = await fetchImpl(spec.url, {
      method: "POST",
      headers,
      redirect: "error",
      body: JSON.stringify(message),
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    const nextSid = response.headers.get("mcp-session-id");
    if (nextSid) mcpSessionIds.set(serverName, nextSid);
    else if (isInit && response.ok) mcpSessionIds.delete(serverName);
    if (response.status === 404 && sid && mcpSessionIds.get(serverName) === sid) {
      mcpSessionIds.delete(serverName);
    }
    if (response.status === 202 || response.status === 204) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    if (!response.ok) {
      const errText = await readBoundedText(response, 4096).catch(() => "");
      throw new UpstreamHttpError(
        response.status,
        `Local MCP "${serverName}" HTTP ${response.status}: ${errText.slice(0, 300)}`,
      );
    }
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream")) {
      return readBoundedSseJsonRpc(response, message.id, maxResponseBytes);
    }
    const text = await readBoundedText(response, maxResponseBytes);
    if (!text.trim()) return undefined;
    return asRecord(JSON.parse(text));
  }

  async function reinitHttpUpstream(
    serverName: string,
    spec: HttpMcpTunnelTarget,
    staleSid: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const currentSid = mcpSessionIds.get(serverName);
    if (currentSid && currentSid !== staleSid) return;
    let pending = reinitInFlight.get(serverName);
    if (!pending) {
      pending = (async () => {
        await postToHttpUpstream(
          serverName,
          spec,
          {
            jsonrpc: "2.0",
            id: `init-${randomUUID()}`,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "nia-mcp-tunnel", version: "1.0.0" },
            },
          },
          signal,
          15_000,
        );
        await postToHttpUpstream(
          serverName,
          spec,
          { jsonrpc: "2.0", method: "notifications/initialized" },
          signal,
          5_000,
        ).catch(() => {});
      })().finally(() => {
        if (reinitInFlight.get(serverName) === pending) {
          reinitInFlight.delete(serverName);
        }
      });
      reinitInFlight.set(serverName, pending);
    }
    await pending;
  }

  async function postResult(
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<void> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const url = `${baseUrl}/api/mcp-tunnel/result`;
    let authRetried = false;
    for (let attempt = 0; ; ) {
      const token = (await options.getToken(deadline)).trim();
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          redirect: "error",
          signal: deadline,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });
      } catch (error) {
        if (
          attempt < RESULT_RETRY_DELAYS_MS.length &&
          !deadline.aborted
        ) {
          await sleep(RESULT_RETRY_DELAYS_MS[attempt]!, undefined, {
            signal: deadline,
          });
          attempt++;
          continue;
        }
        throw error;
      }
      await response.body?.cancel().catch(() => {});
      if (response.ok) return;
      if (response.status === 401 && !authRetried && !deadline.aborted) {
        authRetried = true;
        await options.refreshToken?.().catch(() => {});
        continue;
      }
      if (
        RESULT_RETRY_STATUSES.has(response.status) &&
        attempt < RESULT_RETRY_DELAYS_MS.length &&
        !deadline.aborted
      ) {
        await sleep(RESULT_RETRY_DELAYS_MS[attempt]!, undefined, {
          signal: deadline,
        });
        attempt++;
        continue;
      }
      throw new TunnelHttpError(response.status, "/api/mcp-tunnel/result");
    }
  }

  async function handleRpcCommand(
    cmd: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<void> {
    if (cmd.protocolVersion !== 1 || typeof cmd.requestId !== "string") return;
    const requestId = cmd.requestId;
    const serverName = typeof cmd.serverName === "string" ? cmd.serverName : "";
    const message = asRecord(cmd.message);
    const target = Object.hasOwn(options.servers, serverName)
      ? options.servers[serverName]
      : undefined;
    if (!target || !message) {
      await postResult(
        {
          protocolVersion: 1,
          requestId,
          ok: false,
          error: !target
            ? `Unknown local MCP server "${serverName}"`
            : "Invalid JSON-RPC message",
        },
        signal,
      );
      return;
    }
    const expectsResponse =
      Object.hasOwn(message, "id") &&
      message.id !== undefined &&
      message.id !== null;
    let resultPayload: Record<string, unknown>;
    try {
      let response: Record<string, unknown> | undefined;
      if ("handle" in target) {
        response = await target.handle(message, signal);
      } else {
        const sidBefore = mcpSessionIds.get(serverName);
        try {
          response = await postToHttpUpstream(serverName, target, message, signal);
        } catch (error) {
          if (
            error instanceof UpstreamHttpError &&
            error.status === 404 &&
            message.method !== "initialize"
          ) {
            await reinitHttpUpstream(serverName, target, sidBefore, signal);
            response = await postToHttpUpstream(serverName, target, message, signal);
          } else {
            throw error;
          }
        }
      }
      if (expectsResponse && !response) {
        resultPayload = {
          protocolVersion: 1,
          requestId,
          ok: false,
          error: `Local MCP "${serverName}" returned an empty or non-object JSON-RPC response`,
        };
      } else {
        resultPayload = { protocolVersion: 1, requestId, ok: true, message: response ?? null };
      }
    } catch (error) {
      if (signal.aborted) return;
      resultPayload = {
        protocolVersion: 1,
        requestId,
        ok: false,
        error: formatErr(error).slice(0, 500),
      };
    }
    if (!signal.aborted) {
      await postResult(resultPayload, signal);
    }
  }

  async function run(): Promise<void> {
    const signal = controller.signal;
    const initialDelay = options.reconnectMs ?? 1_000;
    const watchdogMs = options.watchdogMs ?? 45_000;
    let delay = initialDelay;
    let authRetried = false;
    try {
      while (!signal.aborted) {
        const watchdog = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const resetWatchdog = () => {
          clearTimeout(timer);
          if (streamSignal.aborted) return;
          timer = setTimeout(
            () => watchdog.abort(new Error("MCP tunnel stream timed out")),
            watchdogMs,
          );
        };
        const streamSignal = AbortSignal.any([signal, watchdog.signal]);
        resetWatchdog();
        try {
          const token = (await options.getToken(streamSignal)).trim();
          const params = new URLSearchParams({ servers: serverNames.join(",") });
          const response = await fetchImpl(
            `${baseUrl}/api/mcp-tunnel/stream?${params.toString()}`,
            {
              method: "GET",
              redirect: "error",
              signal: streamSignal,
              headers: {
                Authorization: `Bearer ${token}`,
                Accept: "text/event-stream",
              },
            },
          );
          if (!response.ok || !response.body) {
            await response.body?.cancel().catch(() => {});
            throw new TunnelHttpError(response.status, "/api/mcp-tunnel/stream");
          }
          const ct = (response.headers.get("content-type") ?? "").toLowerCase();
          if (!ct.includes("text/event-stream")) {
            await response.body.cancel().catch(() => {});
            throw new Error(`Unexpected MCP tunnel content-type "${ct || "none"}"`);
          }
          authRetried = false;
          delay = initialDelay;
          const monitored = response.body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, ctrl) {
                resetWatchdog();
                ctrl.enqueue(chunk);
              },
            }),
            { signal: streamSignal },
          );
          for await (const frame of parseTunnelSse(monitored)) {
            if (streamSignal.aborted) break;
            const task = handleRpcCommand(frame.payload, signal)
              .catch((err) => {
                if (!signal.aborted) {
                  options.onError?.(
                    err instanceof Error ? err : new Error(formatErr(err)),
                  );
                }
              })
              .finally(() => activeTasks.delete(task));
            activeTasks.add(task);
          }
        } catch (error) {
          if (!signal.aborted) {
            if (
              error instanceof TunnelHttpError &&
              (error.status === 403 || error.status === 404)
            ) {
              options.onError?.(error);
              return;
            }
            if (error instanceof TunnelHttpError && error.status === 401) {
              if (authRetried) {
                options.onError?.(error);
                return;
              }
              authRetried = true;
              try {
                await options.refreshToken?.();
              } catch (refreshErr) {
                if (!signal.aborted) {
                  options.onError?.(
                    refreshErr instanceof Error
                      ? refreshErr
                      : new Error(formatErr(refreshErr)),
                  );
                }
                return;
              }
              if (signal.aborted) break;
              continue;
            }
            options.onError?.(
              error instanceof Error ? error : new Error(formatErr(error)),
            );
          }
        } finally {
          clearTimeout(timer);
          watchdog.abort();
        }
        if (signal.aborted) break;
        await sleep(delay, undefined, { signal }).catch(() => {});
        delay = Math.min(delay * 2, 15_000);
      }
    } finally {
      controller.abort();
      await Promise.allSettled([...activeTasks]);
    }
  }

  return {
    serverNames,
    start: () => (running ??= run()),
    async close() {
      controller.abort();
      await running?.catch(() => {});
    },
  };
}
