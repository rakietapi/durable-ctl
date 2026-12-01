import "dotenv/config";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const AGENT_NAMES = ["sechzehn", "achtzehn", "vierzehn", "zwanzig"] as const;
export type AgentName = (typeof AGENT_NAMES)[number];

export function isAgentName(value: string): value is AgentName {
	return (AGENT_NAMES as readonly string[]).includes(value);
}

/** Memory tools; dropped from every agent when DATABASE_URL is unset. */
export const MEMORY_TOOLS = ["recall", "remember", "forget"] as const;

/**
 * MCP tools this agent may use, filled at boot from `config/mcp.local.json` + the servers' `tools/list`. Empty when no
 * MCP server is configured, which keeps AGENT_TOOLS as the whole story in that case.
 */
export { mcpToolNamesOf as mcpToolsOf, setMcpToolNames } from "./config/mcp.ts";

/** Tool sets per agent. Names match the registered tools. */
export const AGENT_TOOLS: Record<AgentName, readonly string[]> = {
	sechzehn: ["read", "write", "fetch_url", "ask_agent", "team_hold", "team_resume", "schedule", "send_file", ...MEMORY_TOOLS],
	achtzehn: ["read", "write", "edit", "bash", "fetch_url", "ask_agent", "team_hold", "team_resume", "schedule", "send_file", ...MEMORY_TOOLS],
	vierzehn: ["read", "write", "edit", "bash", "ask_agent", "team_hold", "team_resume", "schedule", "send_file", ...MEMORY_TOOLS],
	zwanzig: ["read", "write", "edit", "bash", "ask_agent", "team_hold", "team_resume", "schedule", "send_file", ...MEMORY_TOOLS],
};

function required(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) throw new Error(`Missing ${name} in .env`);
	return value;
}

function optional(name: string): string | undefined {
	const value = process.env[name]?.trim();
	return value ? value : undefined;
}

export type ModelRef = { provider: string; modelId: string };

function parseModel(value: string, source: string): ModelRef {
	const slash = value.indexOf("/");
	if (slash <= 0 || slash === value.length - 1) throw new Error(`${source} must be "provider/modelId", got "${value}"`);
	return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
}

export type AgentConfig = {
	name: AgentName;
	model: ModelRef;
	thinkingLevel?: string;
	cwd: string;
	token: string | undefined;
	instructions: string;
};

export function loadAgent(name: AgentName): AgentConfig {
	const upper = name.toUpperCase();
	const modelVar = optional(`AGENT_MODEL_${upper}`) ? `AGENT_MODEL_${upper}` : "DEFAULT_MODEL";
	const soul = readFileSync(join(ROOT, "agents", name, "SOUL.md"), "utf8");
	const team = readFileSync(join(ROOT, "agents", "TEAM.md"), "utf8");
	return {
		name,
		model: parseModel(required(modelVar), modelVar),
		thinkingLevel: optional(`AGENT_THINKING_${upper}`) ?? optional("DEFAULT_THINKING"),
		cwd: optional(`AGENT_CWD_${upper}`) ?? optional("DEFAULT_CWD") ?? process.cwd(),
		token: optional(`DISCORD_TOKEN_${upper}`),
		instructions: `${soul.trim()}\n\n${team.trim()}`,
	};
}

/** "id:Nome,id:Nome" → Map(id → Nome). */
function parsePeople(value: string | undefined): Map<string, string> {
	const people = new Map<string, string>();
	for (const pair of (value ?? "").split(",")) {
		const [id, ...name] = pair.split(":");
		if (id?.trim() && name.join(":").trim()) people.set(id.trim(), name.join(":").trim());
	}
	return people;
}

function parseIds(...values: (string | undefined)[]): Set<string> {
	return new Set(values.flatMap((v) => (v ?? "").split(",")).map((v) => v.trim()).filter(Boolean));
}

const dataDir = resolve(ROOT, optional("DATA_DIR") ?? "data");

