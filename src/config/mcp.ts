// MCP servers the daemon may borrow tools from: config/mcp.local.json (or MCP_CONFIG).
//
// No file (or no `servers`) = no MCP tools at all: the daemon behaves exactly as without this feature. Access is
// opt-in per agent, twice: an agent needs an entry in `servers.<name>.agents` AND a token for that server. There is no
// permissive default — a server that names no agent exposes nothing. Tokens never leave this module: they are not
// logged, not written to the discovery cache, and are scrubbed from transport error messages.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const DEFAULT_MCP_TIMEOUT_MS = 30_000;
export const DEFAULT_MCP_MAX_RESULT_CHARS = 8_000;
/** No discovery may delay the boot more than this. */
export const MCP_DISCOVERY_TIMEOUT_MS = 5_000;

/** What one agent may see of one server's tools. Empty `include` = all of them. */
export type McpAgentAccess = { include: readonly string[]; exclude: readonly string[] };

export type McpServerConfig = {
	name: string;
	url: string;
	/** Prefix of the exposed tool names (default: the server name). */
	prefix: string;
	timeoutMs: number;
	maxResultChars: number;
	/** A server that fails discovery keeps serving its cached tool list instead of vanishing. */
	useCacheWhenDown: boolean;
	/** agent → resolved token. An empty string means "declared but missing" (agent loses the tools). */
	tokens: Record<string, string>;
	/** agent → which of the server's tools it gets. */
	agents: Record<string, McpAgentAccess>;
};

export type McpConfig = { source?: string; servers: McpServerConfig[] };

export function mcpConfigPath(): string {
	const fromEnv = process.env.MCP_CONFIG?.trim();
	return fromEnv ? resolve(ROOT, fromEnv) : resolve(ROOT, "config", "mcp.local.json");
}

/** `*` and `?` globs, everything else literal. */
function glob(pattern: string): RegExp {
	const body = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
	return new RegExp(`^${body}$`);
}

export function matchesAny(name: string, patterns: readonly string[]): boolean {
	return patterns.some((pattern) => glob(pattern).test(name));
}

/** Token declared as `env:VAR` or as a literal; empty/absent means the agent has no access. */
function resolveToken(raw: unknown, server: string, agent: string): string {
	if (typeof raw !== "string") {
		if (raw !== undefined) throw new Error(`config MCP inválida: servers.${server}.auth.tokens.${agent} deve ser string`);
		return "";
	}
	const text = raw.trim();
	if (!text) return "";
	const value = text.startsWith("env:") ? (process.env[text.slice(4)]?.trim() ?? "") : text;
	// The literal itself is never echoed: only whether it resolved.
	if (!value) return "";
	return value;
}

function strings(value: unknown, where: string): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new Error(`config MCP inválida: ${where} deve ser uma lista de strings`);
	return value.map((v) => v as string);
}

function positive(value: unknown, where: string, fallback: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error(`config MCP inválida: ${where} deve ser um número > 0`);
	return Math.round(value);
}

function parseServer(name: string, raw: unknown): McpServerConfig {
	const where = `servers.${name}`;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`config MCP inválida: ${where} deve ser um objeto`);
	const entry = raw as Record<string, unknown>;
	const url = typeof entry.url === "string" ? entry.url.trim() : "";
	if (!/^https?:\/\/[^\s]+$/i.test(url)) throw new Error(`config MCP inválida: ${where}.url deve ser http(s)://…`);

	const auth = entry.auth as Record<string, unknown> | undefined;
	if (entry.auth !== undefined && (auth?.type !== "bearer" || typeof auth.tokens !== "object" || auth.tokens === null))
		throw new Error(`config MCP inválida: ${where}.auth deve ser { type: "bearer", tokens: { <agente>: … } }`);
	const rawTokens = (auth?.tokens ?? {}) as Record<string, unknown>;
	const tokens: Record<string, string> = {};
	for (const [agent, value] of Object.entries(rawTokens)) tokens[agent] = resolveToken(value, name, agent);

	const rawAgents = entry.agents;
	if (rawAgents !== undefined && (typeof rawAgents !== "object" || rawAgents === null || Array.isArray(rawAgents)))
		throw new Error(`config MCP inválida: ${where}.agents deve ser { <agente>: { include, exclude } }`);
	const agents: Record<string, McpAgentAccess> = {};
	for (const [agent, value] of Object.entries((rawAgents ?? {}) as Record<string, unknown>)) {
		const policy = (value ?? {}) as Record<string, unknown>;
		agents[agent] = {
			include: strings(policy.include, `${where}.agents.${agent}.include`),
			exclude: strings(policy.exclude, `${where}.agents.${agent}.exclude`),
		};
	}

	const prefix = typeof entry.prefix === "string" && entry.prefix.trim() ? entry.prefix.trim() : name;
	return {
		name,
		url,
		prefix,
		timeoutMs: positive(entry.timeoutMs, `${where}.timeoutMs`, DEFAULT_MCP_TIMEOUT_MS),
		maxResultChars: positive(entry.maxResultChars, `${where}.maxResultChars`, DEFAULT_MCP_MAX_RESULT_CHARS),
		useCacheWhenDown: entry.useCacheWhenDown === true,
		tokens,
		agents,
	};
}

