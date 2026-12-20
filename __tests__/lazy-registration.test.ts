import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

afterEach(() => {
  vi.unstubAllEnvs();
});

it.each(["tool", "command", "idle"])("loads the SDK only on first use: %s", async operation => {
  vi.resetModules();
  const loaded = new Set<string>();
  vi.doMock("@modelcontextprotocol/client", async original => {
    loaded.add("client");
    return original();
  });
  vi.doMock("zod", async original => {
    loaded.add("zod");
    return original();
  });
  vi.doMock("@earendil-works/pi-coding-agent", async original => {
    loaded.add("host");
    return original();
  });
  vi.doMock("../mcp-auth-flow.ts", async original => {
    loaded.add("oauth");
    return original();
  });
  const demo = { command: "unused", lifecycle: "lazy" as const, directTools: true };
  const agentDir = mkdtempSync(join(tmpdir(), "mcp-lazy-"));
  onTestFinished(() => rmSync(agentDir, { recursive: true, force: true }));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const { computeServerHash, getMetadataCachePath } = await import("../metadata-cache.ts");
  const entry = { configHash: computeServerHash(demo), cachedAt: Date.now(), tools: [{ name: "lookup" }], resources: [] };
  if (operation !== "idle") {
    writeFileSync(getMetadataCachePath(), JSON.stringify({ version: 1, servers: { demo: entry } }));
  }
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const pi = {
    events: { on: vi.fn(), emit: vi.fn() },
    on: handlers.set.bind(handlers),
    registerFlag: vi.fn(),
    registerShortcut: vi.fn(),
    registerCommand: commands.set.bind(commands),
    registerTool: (tool: { name: string }) => tools.set(tool.name, tool),
    getAllTools: () => [],
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: process.cwd(), mode: "print", hasUI: false,
    sessionManager: { getBranch: () => [] },
    ui: { setStatus: vi.fn(), notify: vi.fn() },
  };
  const { createMcpAdapter } = await import("../index.ts");
  createMcpAdapter({ config: { mcpServers: operation === "idle" ? {} : { demo } } })(pi);
  try {
    expect(tools.has("mcp")).toBe(true);
    expect(tools.has("demo_lookup")).toBe(operation !== "idle");
    expect(commands.has("mcp")).toBe(true);
    expect(loaded).toEqual(new Set());
    await handlers.get("session_start")({}, ctx);
    expect(loaded).toEqual(new Set());
    if (operation === "idle") return;
    if (operation === "tool") {
      const result = await tools.get("mcp").execute("status", {}, undefined, undefined, ctx);
      expect(result.details?.error).toBeUndefined();
      expect(result.content[0].text).toContain("demo");
    } else {
      await commands.get("mcp").handler("status", ctx);
    }
    expect(loaded).toContain("client");
    expect(loaded).toContain("oauth");
    expect(loaded).toContain("zod");
  } finally {
    await handlers.get("session_shutdown")({}, ctx);
  }
}, 30_000);

it("shares only unchanged startup metadata and ignores disk metadata with no enabled servers", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "mcp-startup-"));
  onTestFinished(() => rmSync(agentDir, { recursive: true, force: true }));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const { getMetadataCachePath, loadMetadataCache } = await import("../metadata-cache.ts");
  const cachePath = getMetadataCachePath();
  const startup = { config: { mcpServers: { demo: { command: "demo" } } } };
  writeFileSync(cachePath, JSON.stringify({ version: 1, servers: { demo: { tools: [] } } }));
  const cache = loadMetadataCache(startup);
  expect(cache?.servers.demo).toBeDefined();
  expect(loadMetadataCache(startup)).toBe(cache);
  expect(loadMetadataCache({ config: { mcpServers: {} } })?.servers).toEqual({});
  writeFileSync(cachePath, JSON.stringify({ version: 1, servers: {} }));
  expect(loadMetadataCache(startup)?.servers).toEqual({});
});
