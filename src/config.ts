import "dotenv/config";
import { resolve } from "node:path";
import { ROOT } from "./config/root.ts";

export { ROOT };
export * from "./config/agents.ts";

function optional(name: string): string | undefined {
	const value = process.env[name]?.trim();
	return value ? value : undefined;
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

/** Infrastructure only. Per-agent behaviour lives in `config/agents.local.json`. */
export const config = {
	dataDir,
	scratchDir: resolve(dataDir, "scratch"),
	scratchRetentionDays: Number(optional("SCRATCH_RETENTION_DAYS") ?? 7),
	outboxDir: resolve(dataDir, "outbox"),
	guildId: optional("DISCORD_GUILD_ID"),
	allowedUsers: parseIds(optional("DISCORD_OWNER_ID"), optional("DISCORD_ALLOWED_USERS")),
	people: parsePeople(optional("DISCORD_PEOPLE")),
	maxUploadBytes: Number(optional("DISCORD_MAX_UPLOAD_MB") ?? 10) * 1024 * 1024,
	maxDownloadBytes: Number(optional("DISCORD_MAX_DOWNLOAD_MB") ?? 50) * 1024 * 1024,
	notifyChannelId: optional("DISCORD_NOTIFY_CHANNEL_ID"),
	/** Global defaults; per-agent values win (config file, then env). */
	maxTurns: Number(optional("MAX_TURNS") ?? 100),
	contextMaxTokens: Number(optional("CONTEXT_MAX_TOKENS") ?? 64_000),
	contextKeepTokens: Number(optional("CONTEXT_KEEP_TOKENS") ?? 12_000),
	idleResetMinutes: Number(optional("CONTEXT_IDLE_RESET_MIN") ?? 45),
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
		coreBudget: Number(optional("MEMORY_CORE_CHARS") ?? 1800),
	},
};
