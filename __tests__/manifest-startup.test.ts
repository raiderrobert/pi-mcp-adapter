import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { computeServerHash } from "../metadata-cache.ts";

it.each(["mcp.json", "mcp-adapter.json"])("registers cached %s tools without loading the runtime or Pi renderers", async filename => {
  vi.resetModules();
  const dir = mkdtempSync(join(tmpdir(), "mcp-manifest-"));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  vi.stubEnv("PI_CODING_AGENT_DIR", dir);
  const stdio = { command: "unused", lifecycle: "lazy", directTools: true, exposure: "direct" };
  const remote = { url: "https://example.test/mcp" };
  const mcpServers = { demo: stdio, ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => ["remote" + i, remote])) };
  writeFileSync(join(dir, filename), JSON.stringify({ mcpServers }));
  writeFileSync(join(dir, "mcp-cache.json"), JSON.stringify({
    version: 1, servers: Object.fromEntries(Object.entries(mcpServers).map(([name, definition]) => [
      name, { configHash: computeServerHash(definition), cachedAt: Date.now(), tools: [{ name: "lookup", description: "Lookup" }], resources: [] },
    ])),
  }));
  const loaded = new Set<string>();
  for (const name of ["../index.ts", "../tool-result-renderer.ts", "@earendil-works/pi-tui", "@earendil-works/pi-coding-agent", "typebox/value", "smol-toml"]) {
    vi.doMock(name, async original => { loaded.add(name); return original(); });
  }
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const pi = {
    events: { on: vi.fn(), emit: vi.fn() },
    on: handlers.set.bind(handlers), registerCommand: commands.set.bind(commands),
    registerTool: (tool: { name: string }) => tools.set(tool.name, tool),
    registerFlag: vi.fn(), registerShortcut: vi.fn(), registerMcpServer: vi.fn(),
    getFlag: vi.fn(), getMcpServers: () => [], getAllTools: () => Array.from(tools.values()),
    getActiveTools: () => [], setActiveTools: vi.fn(),
  } as unknown as ExtensionAPI;
  const ctx = { cwd: dir, mode: "print", hasUI: false, sessionManager: { getBranch: () => [] }, ui: { setStatus: vi.fn(), notify: vi.fn() } };
  const entry = JSON.parse(readFileSync("package.json", "utf8")).pi.extensions[0];
  await (await import(new URL("../" + entry, import.meta.url).href)).default(pi);
  await handlers.get("session_start")({}, ctx);
  expect(loaded).toEqual(new Set());
  expect(tools.has("demo_lookup")).toBe(true);
  expect(tools.has("mcp__remote0")).toBe(true);
  expect(tools.get("mcp__remote0__lookup").exposure).toBe("deferred");
  expect(commands.has("mcp-auth")).toBe(true);
  expect(ctx.ui.setStatus).toHaveBeenCalledWith("mcp", expect.stringContaining("9 servers"));
  if (filename === "mcp.json") {
    const invalidate = vi.fn();
    const component = tools.get("demo_lookup").renderCall({}, undefined, { invalidate, state: {}, isError: false });
    await vi.waitFor(() => expect(invalidate).toHaveBeenCalled());
    expect(component.render(100).join("")).toContain("demo_lookup");
    expect(loaded.has("../index.ts")).toBe(false);
    await commands.get("mcp").handler("status", ctx);
  } else {
    const result = await tools.get("mcp").execute("status", {}, undefined, undefined, ctx);
    expect(result.content[0].text).toContain("demo");
  }
  expect(loaded).toContain("../index.ts");
  expect(tools.has("mcp__remote0__lookup")).toBe(true);
  await handlers.get("session_shutdown")({}, ctx);
}, 30_000);
