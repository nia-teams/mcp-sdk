import { describe, it, expect } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectMcpTunnel, loadLocalMcpConfig } from "../src/tunnel/index.js";

describe("mcp-sdk tunnel", () => {
  it("validates local MCP config names, URLs, limits, and headers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-sdk-tunnel-"));
    try {
      const okPath = join(dir, "ok.json");
      await writeFile(
        okPath,
        JSON.stringify({
          mcpServers: {
            "wechat-reply": {
              url: "http://127.0.0.1:18736/mcp",
              headers: { "X-Local": "1" },
            },
          },
        }),
      );
      expect(await loadLocalMcpConfig(okPath)).toEqual({
        "wechat-reply": {
          url: "http://127.0.0.1:18736/mcp",
          headers: { "X-Local": "1" },
        },
      });

      const badName = join(dir, "bad.json");
      await writeFile(
        badName,
        JSON.stringify({ mcpServers: { bad_name: { url: "http://127.0.0.1/mcp" } } }),
      );
      await expect(loadLocalMcpConfig(badName)).rejects.toThrow(/Invalid local MCP server name/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("streams mcp_rpc from /api/mcp-tunnel/stream, preserves _meta, and posts results", async () => {
    const results: Record<string, unknown>[] = [];
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let initCalls = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/mcp-tunnel/stream")) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            controller.enqueue(
              new TextEncoder().encode(
                `event: mcp_rpc\ndata: ${JSON.stringify({
                  protocolVersion: 1,
                  requestId: "11111111-1111-4111-8111-111111111111",
                  serverName: "wechat-reply",
                  message: {
                    jsonrpc: "2.0",
                    id: "nia_1",
                    method: "tools/call",
                    params: { name: "ping", _meta: { "nia/confirmationToken": "raw-jwt" } },
                  },
                })}\n\n`,
              ),
            );
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.includes("/api/mcp-tunnel/result")) {
        results.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      // Upstream local HTTP MCP
      const body = JSON.parse(String(init?.body));
      const headers = new Headers(init?.headers);
      if (body.method === "initialize") {
        initCalls++;
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }),
          { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s2" } },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response("", { status: 202 });
      }
      if (headers.get("mcp-session-id") !== "s2") {
        return new Response("expired", { status: 404 });
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { echo: body.params } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const tunnel = connectMcpTunnel({
      baseUrl: "https://nia.example",
      getToken: () => "tok-1",
      servers: { "wechat-reply": { url: "http://127.0.0.1:18736/mcp" } },
      fetchImpl,
    });
    const run = tunnel.start();
    const deadline = Date.now() + 3_000;
    while (!results.length && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    streamController?.close();
    await tunnel.close();
    await run;

    expect(initCalls).toBe(1);
    expect(results).toEqual([
      {
        protocolVersion: 1,
        requestId: "11111111-1111-4111-8111-111111111111",
        ok: true,
        message: {
          jsonrpc: "2.0",
          id: "nia_1",
          result: { echo: { name: "ping", _meta: { "nia/confirmationToken": "raw-jwt" } } },
        },
      },
    ]);
  });
});
