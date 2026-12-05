// MCP catalog (transport only) + per-agent bindings (credential + curation).
//
// `config/mcp.local.json` describes servers: url, prefix, timeouts, auth mode, extra headers, a human description.
// It knows nothing about agents. `config/agents.local.json` binds a server to an agent:
// `agents.<name>.mcps.<server>` with its own token and its own include/exclude. A server with no binding exposes
// nothing; a binding with no credential loses its tools.
//
// Two rules keep the boundary honest:
// - `auth: "none"` means the daemon adds NO `Authorization` header. That is the door for servers whose credential is a
//   fixed header (`Authorization: Basic …`, `X-Device-Id: …`) instead of a per-agent bearer token.
// - a field the loader does not know is ignored, and silence is the worst outcome (a typo'd `headers` would connect
//   with no credential at all), so unknown keys are reported. Keys starting with `$` are documentation.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT } from "./root.ts";
import type { AgentMcpSettings, AgentsFile } from "./agents.ts";
import { matchesAny, objectOf, optionalString, positiveInt, readJsonFile } from "./json.ts";

export const DEFAULT_MCP_TIMEOUT_MS = 30_000;
export const DEFAULT_MCP_MAX_RESULT_CHARS = 8_000;
export const MCP_DISCOVERY_TIMEOUT_MS = 5_000;

/** One `pathMap` entry: a prefix the server emits (`statics/`) and the host prefix it maps to (`/srv/gowa/statics/`). */
export type McpPathPrefix = { from: string; to: string };