/** Reads and validates the config. A missing file is not an error; a broken one is (fail at boot, not at call time). */
export function loadMcpConfig(log: (line: string) => void = console.warn): McpConfig {
	const source = mcpConfigPath();
	if (!existsSync(source)) return { servers: [] };
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(source, "utf8"));
	} catch (error) {
		throw new Error(`config MCP ilegível em ${source}: ${error instanceof Error ? error.message : String(error)}`);
	}
	const raw = (parsed ?? {}) as Record<string, unknown>;
	if (raw.servers === undefined) return { source, servers: [] };
	if (typeof raw.servers !== "object" || raw.servers === null || Array.isArray(raw.servers))
		throw new Error(`config MCP inválida em ${source}: "servers" deve ser um objeto`);
	const servers = Object.entries(raw.servers as Record<string, unknown>).map(([name, value]) => parseServer(name, value));
	const usable: McpServerConfig[] = [];
	for (const server of servers) {
		if (Object.keys(server.agents).length === 0) log(`[mcp] ${server.name}: nenhum agente declarado em agents, server ignorado`);
		else if (Object.values(server.tokens).every((token) => !token)) log(`[mcp] ${server.name}: nenhum token resolvido, server ignorado`);
		else usable.push(server);
	}
	return { source, servers: usable };
}

/** The token this agent may use for this server, if it has an entry in `agents` and a working token. */
export function tokenOf(server: McpServerConfig, agent: string): string | undefined {
	if (!server.agents[agent]) return undefined;
	const token = server.tokens[agent];
	return token ? token : undefined;
}

/** Whether the agent's `include`/`exclude` lets this tool through. Patterns may use either form of the name: the raw
 * one from the server (`send_message`) or the exposed one (`mail_send_message`) — the config is written by a human and
 * both are natural; matching only the raw name silently emptied toolsets. */
export function allowedFor(server: McpServerConfig, agent: string, tool: string): boolean {
	if (scopeDenied(server, agent)) return false;
	const access = server.agents[agent];
	if (!access) return false;
	const names = [tool, `${server.prefix}_${tool}`];
	const matches = (patterns: readonly string[]) => names.some((candidate) => matchesAny(candidate, patterns));
	if (access.exclude.length && matches(access.exclude)) return false;
	return access.include.length === 0 || matches(access.include);
}

// ─── Typo em `exclude`: fail-closed só no escopo daquela agente ──────────────
// `exclude` errado falha ABERTO: o padrão que não casa nada é justamente a tool de escrita que se queria esconder. Um
// `exclude` que não casa pode ser legítimo (o server não expõe mais aquela tool), então a distância de edição separa os
// dois casos: vizinho a <= 2 é typo provável, e a única leitura segura é não dar NENHUMA tool deste server para aquela
// agente. `include` não entra nessa regra: include vazio já significa "tudo", então typo ali não concede permissão a
// mais — continua só warning. Glob (`*_delete`) fica fora da distância: glob não tem distância de edição com sentido.

const TYPO_DISTANCE = 2;

/**
 * Distância de Damerau na variante optimal string alignment, sem dependência: Levenshtein + transposição de letras
 * adjacentes custando 1. Transposição é o typo de quem digita rápido (`emial` por `mail`), e no Levenshtein puro ele
 * custa 2 ou 3 — caro demais para um limiar de 2.
 */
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

/** Scopes fechados por typo. Fica fora do objeto de config de propósito: o arquivo é estático e a decisão só existe
 * depois da descoberta, mas precisa valer no plano E na hora da chamada. */
const deniedScopes = new WeakMap<McpServerConfig, Set<string>>();

export function scopeDenied(server: McpServerConfig, agent: string): boolean {
	return deniedScopes.get(server)?.has(agent) === true;
}

/** Chama-se depois da descoberta, com os nomes CRUS que o server devolveu para aquela agente. Devolve `true` quando o
 * escopo da agente foi fechado. */
export function checkExcludeTypo(
	server: McpServerConfig,
	agent: string,
	rawNames: readonly string[],
	log: (line: string) => void,
): boolean {
	const access = server.agents[agent];
	if (!access || access.exclude.length === 0 || rawNames.length === 0) return false;
	const bareOf = (name: string) =>
		server.prefix && name.startsWith(`${server.prefix}_`) ? name.slice(server.prefix.length + 1) : name;
	for (const pattern of access.exclude) {
		// Casa nas duas formas, igual a `allowedFor`: o padrão é medido contra o nome cru e contra o prefixado.
		if (rawNames.some((name) => matchesAny(name, [pattern]) || matchesAny(`${server.prefix}_${name}`, [pattern]))) continue;
		if (/[*?]/.test(pattern)) continue;
		const bare = bareOf(pattern);
		// O nome pode ter sido copiado nas duas formas: mede o padrão contra o nome cru e contra o prefixado, e fica com o
		// vizinho mais próximo. Sem isso um typo no prefixo (`emial_send_message`) fica a distância 5 e passa batido.
		let best: { form: string; distance: number } | undefined;
		for (const name of rawNames) {
			const forms = server.prefix ? [name, `${server.prefix}_${name}`] : [name];
			for (const form of forms) {
				const distance = editDistance(form === name ? bare : pattern, form);
				if (!best || distance < best.distance) best = { form, distance };
			}
		}
		if (!best || best.distance > TYPO_DISTANCE) continue;
		const denied = deniedScopes.get(server) ?? new Set<string>();
		denied.add(agent);
		deniedScopes.set(server, denied);
		log(
			`[mcp] ${server.name}: exclude de ${agent} parece typo: "${pattern}" ≈ "${best.form}" (distância ${best.distance}); tools deste server omitidas para esta agente`,
		);
		return true;
	}
	return false;
}

// ─── Per-agent tool names, filled at boot ────────────────────────────────────
// The config file is static, the tool list comes from the servers, so AGENT_TOOLS cannot hold MCP names: they are
// appended when each conversation is configured (see team.ts).

let toolNamesByAgent: Readonly<Record<string, readonly string[]>> = {};

export function setMcpToolNames(byAgent: Readonly<Record<string, readonly string[]>>): void {
	toolNamesByAgent = byAgent;
}

export function mcpToolNamesOf(agent: string): readonly string[] {
	return toolNamesByAgent[agent] ?? [];
}
