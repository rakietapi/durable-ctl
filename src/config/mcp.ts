// MCP catalog (transport only) + per-agent bindings (credential + curation).
//
// `config/mcp.local.json` describes servers: url, prefix, timeouts, auth mode. It knows nothing about agents.
// `config/agents.local.json` binds a server to an agent: `agents.<name>.mcps.<server>` with its own token and its
// own include/exclude. A server with no binding exposes nothing; a binding with no credential loses its tools.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT } from "./root.ts";
import type { AgentMcpSettings, AgentsFile } from "./agents.ts";
import { matchesAny, objectOf, optionalString, positiveInt, readJsonFile } from "./json.ts";

export const DEFAULT_MCP_TIMEOUT_MS = 30_000;
export const DEFAULT_MCP_MAX_RESULT_CHARS = 8_000;
export const MCP_DISCOVERY_TIMEOUT_MS = 5_000;

export type McpServerDefinition = {
	name: string;
	url: string;
	prefix: string;
	timeoutMs: number;
	maxResultChars: number;
	useCacheWhenDown: boolean;
	/** "none": the server takes no credential (no Authorization header at all). */
	auth: "none" | "bearer";
};

export type McpAgentAccess = {
	/** Resolved credential; undefined when the agent declared none. */
	token: string | undefined;
	include: readonly string[];
	exclude: readonly string[];
};

export type McpBinding = { server: McpServerDefinition; access: McpAgentAccess };

/** agent → server name → binding. */
export type McpBindings = Record<string, Record<string, McpBinding>>;

export type McpConfig = { source?: string; servers: McpServerDefinition[] };

export function mcpConfigPath(): string {
	const fromEnv = process.env.MCP_CONFIG?.trim();
	return fromEnv ? resolve(ROOT, fromEnv) : resolve(ROOT, "config", "mcp.local.json");
}

function parseServer(name: string, raw: unknown, where: string): McpServerDefinition {
	const entry = objectOf(raw, where);
	const url = optionalString(entry.url, `${where}.url`) ?? "";
	if (!/^https?:\/\/[^\s]+$/i.test(url)) throw new Error(`${where}.url deve ser http(s)://…`);
	const auth = optionalString(entry.auth, `${where}.auth`);
	if (auth !== undefined && auth !== "none" && auth !== "bearer") throw new Error(`${where}.auth deve ser "none" ou "bearer"`);
	return {
		name,
		url,
		prefix: optionalString(entry.prefix, `${where}.prefix`) ?? name,
		timeoutMs: positiveInt(entry.timeoutMs, `${where}.timeoutMs`, DEFAULT_MCP_TIMEOUT_MS),
		maxResultChars: positiveInt(entry.maxResultChars, `${where}.maxResultChars`, DEFAULT_MCP_MAX_RESULT_CHARS),
		useCacheWhenDown: entry.useCacheWhenDown === true,
		auth: auth ?? "bearer",
	};
}

/** Reads the catalog. Missing file = no MCP; legacy layout = hard error with the migration path. */
export function loadMcpConfig(log: (line: string) => void = console.warn): McpConfig {
	const source = mcpConfigPath();
	if (!existsSync(source)) return { servers: [] };
	const parsed = readJsonFile(source);
	if (parsed === undefined) return { source, servers: [] };
	const raw = objectOf(parsed, `config MCP em ${source}`);
	const serversRaw = raw.servers;
	if (serversRaw === undefined) return { source, servers: [] };
	const map = objectOf(serversRaw, `${source}.servers`);
	const servers: McpServerDefinition[] = [];
	for (const [name, value] of Object.entries(map)) {
		const where = `${source}.servers.${name}`;
		const entry = objectOf(value, where);
		if (entry.agents !== undefined)
			throw new Error(
				`config MCP antiga em ${where}: mova servers.${name}.auth.tokens.<agente> e servers.${name}.agents.<agente> ` +
					`para agents.<agente>.mcps.${name} em config/agents.local.json`,
			);
		if (entry.auth !== undefined && typeof entry.auth === "object")
			throw new Error(
				`config MCP antiga em ${where}.auth: o token agora é do agente (agents.<agente>.mcps.${name}.token). ` +
					`Remova servers.${name}.auth do catálogo.`,
			);
		servers.push(parseServer(name, entry, where));
	}
	return { source, servers };
}

