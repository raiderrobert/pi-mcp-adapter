import type { CachedTool, DirectToolSpec, McpConfig, MetadataCache } from "./adapter-types.ts";
import type { McpExtensionState } from "./state.ts";
import { namespaceProxyName } from "./mcp-references.ts";

export function gatewayActionList(allowScriptToolSave: boolean): string {
  return allowScriptToolSave
    ? "'install', 'ui-messages', 'auth-start', 'auth-complete', or 'save-script'"
    : "'install', 'ui-messages', 'auth-start', or 'auth-complete'";
}

export function gatewayParameters(allowScriptToolSave: boolean, extraction: boolean) {
  return { type: "object", properties: {
    tool: { type: "string", description: "Tool name to call (e.g., 'xcodebuild_list_sims')" },
    args: { anyOf: [
      { type: "string", description: "Arguments as a JSON string (e.g., '{\"key\": \"value\"}')" },
      { type: "object",
        additionalProperties: true,
        description: 'Arguments as a JSON object (e.g., { "key": "value" })',
      },
    ], description: "Tool arguments as a JSON object, or as a JSON string encoding one" },
    ...(extraction ? { extract: { type: "object",
      additionalProperties: true,
      description: 'With tool: return only these typed values from its result instead of the whole text, e.g. { total: "number", due: { type: "date", description: "Payment due date" } }. Types: text, number, integer, date, time, datetime, duration.<unit>, list, list.number, list.date. The full result is saved to a file.',
    } } : {}),
    connect: { type: "string", description: "Server name to connect (lazy connect + metadata refresh)" },
    describe: { type: "string", description: "Tool name to describe (shows parameters)" },
    instructions: { type: "string", description: "Server name to show that server's usage instructions" },
    search: { type: "string", description: "Search tools by name/description" },
    searchMode: { type: "string", enum: ["lexical", "semantic"], description: "Search backend (default: lexical; semantic ranks tools by meaning with a Pi classifier model)" },
    regex: { type: "boolean", description: "Treat search as regex (default: substring match)" },
    includeSchemas: { type: "boolean", description: "Include parameter schemas in search results (default: true)" },
    limit: { type: "number", minimum: 1, description: "Maximum search results to return (default: 12)" },
    offset: { type: "number", minimum: 0, description: "Search result offset (default: 0)" },
    server: { type: "string", description: "Server name: filters searches, disambiguates calls and describe operations, and optionally names an install" },
    action: { type: "string", description: `Action: ${gatewayActionList(allowScriptToolSave)}` },
    url: { type: "string", description: "MCP endpoint URL for action: 'install'" },
    target: { type: "string", description: "Install target: 'global' (default) or 'project'" },
    cancelTask: { type: "string", description: "Stop a background MCP task by its <server>/<taskId> key" },
  } };
}

export function piDeferredToolFields(spec: DirectToolSpec, config: McpConfig, cache: MetadataCache | null, cachedTools?: ReadonlyMap<string, CachedTool>): Record<string, unknown> {
  const serverCache = cache?.servers[spec.serverName];
  const tool = spec.resourceUri
    ? undefined
    : cachedTools ? cachedTools.get(spec.originalName) : serverCache?.tools?.find((candidate) => candidate.name === spec.originalName);
  const description = config.mcpServers[spec.serverName]?.description?.trim();
  const instructions = serverCache?.instructions;
  const { title: _title, ...annotations } = tool?.annotations ?? {};
  return {
    exposure: "deferred",
    namespace: {
      name: namespaceProxyName(spec.serverName),
      ...(description ? { description } : {}),
      ...(instructions ? { instructions } : {}),
    },
    ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
    // Pi's createMcpResultSchema shape, which codemode renders as CallToolResult<T>.
    outputSchema: {
      type: "object",
      properties: {
        content: { type: "array", items: { type: "object" } },
        ...(tool?.outputSchema !== undefined ? { structuredContent: tool.outputSchema } : {}),
        isError: { type: "boolean" },
        _meta: { type: "object" },
      },
      required: ["content"],
    },
  };
}