export type McpServerDefinition = {
	name: string;
	url: string;
	prefix: string;
	timeoutMs: number;
	maxResultChars: number;
	useCacheWhenDown: boolean;
	/** Longest `from` first. Prefixes the tool output is rewritten with, so a server that answers with paths from ITS
	 * filesystem (`statics/media/x.jpg`, `/app/out/x`) hands the agent a path THIS host can `read`. */
	pathMap: McpPathPrefix[];
	/** Human description of what the server is ("WhatsApp do trabalho: ler conversas e enviar mensagens"). It rides
	 * along in the description of every tool of this server: that is the only place an agent ever reads it. */
	description?: string;
	/** Extra HTTP headers sent with every request of this server, values already resolved. */
	headers: Record<string, string>;
	/** "none": the daemon sends NO `Authorization` header of its own (the credential may live in `headers`). */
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

function parseServer(name: string, raw: unknown, where: string, log: (line: string) => void): McpServerDefinition {
	const entry = objectOf(raw, where);
	warnUnknown(entry, SERVER_KEYS, where, log);
	const url = optionalString(entry.url, `${where}.url`) ?? "";
	if (!/^https?:\/\/[^\s]+$/i.test(url)) throw new Error(`${where}.url deve ser http(s)://…`);
	const auth = optionalString(entry.auth, `${where}.auth`);
	if (auth !== undefined && auth !== "none" && auth !== "bearer") throw new Error(`${where}.auth deve ser "none" ou "bearer"`);
	const mode = auth ?? "bearer";
	const description = normalized(optionalString(entry.description, `${where}.description`));
	return {
		name,
		url,
		prefix: optionalString(entry.prefix, `${where}.prefix`) ?? name,
		timeoutMs: positiveInt(entry.timeoutMs, `${where}.timeoutMs`, DEFAULT_MCP_TIMEOUT_MS),
		maxResultChars: positiveInt(entry.maxResultChars, `${where}.maxResultChars`, DEFAULT_MCP_MAX_RESULT_CHARS),
		useCacheWhenDown: entry.useCacheWhenDown === true,
		pathMap: pathMapOf(entry.pathMap, where),
		...(description ? { description } : {}),
		headers: headersOf(entry.headers, where, mode, log),
		auth: mode,
	};
}

/** Keys the loaders actually read. Anything else is ignored by `objectOf`, so it is reported instead of silently
 * dropped: an `exposure` pasted from another harness, or a `headers` typo'd as `header`, would change behaviour with no
 * error at all. Keys starting with `$` are documentation and stay quiet. */
const CATALOG_KEYS = new Set(["servers"]);
const SERVER_KEYS = new Set([
	"url",
	"prefix",
	"timeoutMs",
	"maxResultChars",
	"useCacheWhenDown",
	"pathMap",
	"auth",
	"headers",
	"description",
]);

function warnUnknown(entry: Record<string, unknown>, known: ReadonlySet<string>, where: string, log: (line: string) => void): void {
	for (const key of Object.keys(entry)) {
		if (known.has(key) || key.startsWith("$")) continue;
		log(`[mcp] ${where}: campo "${key}" ignorado (não existe no catálogo; veja config/mcp.example.json)`);
	}
}

/**
 * `pathMap`: server-side prefix → host prefix. Both sides end with `/` (otherwise `statics` inside `xstatics` would
 * match, and `/app` would swallow `/application`), and the destination is absolute: a relative destination would be
 * resolved against each agent's own cwd, which is not what the config means.
 */
function pathMapOf(raw: unknown, where: string): McpPathPrefix[] {
	const entry = objectOf(raw, `${where}.pathMap`);
	const entries: McpPathPrefix[] = [];
	for (const [from, value] of Object.entries(entry)) {
		const at = `${where}.pathMap[${JSON.stringify(from)}]`;
		if (from === "/") throw new Error(`${at}: mapear a raiz reescreveria todo caminho da saída; use o prefixo real`);
		if (!from.trim()) throw new Error(`${at}: prefixo vazio`);
		if (!from.endsWith("/")) throw new Error(`${at}: o prefixo deve terminar em "/" (ex.: "statics/" ou "/app/media/")`);
		const to = optionalString(value, at);
		if (to === undefined) throw new Error(`${at}: destino vazio`);
		if (!to.endsWith("/")) throw new Error(`${at}: o destino deve terminar em "/" (ex.: "/srv/gowa/statics/")`);
		if (!isAbsolute(to)) throw new Error(`${at}: o destino deve ser um caminho absoluto desta máquina (ex.: "/srv/gowa/statics/")`);
		entries.push({ from, to });
	}
	return entries.sort((a, b) => b.from.length - a.from.length);
}

/** POSIX ("/x") or Windows ("C:\\x", "\\\\host\\share"). */
function isAbsolute(path: string): boolean {
	return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

/** Longest description kept in the catalog, in characters. Long enough to say what the server is, short enough that
 * repeating it in every tool of a 30-tool server does not cost more than the tools themselves. */
const MAX_CATALOG_DESCRIPTION = 240;

/** One line, no line breaks: the description is pasted into a tool description. */
function normalized(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const text = value.replace(/\s+/g, " ").trim();
	if (!text) return undefined;
	return text.length > MAX_CATALOG_DESCRIPTION ? `${text.slice(0, MAX_CATALOG_DESCRIPTION - 1).trimEnd()}…` : text;
}

/** Header names the transport owns: setting one of them is either overwritten by the SDK (Accept) or breaks the
 * handshake (Content-Type / Mcp-Session-Id). Rejecting them is better than a silent no-op. */
const RESERVED_HEADERS = new Set([
	"accept",
	"content-type",
	"content-length",
	"host",
	"connection",
	"transfer-encoding",
	"mcp-session-id",
	"mcp-protocol-version",
]);
/** RFC 7230 token: the only characters undici accepts in a header name. */
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/** A header value that may carry a reference: `env:VAR` or `${VAR}` alone, or `${VAR}` embedded in a larger value
 * (`Basic ${WA_BASIC}`, `Bearer ${KEY}`). Embedded form is the common one — a credential rarely is the whole header.
 * A missing or empty variable is a boot error naming the variable (never the value, which is the secret). */
function expandHeaderValue(raw: string, where: string): string {
	const missing: string[] = [];
	const lookup = (name: string): string => {
		const value = process.env[name]?.trim();
		if (value) return value;
		missing.push(name);
		return "";
	};
	const single = raw.startsWith("env:") ? raw.slice(4).trim() : undefined;
	const text = single ? lookup(single) : raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => lookup(name));
	if (missing.length > 0) throw new Error(`${where}: ${missing.map((name) => `\${${name}}`).join(", ")} não resolveu (variável de ambiente ausente ou vazia)`);
	return text;
}

/**
 * Extra headers of one server (or of one binding), resolved. `auth: "bearer"` and a hand-written `Authorization` are
 * mutually exclusive: the token the daemon injects would overwrite the header, or the header would silently replace the
 * agent's own credential — either way the config would lie about who is calling.
 */
function headersOf(raw: unknown, where: string, auth: "none" | "bearer", log: (line: string) => void): Record<string, string> {
	const entry = objectOf(raw, `${where}.headers`);
	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(entry)) {
		const at = `${where}.headers.${name}`;
		if (!HEADER_NAME.test(name)) throw new Error(`${at}: nome de header inválido (letras, dígitos e -_ . são aceitos)`);
		const lower = name.toLowerCase();
		if (RESERVED_HEADERS.has(lower)) throw new Error(`${at}: header montado pelo transporte; remova (o daemon o envia sozinho)`);
		if (lower === "authorization" && auth !== "none")
			throw new Error(`${at}: use auth: "none" para mandar Authorization próprio — com "bearer" o daemon injeta o token do agente`);
		const declared = optionalString(value, at);
		if (declared === undefined) {
			log(`[mcp] ${at}: header vazio, ignorado`);
			continue;
		}
		headers[name] = expandHeaderValue(declared, at);
	}
	return headers;
}

/** Reads the catalog. Missing file = no MCP; legacy layout = hard error with the migration path. */
export function loadMcpConfig(log: (line: string) => void = console.warn): McpConfig {
	const source = mcpConfigPath();
	if (!existsSync(source)) return { servers: [] };
	const parsed = readJsonFile(source);
	if (parsed === undefined) return { source, servers: [] };
	const raw = objectOf(parsed, `config MCP em ${source}`);
	warnUnknown(raw, CATALOG_KEYS, `config MCP em ${source}`, log);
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
		servers.push(parseServer(name, entry, where, log));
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
			const definition = server ? mergeInline(server, settings, agent, log) : inlineServer(name, settings, agent, log);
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
	assertSharedTransport(bindings);
	return bindings;
}