export const config = {
	dataDir,
	/** Per-agent ephemeral working directories. */
	scratchDir: resolve(dataDir, "scratch"),
	scratchRetentionDays: Number(optional("SCRATCH_RETENTION_DAYS") ?? 7),
	/** Copies of files agents send, uploaded by the gateway. */
	outboxDir: resolve(dataDir, "outbox"),
	guildId: optional("DISCORD_GUILD_ID"),
	/** Who may talk to the agents: DISCORD_OWNER_ID plus DISCORD_ALLOWED_USERS (comma-separated ids). */
	allowedUsers: parseIds(optional("DISCORD_OWNER_ID"), optional("DISCORD_ALLOWED_USERS")),
	/** Who each Discord account is: DISCORD_PEOPLE="123456789012345678:Nome,...". */
	people: parsePeople(optional("DISCORD_PEOPLE")),
	/** Discord upload limit per file (10 MB without server boosts). */
	maxUploadBytes: Number(optional("DISCORD_MAX_UPLOAD_MB") ?? 10) * 1024 * 1024,
	/** Largest inbound attachment downloaded to the scratchpad. */
	maxDownloadBytes: Number(optional("DISCORD_MAX_DOWNLOAD_MB") ?? 50) * 1024 * 1024,
	/** Channel for messages that have no origin channel (scheduled work, reports). */
	notifyChannelId: optional("DISCORD_NOTIFY_CHANNEL_ID"),
	maxTurns: Number(optional("MAX_TURNS") ?? 60),
	/**
	 * Tool rounds per run, per agent (MAX_TURNS_<NOME>). A runaway-loop guard, not a cost control: with the context
	 * budget each round costs at most ~CONTEXT_MAX_TOKENS, and real tasks (a DB migration, a long research) need 30-60
	 * rounds. A few rounds before it the agent is told to wrap up; hitting it anyway asks for a summary of the work.
	 */
	maxTurnsOf: (name: string) =>
		Number(optional(`MAX_TURNS_${name.toUpperCase()}`) ?? optional("MAX_TURNS") ?? { achtzehn: 60, sechzehn: 60 }[name] ?? 100),
	/**
	 * Context budget per agent (CONTEXT_MAX_TOKENS[_<NOME>]): above it the older history is summarized (compaction).
	 * Ollama Cloud models have ~1M windows, so the library default would only compact near 1M: every request would
	 * resend the whole history.
	 */
	contextMaxTokensOf: (name: string) =>
		Number(optional(`CONTEXT_MAX_TOKENS_${name.toUpperCase()}`) ?? optional("CONTEXT_MAX_TOKENS") ?? 64_000),
	/** Recent context a compaction keeps verbatim. */
	contextKeepTokens: Number(optional("CONTEXT_KEEP_TOKENS") ?? 12_000),
	/**
	 * A Discord message arriving after this many idle minutes starts a fresh context (with a short handoff of the last
	 * answer); 0 disables. Long-term continuity comes from memory (recall), not from resending old transcripts.
	 */
	idleResetMinutes: Number(optional("CONTEXT_IDLE_RESET_MIN") ?? 45),
	/**
	 * Agents that handle untrusted content (web, downloads): file tools jailed to their scratchpad (+ GUARD_READONLY_<NOME>),
	 * restricted bash, no core-memory writes, injection flags on outside content. Comma-separated; "none" disables.
	 */
	guardedAgents: (optional("GUARDED_AGENTS") ?? "achtzehn")
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter((s) => s && s !== "none"),
	guardReadOnly: (name: string) => (optional(`GUARD_READONLY_${name.toUpperCase()}`) ?? "").split(",").map((s) => s.trim()).filter(Boolean),
	/** Fuso para exibir horários (schedule). */
	timeZone: optional("TIMEZONE") ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
	memory: {
		databaseUrl: optional("DATABASE_URL"),
		embed: {
			url: optional("EMBED_URL") ?? "http://localhost:11434",
			model: optional("EMBED_MODEL") ?? "embeddinggemma",
			dim: Number(optional("EMBED_DIM") ?? 768),
			api: (optional("EMBED_API") ?? "ollama") as "ollama" | "openai",
			apiKey: optional("EMBED_API_KEY"),
			keepAlive: optional("EMBED_KEEP_ALIVE") ?? "2h",
		},
		/** Characters of core memory in each agent's prompt (team + its own). ~2.7 chars per token. */
		coreBudget: Number(optional("MEMORY_CORE_CHARS") ?? 1800),
	},
};
