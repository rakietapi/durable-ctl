// Agents are discovered from `agents/` (a folder with `SOUL.md` IS an agent) and configured from
// `config/agents.local.json` (or `AGENTS_CONFIG`). Nothing here knows a fixed agent name or a fixed agent count.
//
// Two layers:
// - `agents/<name>/SOUL.md` (+ optional sibling `.md` files) → prompt content.
// - `config/agents.local.json` → behaviour: model, tools, MCP bindings, guard, budgets.
//
// Precedence per field: JSON (agent) > JSON (defaults) > agent env var > global env var > built-in default.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT } from "./root.ts";
import {
	ALL_TOOLS,
	type ToolSelection,
	objectOf,
	optionalString,
	parseToolSelection,
	positiveInt,
	readJsonFile,
	resolveSecret,
	stringList,
} from "./json.ts";

export type AgentName = string;

/** Memory tools; dropped from every agent when there is no database. */
export const MEMORY_TOOL_NAMES = ["recall", "remember", "forget"] as const;

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function optional(name: string): string | undefined {
	const value = process.env[name]?.trim();
	return value ? value : undefined;
}

export function agentsDir(): string {
	return resolve(ROOT, optional("AGENTS_DIR") ?? "agents");
}

export function agentsConfigPath(): string {
	const fromEnv = optional("AGENTS_CONFIG");
	return fromEnv ? resolve(ROOT, fromEnv) : resolve(ROOT, "config", "agents.local.json");
}

/**
 * Every folder in `agents/` that contains a `SOUL.md` is an agent. The folder name IS the identity: renaming it
 * creates a new agent (the old conversation stays orphaned in the roster).
 */
export function discoverAgents(log: (line: string) => void = console.warn): string[] {
	const dir = agentsDir();
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		throw new Error(`diretório de agentes não encontrado: ${dir} (rode \`npm run setup\` para criar o primeiro agente)`);
	}
	const names: string[] = [];
	for (const entry of entries.sort((a, b) => a.localeCompare(b, "en"))) {
		if (entry.startsWith(".")) continue;
		const path = join(dir, entry);
		let isDir = false;
		try {
			isDir = statSync(path).isDirectory();
		} catch {
			continue;
		}
		if (!isDir) continue;
		if (!NAME_PATTERN.test(entry)) {
			log(`[agents] ${entry}: nome inválido (use letras, dígitos, "-" e "_"); ignorado`);
			continue;
		}
		try {
			statSync(join(path, "SOUL.md"));
		} catch {
			log(`[agents] ${entry}: sem SOUL.md, não é um agente; ignorado`);
			continue;
		}
		names.push(entry);
	}
	if (names.length === 0) throw new Error(`nenhum agente em ${dir}: crie ${join(dir, "<nome>", "SOUL.md")} (npm run setup)`);
	return names;
}

// ─── Config file ─────────────────────────────────────────────────────────────

export type AgentGuardConfig = {
	enabled: boolean;
	readOnly: string[];
	restrictBash: boolean;
	untrusted: boolean;
};

/** What an agent declared for one MCP server (the credential lives here, never in the catalog). */
export type AgentMcpSettings = {
	/** Resolved credential; undefined when not declared. */
	token?: string;
	include: string[];
	exclude: string[];
	/** Inline transport (only used when the server is not in the catalog, or to override it). */
	url?: string;
	prefix?: string;
	timeoutMs?: number;
	maxResultChars?: number;
	useCacheWhenDown?: boolean;
	auth?: "none" | "bearer";
	/** Extra headers of THIS agent, merged over the catalog's. Values may be `env:VAR`/`${VAR}`; resolved in
	 * `config/mcp.ts`, where the server's `auth` is known. */
	headers?: Record<string, string>;
	/** Inline description, for a server that is not in the catalog. */
	description?: string;
};

export type AgentSettings = {
	name: AgentName;
	description?: string;
	model: string;
	thinking: string | undefined;
	cwd: string;
	token: string | undefined;
	maxTurns: number;
	contextMaxTokens: number;
	tools: ToolSelection;
	mcps: Record<string, AgentMcpSettings>;
	guard: AgentGuardConfig;
};

