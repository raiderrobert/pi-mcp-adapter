import { loadMcpConfig, setPiMcpConfigEnabled, getPiMcpAuthPath } from "./config.ts";
import { hasProjectScriptToolDefinitions, hasProjectServerDefinitions, loadedScriptToolIssues } from "./project-server-trust.ts";
import { getConfigPathFromArgv } from "./utils.ts";
import { isServerDisabled, type McpConfig } from "./adapter-types.ts";
import { loadMetadataCache, isServerCacheValid, parseDirectToolSelectors } from "./metadata-cache.ts";
import { buildProxyDescription, resolveDirectTools, getLargeDirectToolsAdvisory } from "./direct-tool-surface.ts";
import { resolveDeferredToolSpecs } from "./deferred-tool-surface.ts";
import { resolveNamespaceProxyTools } from "./namespace-tools.ts";
import { namespaceProxyName } from "./mcp-references.ts";
import { isExecutorCatalogEntry } from "./executor-catalog.ts";
import { isExtractionConfigured } from "./extraction-settings.ts";
import { piDeferredToolFields, gatewayParameters, namespaceParameters } from "./registration-fields.ts";
import { normalizeDirectToolInputSchema, truncateAtWord } from "./utils.ts";
import { resolveCachedPrompts, completePromptArgs, buildCommandDescription } from "./prompts.ts";
import { getAgentPath } from "./agent-dir.ts";
import { readPanelOpenKeys } from "./panel-keys.ts";
import { existsSync, statSync } from "node:fs";

export { validateProtocol } from "./runtime-protocol.ts";
export { commandCompletions } from "./registration-fields.ts";
export { formatMcpFooterStatus } from "./utils.ts";
export { getLegacyMcpMigrationNotices } from "./config.ts";
export { pendingTasksFromBranch } from "./task-entries.ts";
export { showUpgradeNotice } from "./upgrade-notice.ts";
export { routeSdkWarningsToLog } from "./sdk-warnings.ts";
export { toolErrorOverride } from "./error-signal.ts";

export function readStartupConfig(cwd: string, modern: boolean) {
  setPiMcpConfigEnabled(modern);
  const path = getConfigPathFromArgv();
  const config = loadMcpConfig(path, cwd);
  if (hasProjectServerDefinitions(config) || hasProjectScriptToolDefinitions(config)
    || config.claudePlugins || Object.keys(config.scriptTools ?? {}).length || loadedScriptToolIssues(config).length
    || config.settings?.strictDirectToolArguments || config.settings?.disableProxyTool) return;
  const enabled = Object.entries(config.mcpServers).filter(([, definition]) => !isServerDisabled(definition));
  if (enabled.some(([, definition]) => definition.lifecycle === "eager" || definition.lifecycle === "keep-alive")) return;
  return { config, path, enabledCount: enabled.length, keys: readPanelOpenKeys(getAgentPath("keybindings.json")), auth: existsSync(getPiMcpAuthPath()) };
}

export function cacheVersion() {
  const file = statSync(getAgentPath("mcp-cache.json"), { bigint: true, throwIfNoEntry: false });
  return file && `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
}

export function startupSurface(config: McpConfig, modern: boolean) {
  const version = cacheVersion();
  let expires = Infinity;
  const cache = loadMetadataCache({ config });
  const raw = process.env.MCP_DIRECT_TOOLS;
  const selectors = raw?.split(",").map(s => s.trim()).filter(Boolean);
  const overrides = raw === "__none__" ? { servers: new Set<string>(), tools: new Map<string, Set<string>>() }
    : selectors ? parseDirectToolSelectors(selectors) : null;
  const missingNamespaces: string[] = [];
  let needsDiscovery = false;
  for (const [name, definition] of Object.entries(config.mcpServers)) {
    if (isServerDisabled(definition)) continue;
    const entry = cache?.servers[name];
    if (!entry || !isServerCacheValid(entry, definition)) {
      missingNamespaces.push(namespaceProxyName(name));
      if (!config.settings?.deferWithMissingMetadata || (raw !== undefined && raw !== "__none__")) needsDiscovery = true;
    } else {
      if (raw !== "__none__" && !entry.executorApps && isExecutorCatalogEntry(entry)) needsDiscovery = true;
      if (typeof entry.ttlMs === "number" && entry.ttlMs > 0) expires = Math.min(expires, entry.cachedAt + entry.ttlMs);
    }
  }
  const reserved = new Set<string>();
  const direct = raw === "__none__" ? [] : resolveDirectTools(config, cache, config.settings?.toolPrefix ?? "server", selectors, new Set(), reserved);
  const deferred = modern && raw !== "__none__" ? resolveDeferredToolSpecs(config, cache, {
    names: new Set([...reserved, ...Object.keys(config.mcpServers).map(namespaceProxyName)]),
    directTools: direct, owners: new Map(),
  }) : [];
  const namespaces = resolveNamespaceProxyTools(config, cache, overrides, reserved, new Set());
  const prompts = config.settings?.deferWithMissingMetadata ? [] : resolveCachedPrompts(config, cache).map(spec => ({
    name: spec.commandName, description: buildCommandDescription(spec),
    complete: (prefix: string) => completePromptArgs(spec, prefix),
  }));
  const cachedTools = new Map(Object.entries(cache?.servers ?? {}).map(([server, entry]) => [server, new Map((entry.tools ?? []).map(tool => [tool.name, tool]))]));
  const tools = [
    ...[...direct, ...deferred].map(spec => {
      const hidden = "name" in spec;
      return {
        name: hidden ? String(spec.name) : spec.prefixedName,
        label: "MCP: " + spec.originalName,
        description: spec.description || "(no description)",
        ...(hidden ? {} : { promptSnippet: truncateAtWord(spec.description, 100) || "MCP tool from " + spec.serverName }),
        parameters: normalizeDirectToolInputSchema(spec.inputSchema),
        ...(hidden || (modern && spec.lazy) ? piDeferredToolFields(spec, config, cache, cachedTools.get(spec.serverName)) : {}),
      };
    }),
    ...namespaces.map(spec => ({
      name: spec.toolName, label: "MCP: " + spec.serverName, description: spec.description,
      promptSnippet: "MCP namespace proxy for " + spec.serverName, parameters: namespaceParameters,
      ...(modern ? { reachesTools: () => [spec.toolName] } : {}),
    })),
    {
      name: "mcp", label: "MCP", description: buildProxyDescription(config),
      promptSnippet: "MCP gateway — install by URL, status, search, describe, auth, and single MCP tool calls",
      parameters: gatewayParameters(config.settings?.allowScriptToolSave !== false, isExtractionConfigured(config.settings)),
      ...(modern ? { reachesTools: () => "all" as const } : {}),
    },
  ];
  return { tools, prompts, needsDiscovery, namespaces, missingNamespaces, version, expires, advisory: getLargeDirectToolsAdvisory(config, direct),
    inactive: modern ? [] : direct.filter(spec => spec.lazy).map(spec => spec.prefixedName) };
}