/**
 * Binds servers to agents. The catalog provides transport; the agent config provides the credential and the scope.
 * Inline transport fields in a binding override the catalog (and are logged).
 */
export function loadAgentMcpBindings(
	servers: readonly McpServerDefinition[],
	file: AgentsFile,
	agentNames: readonly string[],
	log: (line: string) => void = console.warn,
): McpBindings {
	const catalog = new Map(servers.map((server) => [server.name, server]));
	const bindings: McpBindings = {};
	const used = new Set<string>();
	for (const agent of agentNames) {
		const entry = file.agents[agent];
		const mcps = entry?.mcps ?? {};
		for (const [name, settings] of Object.entries(mcps)) {
			const server = catalog.get(name);
			const definition = server ? mergeInline(server, settings, agent, log) : inlineServer(name, settings, agent);
			const access: McpAgentAccess = {
				token: settings.token,
				include: settings.include,
				exclude: settings.exclude,
			};
			if (definition.auth === "none") {
				if (settings.token) log(`[mcp] ${agent}/${name}: server sem auth (auth: "none"); token ignorado`);
				access.token = undefined;
			} else if (!access.token) {
				log(`[mcp] ${agent}/${name}: sem credencial, tools omitidas`);
			}
			bindings[agent] = bindings[agent] ?? {};
			bindings[agent]![name] = { server: definition, access };
			used.add(name);
		}
	}
	for (const server of servers) if (!used.has(server.name)) log(`[mcp] ${server.name}: nenhum agente vinculado, server ignorado`);
	return bindings;
}

function mergeInline(
	server: McpServerDefinition,
	settings: AgentMcpSettings,
	agent: string,
	log: (line: string) => void,
): McpServerDefinition {
	const overrides = {
		url: settings.url,
		prefix: settings.prefix,
		timeoutMs: settings.timeoutMs,
		maxResultChars: settings.maxResultChars,
		useCacheWhenDown: settings.useCacheWhenDown,
		auth: settings.auth,
	};
	const changed = Object.entries(overrides).filter(([, value]) => value !== undefined);
	if (changed.length === 0) return server;
	log(`[mcp] ${agent}/${server.name}: campos inline sobrescrevem o catálogo (${changed.map(([key]) => key).join(", ")})`);
	return {
		...server,
		...(settings.url ? { url: settings.url } : {}),
		...(settings.prefix ? { prefix: settings.prefix } : {}),
		...(settings.timeoutMs ? { timeoutMs: settings.timeoutMs } : {}),
		...(settings.maxResultChars ? { maxResultChars: settings.maxResultChars } : {}),
		...(settings.useCacheWhenDown !== undefined ? { useCacheWhenDown: settings.useCacheWhenDown } : {}),
		...(settings.auth ? { auth: settings.auth } : {}),
	};
}

function inlineServer(name: string, settings: AgentMcpSettings, agent: string): McpServerDefinition {
	if (!settings.url) throw new Error(`agente "${agent}": mcps.${name} não existe no catálogo MCP e não tem url`);
	return {
		name,
		url: settings.url,
		prefix: settings.prefix ?? name,
		timeoutMs: settings.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS,
		maxResultChars: settings.maxResultChars ?? DEFAULT_MCP_MAX_RESULT_CHARS,
		useCacheWhenDown: settings.useCacheWhenDown ?? false,
		auth: settings.auth ?? "bearer",
	};
}