/** One agent's entry in the config file. Every field is optional: absent fields fall back to defaults, then env. */
export type AgentEntry = {
	description?: string;
	model?: string;
	thinking?: string;
	cwd?: string;
	discordToken?: string;
	maxTurns?: number;
	contextMaxTokens?: number;
	tools?: ToolSelection;
	guard?: Partial<AgentGuardConfig>;
	mcps: Record<string, AgentMcpSettings>;
};

export type AgentsFile = {
	source?: string;
	defaults: {
		description?: string;
		model?: string;
		thinking?: string;
		cwd?: string;
		maxTurns?: number;
		contextMaxTokens?: number;
		tools: ToolSelection;
	};
	agents: Record<string, AgentEntry>;
};

function parseGuard(raw: unknown, where: string): AgentGuardConfig {
	const entry = objectOf(raw, where);
	return {
		enabled: entry.enabled === true,
		readOnly: stringList(entry.readOnly, `${where}.readOnly`),
		restrictBash: entry.restrictBash === undefined ? true : entry.restrictBash === true,
		untrusted: entry.untrusted === undefined ? true : entry.untrusted === true,
	};
}

/** Keys a binding may declare. `include`/`exclude` are the durable-ctl form of per-agent curation; fields from other
 * harnesses (`exposure`, `toolExposure`) are ignored by the parser, so they are reported instead of dropped in silence. */
const BINDING_KEYS = new Set([
	"token",
	"include",
	"exclude",
	"url",
	"prefix",
	"timeoutMs",
	"maxResultChars",
	"useCacheWhenDown",
	"auth",
	"headers",
	"description",
]);

function parseMcpSettings(raw: unknown, where: string, log: (line: string) => void): AgentMcpSettings {
	const entry = objectOf(raw, where);
	for (const key of Object.keys(entry)) {
		if (BINDING_KEYS.has(key) || key.startsWith("$")) continue;
		log(`[mcp] ${where}: campo "${key}" ignorado (não existe no binding; veja config/agents.example.json)`);
	}
	const auth = optionalString(entry.auth, `${where}.auth`);
	if (auth !== undefined && auth !== "none" && auth !== "bearer") throw new Error(`${where}.auth deve ser "none" ou "bearer"`);
	const headersRaw = objectOf(entry.headers, `${where}.headers`);
	const headers: Record<string, string> = {};
	for (const [header, value] of Object.entries(headersRaw)) {
		const declared = optionalString(value, `${where}.headers.${header}`);
		if (declared !== undefined) headers[header] = declared;
	}
	return {
		token: resolveSecret(entry.token, `${where}.token`),
		include: stringList(entry.include, `${where}.include`),
		exclude: stringList(entry.exclude, `${where}.exclude`),
		...(optionalString(entry.url, `${where}.url`) ? { url: optionalString(entry.url, `${where}.url`) } : {}),
		...(optionalString(entry.prefix, `${where}.prefix`) ? { prefix: optionalString(entry.prefix, `${where}.prefix`) } : {}),
		...(entry.timeoutMs === undefined ? {} : { timeoutMs: positiveInt(entry.timeoutMs, `${where}.timeoutMs`, 30_000) }),
		...(entry.maxResultChars === undefined ? {} : { maxResultChars: positiveInt(entry.maxResultChars, `${where}.maxResultChars`, 8_000) }),
		...(entry.useCacheWhenDown === undefined ? {} : { useCacheWhenDown: entry.useCacheWhenDown === true }),
		...(auth ? { auth } : {}),
		...(Object.keys(headers).length > 0 ? { headers } : {}),
		...(optionalString(entry.description, `${where}.description`) ? { description: optionalString(entry.description, `${where}.description`) } : {}),
	};
}