/** Transport fields that change the connection. `include`/`exclude`/`token` are per agent by design; these are not. */
const TRANSPORT_FIELDS = ["url", "prefix", "auth", "headers", "timeoutMs", "maxResultChars", "useCacheWhenDown", "pathMap"] as const;

/**
 * One connection per SERVER, not per binding: `discoverMcp` opens a session per server and asks for one tool list per
 * agent with that agent's credential. Two bindings of the same server that disagree on url/prefix/auth/headers would
 * therefore be half-honoured in silence — one agent's device header, the other's catalog value. So it is a boot error,
 * with the fix named: two entries in the catalog (one per device), instead of a divergent binding.
 */
function assertSharedTransport(bindings: McpBindings): void {
	const byServer = new Map<string, Array<[string, McpBinding]>>();
	for (const [agent, servers] of Object.entries(bindings)) {
		for (const [name, binding] of Object.entries(servers)) {
			const list = byServer.get(name) ?? [];
			list.push([agent, binding]);
			byServer.set(name, list);
		}
	}
	for (const [name, list] of byServer) {
		const [firstAgent, first] = list[0]!;
		for (const [agent, binding] of list.slice(1)) {
			for (const field of TRANSPORT_FIELDS) {
				if (JSON.stringify(first.server[field] ?? null) === JSON.stringify(binding.server[field] ?? null)) continue;
				throw new Error(
					`agentes "${firstAgent}" e "${agent}" pedem transporte diferente para o server MCP "${name}" (${field}): ` +
						`o daemon abre uma conexão por server. Crie dois servers no catálogo (ex.: wa9929, wa2801) em vez de divergir no binding.`,
				);
			}
		}
	}
}

function mergeInline(
	server: McpServerDefinition,
	settings: AgentMcpSettings,
	agent: string,
	log: (line: string) => void,
): McpServerDefinition {
	const auth = settings.auth ?? server.auth;
	// Merged per header name: a binding adds (or replaces) one header without having to repeat the catalog's set.
	const headers = settings.headers ? headersOf(settings.headers, `agents.${agent}.mcps.${server.name}`, auth, log) : undefined;
	const mergedHeaders = settings.headers ? { ...server.headers, ...headers } : server.headers;
	// The catalog validated its own headers against its own `auth`; only here can a binding flip the mode and leave a
	// hand-written Authorization under a bearer transport, where the token would overwrite it in silence.
	if (auth !== "none" && Object.keys(mergedHeaders).some((name) => name.toLowerCase() === "authorization"))
		throw new Error(
			`agentes.${agent}.mcps.${server.name}: o catálogo manda Authorization em headers e o binding usa auth: "bearer"; ` +
				`o token do agente sobrescreveria o header. Use auth: "none" nos dois ou remova o header do catálogo.`,
		);
	const overrides = {
		url: settings.url,
		prefix: settings.prefix,
		timeoutMs: settings.timeoutMs,
		maxResultChars: settings.maxResultChars,
		useCacheWhenDown: settings.useCacheWhenDown,
		auth: settings.auth,
		description: normalized(settings.description),
		headers: headers && Object.keys(headers).length > 0 ? headers : undefined,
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
		...(overrides.description ? { description: overrides.description } : {}),
		...(settings.headers ? { headers: mergedHeaders } : {}),
	};
}

function inlineServer(name: string, settings: AgentMcpSettings, agent: string, log: (line: string) => void): McpServerDefinition {
	if (!settings.url) throw new Error(`agente "${agent}": mcps.${name} não existe no catálogo MCP e não tem url`);
	const auth = settings.auth ?? "bearer";
	const description = normalized(settings.description);
	return {
		name,
		url: settings.url,
		prefix: settings.prefix ?? name,
		timeoutMs: settings.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS,
		maxResultChars: settings.maxResultChars ?? DEFAULT_MCP_MAX_RESULT_CHARS,
		useCacheWhenDown: settings.useCacheWhenDown ?? false,
		pathMap: [],
		...(description ? { description } : {}),
		headers: headersOf(settings.headers, `agents.${agent}.mcps.${name}`, auth, log),
		auth,
	};
}

/** Catalog servers that have at least one binding, plus inline definitions not in the catalog.
 *
 * The definition pushed is the binding's own (catalog + inline overrides): `mergeInline` is the one place where a
 * binding's `url`/`prefix`/`headers` replace the catalog's, and discovery must see the merged result — otherwise the
 * override is logged and then ignored, which is the worst of both worlds. */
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
		// `assertSharedTransport` already guarantees every binding of this server agrees, so any of them is the definition.
		const definition = Object.values(bindings).find((byServer) => byServer[server.name] !== undefined)?.[server.name]?.server ?? server;
		effective.push(definition);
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