/** Catalog servers that have at least one binding, plus inline definitions not in the catalog. */
export function effectiveServers(
	servers: readonly McpServerDefinition[],
	bindings: McpBindings,
): McpServerDefinition[] {
	const bound = new Set<string>();
	for (const byServer of Object.values(bindings)) for (const name of Object.keys(byServer)) bound.add(name);
	const catalog = new Map(servers.map((server) => [server.name, server]));
	const effective: McpServerDefinition[] = [];
	const seen = new Set<string>();
	for (const server of servers) {
		if (!bound.has(server.name)) continue;
		effective.push(server);
		seen.add(server.name);
	}
	for (const byServer of Object.values(bindings)) {
		for (const [name, binding] of Object.entries(byServer)) {
			if (seen.has(name) || catalog.has(name)) continue;
			effective.push(binding.server);
			seen.add(name);
		}
	}
	return effective;
}

export function tokenOf(access: McpAgentAccess | undefined): string | undefined {
	return access?.token ? access.token : undefined;
}

/** Whether the agent's include/exclude lets this tool through. Patterns match the raw name (`send_message`) or the
 * exposed one (`mail_send_message`). */
export function allowedFor(server: McpServerDefinition, access: McpAgentAccess, tool: string): boolean {
	if (scopeDenied(access)) return false;
	const names = [tool, `${server.prefix}_${tool}`];
	const matches = (patterns: readonly string[]) => names.some((candidate) => matchesAny(candidate, patterns));
	if (access.exclude.length && matches(access.exclude)) return false;
	return access.include.length === 0 || matches(access.include);
}

// ─── Typo em `exclude`: fecha o escopo só daquela agente ─────────────────────
// Um `exclude` que não casa com nada pode ser typo — e o padrão que não casa é justamente a tool de escrita que se
// queria esconder.vizinho a <= 2 de edição = typo provável: a única leitura segura é não dar NENHUMA tool do server.

const TYPO_DISTANCE = 2;

function editDistance(left: string, right: string): number {
	let older: number[] = [];
	let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
	for (let i = 1; i <= left.length; i += 1) {
		const current = [i];
		for (let j = 1; j <= right.length; j += 1) {
			const cost = left.charAt(i - 1) === right.charAt(j - 1) ? 0 : 1;
			let best = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost);
			if (i > 1 && j > 1 && left.charAt(i - 1) === right.charAt(j - 2) && left.charAt(i - 2) === right.charAt(j - 1)) {
				best = Math.min(best, (older[j - 2] ?? 0) + 1);
			}
			current[j] = best;
		}
		older = previous;
		previous = current;
	}
	return previous[right.length] ?? 0;
}

/** Scopes closed by a typo. Keyed by the access object: the decision exists after discovery but must hold at plan
 * time AND at call time. */
const deniedScopes = new WeakMap<McpAgentAccess, boolean>();

export function scopeDenied(access: McpAgentAccess): boolean {
	return deniedScopes.get(access) === true;
}

/** Called after discovery, with the RAW names the server returned. Returns true when the agent's scope was closed. */
export function checkExcludeTypo(
	server: McpServerDefinition,
	access: McpAgentAccess,
	agent: string,
	rawNames: readonly string[],
	log: (line: string) => void,
): boolean {
	if (access.exclude.length === 0 || rawNames.length === 0) return false;
	const bareOf = (name: string) =>
		server.prefix && name.startsWith(`${server.prefix}_`) ? name.slice(server.prefix.length + 1) : name;
	for (const pattern of access.exclude) {
		if (rawNames.some((name) => matchesAny(name, [pattern]) || matchesAny(`${server.prefix}_${name}`, [pattern]))) continue;
		if (/[*?]/.test(pattern)) continue;
		const bare = bareOf(pattern);
		let best: { form: string; distance: number } | undefined;
		for (const name of rawNames) {
			for (const form of server.prefix ? [name, `${server.prefix}_${name}`] : [name]) {
				const distance = editDistance(form === name ? bare : pattern, form);
				if (!best || distance < best.distance) best = { form, distance };
			}
		}
		if (!best || best.distance > TYPO_DISTANCE) continue;
		deniedScopes.set(access, true);
		log(
			`[mcp] ${server.name}: exclude de ${agent} parece typo: "${pattern}" ≈ "${best.form}" (distância ${best.distance}); tools deste server omitidas para esta agente`,
		);
		return true;
	}
	return false;
}
