import type { AgentToolResult, ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RenderTheme } from "./tool-result-renderer.ts";
import type { Component } from "@earendil-works/pi-tui";
import type { McpRuntimeRegistrationRequest, McpRuntimeSnapshotRequest, McpRuntimeToolCallRequest, McpServerRegistration } from "./index.ts";
import type { McpProtocol, McpProtocolDefinition } from "./runtime-protocol.ts";

type Handler = (...args: unknown[]) => unknown;
type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type Renderers = typeof import("./tool-result-renderer.ts");
let renderers: Renderers | undefined;
let loadingRenderers: Promise<Renderers> | undefined;

function render(context: { invalidate(): void }, create: (module: Renderers) => Component): Component {
  if (renderers) return create(renderers);
  let component: Component | undefined;
  loadingRenderers ??= import("./tool-result-renderer.ts");
  void loadingRenderers.then(module => {
    renderers = module;
    component = create(module);
    context.invalidate();
  }).catch(() => { loadingRenderers = undefined; });
  return {
    invalidate: () => component?.invalidate(),
    render: width => component?.render(width) ?? [],
  };
}

export default async function bootstrap(pi: ExtensionAPI) {
  const support = await import("./startup.bundle.js");
  const modern = typeof pi.registerMcpServer === "function";
  const initial = support.readStartupConfig(process.cwd(), modern);
  if (!initial) return (await import("./index.ts")).default(pi);
  const { config, path, keys } = initial;
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, Command>();
  const tools = new Map<string, ToolDefinition>();
  const names = new Map<string, ToolDefinition>();
  const stubs = new Set<string>();
  const subscriptions = new Map<string, Handler>();
  const calls = new Map<string, [unknown, ExtensionContext]>();
  let session: [unknown, ExtensionContext] | undefined;
  let releaseWarnings: (() => void) | undefined;
  let activated: Promise<void> | undefined;
  let installed = false;
  let generation = 0;
  let announced = false;
  let stopped = false;
  let refresh = false;

  function activate() {
    if (stopped) return Promise.reject(new Error("MCP session has ended"));
    if (activated) return activated;
    const current = generation;
    activated = import("./index.ts").then(async runtime => {
      if (generation !== current) throw new Error("MCP session changed before initialization");
      let registering = true;
      const api = Object.assign(Object.create(pi), {
        registerFlag: () => {},
        registerShortcut: () => {},
        on: (name: string, handler: Handler) => handlers.set(name, handler),
        events: Object.assign(Object.create(pi.events), {
          on: (name: string, handler: Handler) => subscriptions.set(name, handler),
        }),
        registerCommand(name: string, command: Command) {
          commands.set(name, command);
          if (!stubs.has(name)) pi.registerCommand(name, command);
        },
        getAllTools() {
          const all = pi.getAllTools();
          return registering ? all.filter(tool => !names.has(tool.name)) : all;
        },
        registerTool(tool: ToolDefinition) {
          tools.set(tool.name, tool);
          if (!registering || refresh || !names.has(tool.name)) pi.registerTool(tool);
        },
      });
      runtime.installMcpAdapter(api, {}, announced);
      const unregister = (pi as ExtensionAPI & { unregisterTool?: (name: string) => boolean }).unregisterTool;
      const removed = [...names.keys()].filter(name => !tools.has(name) && !unregister?.(name));
      for (const name of removed) {
        const stub = names.get(name);
        if (stub && modern) pi.registerTool({ ...stub, exposure: "hidden" });
      }
      if (removed.length && session) pi.setActiveTools(pi.getActiveTools().filter(name => !removed.includes(name)));
      names.clear();
      registering = false;
      installed = true;
      releaseWarnings?.();
      releaseWarnings = undefined;
      for (const [name, entry] of pending) {
        entry.registration = runtime.registerMcpServer({ pi: api, name, definition: entry.definition });
      }
      pending.clear();
      if (session) {
        await handlers.get("session_start")?.(...session);
        if (generation !== current) throw new Error("MCP session changed during initialization");
        for (const call of calls.values()) await handlers.get("tool_call")?.(...call);
      }
      calls.clear();
    }).catch(error => {
      if (!installed && current === generation) activated = undefined;
      throw error;
    });
    return activated;
  }

  const pending = new Map<string, { definition: McpRuntimeRegistrationRequest["definition"]; registration?: McpServerRegistration }>();
  const register = "pi-mcp-adapter:runtime-register:v1";
  const snapshot = "pi-mcp-adapter:runtime-snapshot:v1";
  const call = "pi-mcp-adapter:runtime-tool-call:v1";
  const protocol = "pi-mcp-adapter:protocol:v1";
  const protocols = new Set<string>();
  pi.events.on(register, raw => {
    if (installed) return subscriptions.get(register)?.(raw);
    if (!raw || typeof raw !== "object") return;
    const request = raw as McpRuntimeRegistrationRequest;
    if (request.result !== undefined) return;
    try {
      const { name, definition } = request;
      if (request.version !== 1 || typeof name !== "string" || !name.trim() || !definition || typeof definition !== "object" || Array.isArray(definition)) throw new Error("Invalid MCP runtime registration");
      if (Object.hasOwn(config.mcpServers, name) || pending.has(name) || (modern && pi.getMcpServers().some(server => server.name === name))) throw new Error(`MCP server "${name}" is already registered`);
      const entry: { definition: typeof definition; registration?: McpServerRegistration } = { definition: structuredClone(definition) };
      pending.set(name, entry);
      request.result = { ok: true, registration: { async dispose() {
        if (pending.get(name) === entry) pending.delete(name);
        await entry.registration?.dispose();
      } } };
      if (session) void activate().catch(error => console.error("MCP registration failed", error));
    } catch (error) {
      request.result = { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
    }
  });
  pi.events.on(snapshot, raw => {
    if (installed) return subscriptions.get(snapshot)?.(raw);
    if (!raw || typeof raw !== "object") return;
    const request = raw as McpRuntimeSnapshotRequest;
    const reason = pending.has(request.name) ? "is unavailable because the adapter has no active state" : "is not registered or has been disposed";
    request.result ??= { ok: false, error: new Error(`MCP runtime server "${request.name}" ${reason}`) };
  });
  pi.events.on(call, raw => {
    if (installed) return subscriptions.get(call)?.(raw);
    if (!raw || typeof raw !== "object") return;
    const request = raw as McpRuntimeToolCallRequest;
    if (request.result !== undefined) return;
    const forwarded = { ...request };
    request.result = activate().then(() => {
      subscriptions.get(call)?.(forwarded);
      if (!forwarded.result) throw new Error("No active MCP session");
      return forwarded.result;
    }).catch(error => ({ ok: false, error: error instanceof Error ? error : new Error(String(error)) }));
  });
  pi.events.on(protocol, raw => {
    if (!raw || typeof raw !== "object") return;
    const request = raw as { version: number; definition: McpProtocolDefinition; result?: McpProtocol; error?: Error };
    if (request.result || request.error) return;
    try {
      if (request.version !== 1) throw new Error("Invalid MCP protocol registration version");
      request.definition = support.validateProtocol(request.definition);
    } catch (error) {
      request.error = error instanceof Error ? error : new Error(String(error));
      return;
    }
    const namespace = request.definition.namespace;
    if (protocols.has(namespace)) {
      request.error = new Error("MCP protocol already registered: " + namespace);
      return;
    }
    if (installed) return subscriptions.get(protocol)?.(raw);
    const forwarded = { ...request };
    protocols.add(namespace);
    let disposed = false;
    request.result = {
      async connect(name) {
        await activate();
        if (disposed) throw new Error("MCP protocol registration disposed");
        if (!forwarded.result) subscriptions.get(protocol)?.(forwarded);
        if (!forwarded.result) throw forwarded.error ?? new Error("MCP protocol registration failed");
        return forwarded.result.connect(name);
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        protocols.delete(namespace);
        forwarded.result?.dispose();
      },
    };
  });

  function command(name: string, description: string, complete?: Command["getArgumentCompletions"]) {
    stubs.add(name);
    pi.registerCommand(name, {
      description,
      ...(complete ? { getArgumentCompletions: (prefix: string) => (commands.get(name)?.getArgumentCompletions ?? complete)(prefix) } : {}),
      async handler(args, ctx) {
        await activate();
        const resolved = commands.get(name);
        if (!resolved) throw new Error("MCP command is no longer available: " + name);
        return resolved.handler(args, ctx);
      },
    });
  }

  pi.registerFlag("mcp-config", { type: "string", description: "Path to MCP config file" });
  pi.registerFlag("mcp-project-servers", { type: "string", description: 'Set to "allow" to start unapproved project MCP servers in a trusted project without asking, for this process only' });
  for (const key of keys) pi.registerShortcut(key, {
    description: "Open the MCP panel",
    handler: () => pi.sendUserMessage("/mcp-adapter", { expandPromptTemplates: true }),
  });
  for (const name of ["mcp", "mcp-adapter"]) command(name, "Show MCP server status", prefix => support.commandCompletions(prefix, config));
  command("mcp-auth", "Authenticate with an MCP server (OAuth)");

  const { tools: definitions, prompts, needsDiscovery, advisory, inactive, namespaces, missingNamespaces, version, expires } = support.startupSurface(config, modern);
  const servers = new Map(namespaces.map(spec => [spec.toolName, spec.serverName]));
  const settings = config.settings;
  for (const definition of definitions) {
    const { name } = definition;
    const server = servers.get(name);
    const tool: ToolDefinition = {
      ...definition,
      parameters: definition.parameters as ToolDefinition["parameters"],
      renderShell: settings?.toolResultRendering === "boxed" ? "default" : "self",
      renderCall: (args, theme, context) => render(context, module => {
        const options = module.resolveMcpToolRenderOptions(settings);
        const input = args as Record<string, unknown>;
        if (name === "mcp" || server) return module.createMcpProxyToolCallRenderer(options)(server ? { ...input, server } : input, theme as RenderTheme, context);
        return module.createMcpDirectToolCallRenderer(name, options)(input, theme as RenderTheme, context);
      }),
      renderResult: (result, options, theme, context) => render(context, module =>
        module.createMcpToolResultRenderer(module.resolveMcpToolRenderOptions(settings))(result as AgentToolResult<Record<string, unknown>>, options, theme as RenderTheme, context)),
      async execute(...args) {
        await activate();
        const resolved = tools.get(name);
        if (!resolved) throw new Error("MCP tool is no longer available: " + name);
        return resolved.execute(...args);
      },
    };
    names.set(name, tool);
    pi.registerTool(tool);
  }

  function holdInactive() {
    if (installed) return handlers.get("before_agent_start")?.();
    if (!inactive.length) return;
    const active = pi.getActiveTools();
    const next = active.filter(name => !inactive.includes(name));
    if (active.length !== next.length) pi.setActiveTools(next);
  }
  pi.on("before_agent_start", () => { holdInactive(); });
  pi.on("resources_discover", async (event, ctx) => {
    if (!installed && !support.readStartupConfig(event.cwd, modern)) await activate();
    return handlers.get("resources_discover")?.(event, ctx) as { skillPaths: string[] } | undefined;
  });
  pi.on("session_start", async (event, ctx) => {
    generation++;
    stopped = false;
    session = [event, ctx];
    if (installed) {
      activated = Promise.resolve(handlers.get("session_start")?.(event, ctx)).then(() => undefined);
      return activated;
    }
    activated = undefined;
    const current = support.readStartupConfig(ctx.cwd, modern);
    refresh = version !== support.cacheVersion() || Date.now() >= expires || !current || JSON.stringify(current.config) !== JSON.stringify(config);
    if (needsDiscovery || pending.size || refresh || !current
      || (modern && (pi.getMcpServers().length || (ctx.hasUI && current.auth)))
      || (ctx.mode === "tui" && ctx.hasUI && support.pendingTasksFromBranch(ctx.sessionManager.getBranch(), ctx.sessionManager.getSessionId()).length)) {
      return activate();
    }
    holdInactive();
    if (ctx.mode === "tui") releaseWarnings ??= support.routeSdkWarningsToLog();
    if (!path) void support.showUpgradeNotice(ctx).catch(error => console.error("MCP upgrade notice failed", error));
    if (ctx.hasUI) {
      for (const notice of support.getLegacyMcpMigrationNotices(ctx.cwd, path)) ctx.ui.notify(notice, "warning");
      if (advisory) ctx.ui.notify(advisory, "warning");
    } else if (advisory) console.warn(advisory);
    if (!announced) {
      for (const prompt of prompts) command(prompt.name, prompt.description, prompt.complete);
      announced = true;
    }
    const status = support.formatMcpFooterStatus(config, current.enabledCount, Object.keys(config.mcpServers).length - current.enabledCount, 0);
    ctx.ui?.setStatus("mcp", status && ctx.hasUI && ctx.ui.theme?.fg ? ctx.ui.theme.fg("accent", status) : status);
  });
  pi.on("session_shutdown", async (event, ctx) => {
    generation++;
    stopped = true;
    session = undefined;
    calls.clear();
    releaseWarnings?.();
    releaseWarnings = undefined;
    await handlers.get("session_shutdown")?.(event, ctx);
  });
  pi.on("session_tree", async (event, ctx) => { await handlers.get("session_tree")?.(event, ctx); });
  pi.on("input", async (event, ctx) => { await handlers.get("input")?.(event, ctx); });
  pi.on("tool_result", event => support.toolErrorOverride(event.details));
  if (modern) {
    pi.on("mcp_servers_change", async (event, ctx) => {
      if (!installed && session) await activate();
      await handlers.get("mcp_servers_change")?.(event, ctx);
    });
    pi.on("tool_call", async (event, ctx) => {
      if (installed) return void await handlers.get("tool_call")?.(event, ctx);
      calls.set(event.toolCallId, [event, ctx]);
      if (names.has(event.toolName)) return activate();
      if (missingNamespaces.length && process.env.MCP_DIRECT_TOOLS !== "__none__") {
        const tool = pi.getAllTools().find(candidate => candidate.name === event.toolName);
        const reaches = (tool as { reachesTools?: (input: unknown) => unknown } | undefined)?.reachesTools;
        let reach: unknown;
        try { reach = reaches?.(event.input); } catch { return; }
        if (Array.isArray(reach) && reach.some(word => typeof word === "string" &&
          missingNamespaces.some(prefix => word === prefix || word.startsWith(prefix + "__")))) await activate();
      }
    });
    pi.on("tool_execution_end", (event, ctx) => {
      calls.delete(event.toolCallId);
      handlers.get("tool_execution_end")?.(event, ctx);
    });
    pi.on("agent_end", (event, ctx) => {
      calls.clear();
      handlers.get("agent_end")?.(event, ctx);
    });
  }
}