/** Reads and validates `config/agents.local.json`. A missing file is not an error (everything falls back to defaults). */
export function loadAgentsFile(log: (line: string) => void = console.warn): AgentsFile {
	const source = agentsConfigPath();
	const parsed = readJsonFile(source);
	if (parsed === undefined) return { source, defaults: { tools: { ...ALL_TOOLS } }, agents: {} };
	const raw = objectOf(parsed, `config de agentes em ${source}`);
	const defaultsRaw = objectOf(raw.defaults, `${source}.defaults`);
	const defaults = {
		...(optionalString(defaultsRaw.description, `${source}.defaults.description`)
			? { description: optionalString(defaultsRaw.description, `${source}.defaults.description`) }
			: {}),
		...(optionalString(defaultsRaw.model, `${source}.defaults.model`) ? { model: optionalString(defaultsRaw.model, `${source}.defaults.model`) } : {}),
		...(optionalString(defaultsRaw.thinking, `${source}.defaults.thinking`)
			? { thinking: optionalString(defaultsRaw.thinking, `${source}.defaults.thinking`) }
			: {}),
		...(optionalString(defaultsRaw.cwd, `${source}.defaults.cwd`) ? { cwd: optionalString(defaultsRaw.cwd, `${source}.defaults.cwd`) } : {}),
		...(defaultsRaw.maxTurns === undefined ? {} : { maxTurns: positiveInt(defaultsRaw.maxTurns, `${source}.defaults.maxTurns`, 100) }),
		...(defaultsRaw.contextMaxTokens === undefined
			? {}
			: { contextMaxTokens: positiveInt(defaultsRaw.contextMaxTokens, `${source}.defaults.contextMaxTokens`, 64_000) }),
		tools: parseToolSelection(defaultsRaw.tools, `${source}.defaults.tools`, { ...ALL_TOOLS }),
	};
	const agentsRaw = objectOf(raw.agents, `${source}.agents`);
	const agents: AgentsFile["agents"] = {};
	for (const [name, value] of Object.entries(agentsRaw)) {
		const where = `${source}.agents.${name}`;
		const entry = objectOf(value, where);
		agents[name] = {
			...(optionalString(entry.description, `${where}.description`) ? { description: optionalString(entry.description, `${where}.description`) } : {}),
			...(optionalString(entry.model, `${where}.model`) ? { model: optionalString(entry.model, `${where}.model`) } : {}),
			...(optionalString(entry.thinking, `${where}.thinking`) ? { thinking: optionalString(entry.thinking, `${where}.thinking`) } : {}),
			...(optionalString(entry.cwd, `${where}.cwd`) ? { cwd: optionalString(entry.cwd, `${where}.cwd`) } : {}),
			...(entry.discordToken === undefined ? {} : { discordToken: resolveSecret(entry.discordToken, `${where}.discordToken`) ?? "" }),
			...(entry.maxTurns === undefined ? {} : { maxTurns: positiveInt(entry.maxTurns, `${where}.maxTurns`, 100) }),
			...(entry.contextMaxTokens === undefined
				? {}
				: { contextMaxTokens: positiveInt(entry.contextMaxTokens, `${where}.contextMaxTokens`, 64_000) }),
			...(entry.tools === undefined ? {} : { tools: parseToolSelection(entry.tools, `${where}.tools`, defaults.tools) }),
			...(entry.guard === undefined ? {} : { guard: parseGuard(entry.guard, `${where}.guard`) }),
			mcps: (() => {
				const mcps = objectOf(entry.mcps, `${where}.mcps`);
				const parsedMcps: Record<string, AgentMcpSettings> = {};
				for (const [server, binding] of Object.entries(mcps)) parsedMcps[server] = parseMcpSettings(binding, `${where}.mcps.${server}`, log);
				return parsedMcps;
			})(),
		};
	}
	return { source, defaults, agents };
}

// ─── Resolution (JSON > env > built-in) ──────────────────────────────────────

function envNumber(name: string): number | undefined {
	const value = optional(name);
	if (value === undefined) return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : undefined;
}