export function commandCompletions(prefix: string, earlyConfig: McpConfig, state?: McpExtensionState | null) {
  const normalized = prefix.trimStart();
  const argumentMatch = normalized.match(/^(\S+)\s+(.*)$/);
  if (!argumentMatch) {
    const subcommands = [
      { value: "reconnect", label: "reconnect — Reconnect servers" },
      { value: "tools", label: "tools — List all tools" },
      { value: "prompts", label: "prompts — List all MCP prompts" },
      { value: "tasks", label: "tasks — List and stop background MCP tasks" },
      { value: "setup", label: "setup — Configure MCP servers" },
      { value: "semantic", label: "semantic setup — Choose which servers semantic search may use" },
      { value: "edit", label: "edit — Edit .mcp.json or the global config" },
      { value: "logout", label: "logout — Clear server credentials" },
      { value: "token", label: "token — Manage stored bearer tokens" },
      { value: "disable", label: "disable — Disable a server" },
      { value: "enable", label: "enable — Enable a server" },
      { value: "status", label: "status — Show server status" },
    ].filter(({ value }) => value.startsWith(normalized));
    return subcommands.length > 0 ? subcommands : null;
  }

  const [, subcommand, argumentPrefix] = argumentMatch;
  if (subcommand === "semantic") {
    return "setup".startsWith((argumentPrefix ?? "").trimStart())
      ? [{ value: "semantic setup", label: "setup — Choose which servers semantic search may use" }]
      : null;
  }
  if (subcommand === "tasks") {
    const taskArguments = (argumentPrefix ?? "").trimStart();
    const stopMatch = taskArguments.match(/^stop\s+(.*)$/);
    if (!stopMatch) {
      return "stop".startsWith(taskArguments) ? [{ value: "tasks stop ", label: "stop — Stop a background MCP task" }] : null;
    }
    const keyPrefix = stopMatch[1] ?? "";
    const tasks = (state?.backgroundTasks?.list() ?? [])
      .filter(task => task.key.startsWith(keyPrefix))
      .map(task => ({ value: `tasks stop ${task.key}`, label: `${task.key} (${task.tool})` }));
    return tasks.length > 0 ? tasks : null;
  }
  if (
    (subcommand !== "reconnect" && subcommand !== "logout" && subcommand !== "disable" && subcommand !== "enable" && subcommand !== "token")
    || argumentPrefix === undefined
  ) return null;

  const completionConfig = state?.config ?? earlyConfig;
  if (subcommand === "token") {
    const tokenMatch = argumentPrefix.trimStart().match(/^(set|remove|status)\s+(.*)$/);
    if (!tokenMatch) {
      const actions = ["set", "remove", "status"]
        .filter(action => action.startsWith(argumentPrefix.trimStart()))
        .map(action => ({ value: `token ${action} `, label: `${action} — Bearer token ${action}` }));
      return actions.length > 0 ? actions : null;
    }
    const action = tokenMatch[1] ?? "";
    const serverPrefix = tokenMatch[2] ?? "";
    const servers = Object.keys(completionConfig.mcpServers)
      .filter(serverName => serverName.startsWith(serverPrefix.trimStart()))
      .map(serverName => ({ value: `token ${action} ${serverName}`, label: serverName }));
    return servers.length > 0 ? servers : null;
  }

  const servers = Object.keys(completionConfig.mcpServers)
    .filter((serverName) => serverName.startsWith(argumentPrefix.trimStart()))
    .map((serverName) => ({ value: `${subcommand} ${serverName}`, label: serverName }));
  return servers.length > 0 ? servers : null;
}

export const namespaceParameters = {
  type: "object", required: ["tool"], properties: {
    tool: { type: "string", description: "Underlying MCP tool name to call on this server." },
    args: { type: "object", additionalProperties: true,
      description: "Arguments for the underlying tool. When mcp is available, use mcp({ search: '...' }) to inspect schemas; for unique names use mcp({ describe: 'tool_name' }) with the exact tool name returned by search.",
    },
  },
};