/** The effective settings of one agent, with the config file and the environment already merged. */
export function resolveAgentSettings(name: AgentName, file: AgentsFile, log: (line: string) => void = console.warn): AgentSettings {
	const entry: AgentEntry = file.agents[name] ?? { mcps: {} };
	const upper = name.toUpperCase();
	const defaults = file.defaults;

	// The model may be written as a literal, env:VAR or ${VAR}; resolve the last two, falling through when missing.
	const modelFromEntry = entry.model ? resolveSecret(entry.model, `agents.${name}.model`) : undefined;
	const model = modelFromEntry ?? defaults.model ?? optional(`AGENT_MODEL_${upper}`) ?? optional("DEFAULT_MODEL");
	if (!model) throw new Error(`agente "${name}": modelo não definido (config/agents.local.json, AGENT_MODEL_${upper} ou DEFAULT_MODEL)`);

	const thinking = entry.thinking ?? defaults.thinking ?? optional(`AGENT_THINKING_${upper}`) ?? optional("DEFAULT_THINKING");
	const cwd = entry.cwd ?? defaults.cwd ?? optional(`AGENT_CWD_${upper}`) ?? optional("DEFAULT_CWD") ?? process.cwd();
	const token = entry.discordToken ?? optional(`DISCORD_TOKEN_${upper}`);
	const maxTurns = entry.maxTurns ?? defaults.maxTurns ?? envNumber(`MAX_TURNS_${upper}`) ?? envNumber("MAX_TURNS") ?? 100;
	const contextMaxTokens =
		entry.contextMaxTokens ?? defaults.contextMaxTokens ?? envNumber(`CONTEXT_MAX_TOKENS_${upper}`) ?? envNumber("CONTEXT_MAX_TOKENS") ?? 64_000;
	const tools = entry.tools ?? defaults.tools ?? { ...ALL_TOOLS };

	// Guard: the JSON decides; the env is only a fallback for one cycle (GUARDED_AGENTS / GUARD_READONLY_<NOME>).
	const guard: AgentGuardConfig = entry.guard
		? { enabled: entry.guard.enabled === true, readOnly: entry.guard.readOnly ?? [], restrictBash: entry.guard.restrictBash ?? true, untrusted: entry.guard.untrusted ?? true }
		: legacyGuard(name);
	return {
		name,
		...(entry.description ?? defaults.description ? { description: entry.description ?? defaults.description } : {}),
		model,
		thinking,
		cwd,
		token,
		maxTurns,
		contextMaxTokens,
		tools,
		mcps: entry.mcps ?? {},
		guard,
	};
}

/** Compatibility fallback: `GUARDED_AGENTS` / `GUARD_READONLY_<NAME>`, used only when the config has no `guard`. */
function legacyGuard(name: string): AgentGuardConfig {
	const list = (optional("GUARDED_AGENTS") ?? "")
		.split(",")
		.map((item) => item.trim().toLowerCase())
		.filter(Boolean);
	const enabled = list.length > 0 && !list.includes("none") && list.includes(name.toLowerCase());
	return {
		enabled,
		readOnly: (optional(`GUARD_READONLY_${name.toUpperCase()}`) ?? "").split(",").map((item) => item.trim()).filter(Boolean),
		restrictBash: true,
		untrusted: true,
	};
}

// ─── Prompt content ──────────────────────────────────────────────────────────

export type AgentConfig = AgentSettings & { instructions: string };

/** SOUL.md first, then the other `.md` files of the folder (alphabetical), then the shared TEAM.md. */
export function loadInstructions(name: AgentName): string {
	const dir = join(agentsDir(), name);
	const files = readdirSync(dir)
		.filter((file) => file.toLowerCase().endsWith(".md"))
		.sort((a, b) => a.localeCompare(b, "en"));
	const ordered = [...files.filter((file) => file.toLowerCase() === "soul.md"), ...files.filter((file) => file.toLowerCase() !== "soul.md")];
	const parts: string[] = [];
	for (const file of ordered) {
		const text = readFileSync(join(dir, file), "utf8").trim();
		if (text) parts.push(`## ${file}\n\n${text}`);
	}
	// The shared file: instructions for the whole team, appended once.
	const teamPath = join(agentsDir(), "TEAM.md");
	try {
		const team = readFileSync(teamPath, "utf8").trim();
		if (team) parts.push(`## TEAM.md\n\n${team}`);
	} catch {
		// TEAM.md is optional.
	}
	return parts.join("\n\n");
}

/** Settings + prompt content for one agent. */
export function loadAgent(name: AgentName, file: AgentsFile, log: (line: string) => void = console.warn): AgentConfig {
	return { ...resolveAgentSettings(name, file, log), instructions: loadInstructions(name) };
}
