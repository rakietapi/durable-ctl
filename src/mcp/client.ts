// Streamable HTTP MCP client: bearer auth, per-server timeouts, and the discovery cache.
//
// Two properties the rest of the daemon relies on:
// - `listTools` is retried once (a read, safe to repeat). `callTool` is never retried: an MCP tool may send an email or
//   charge a card, and the protocol has no idempotency key, so a repeat could duplicate a side effect.
// - one connection per call, closed afterwards. A long-lived client would keep a session the server may silently drop,
//   and a dead session would surface as a failed tool call with no retry allowed.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkExcludeTypo, MCP_DISCOVERY_TIMEOUT_MS, type McpBindings, type McpServerDefinition } from "../config/mcp.ts";

export const MCP_CLIENT_NAME = "durable-ctl";

/** What `tools/list` returns, kept as the SDK types it (the schema is the SDK's job, not ours). */
export type McpTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];
export type McpCallResult = Awaited<ReturnType<Client["callTool"]>>;

/** What one agent may see of one server. Scopes are per agent: with a per-agent API key the gateway may expose a
 * different tool list to each mailbox, so the list is never shared between agents. */
export type AgentTools = { agent: string; tools: McpTool[]; source: "live" | "cache" };
export type ServerTools = { server: McpServerDefinition; agents: AgentTools[] };
export type Discovery = { servers: ServerTools[] };

type Log = (line: string) => void;

/** Every secret that must never reach a log line: the agent's token and any header value long enough that a substring
 * hit cannot be a coincidence. Short values are left alone (a 1-char secret would shred the message, and the message is
 * the only diagnostic a failed discovery gives us). */
function secretsOf(server: McpServerDefinition, token?: string): string[] {
	return [token, ...Object.values(server.headers)].filter((value): value is string => typeof value === "string" && value.length >= 8);
}

/** Redacts the secrets from a message. The `Bearer` form is always scrubbed; a bare value only when it is long enough
 * that a substring hit cannot be a coincidence — a short token replaced by substring destroys the message ("Request
 * timed out" became "Reques*** ***imed ou***" with a 1-char token) and the message is the only diagnostic we get. */
function errorMessage(error: unknown, secrets: readonly string[] = []): string {
	const raw = error instanceof Error ? error.message : String(error);
	let text = `${raw}${causeOf(error, raw)}`;
	for (const secret of secrets) {
		text = text.split(`Bearer ${secret}`).join("Bearer ***");
		if (secret.length >= 8) text = text.split(secret).join("***");
	}
	return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

/** undici hides the real reason in `error.cause`: `TypeError: fetch failed` alone makes "server down", "wrong host" and
 * "TLS rejected" the same log line. Walk up to three levels and append `<CODE> <address>:<port>` when there is one. */
function causeOf(error: unknown, base: string): string {
	let current: unknown = error;
	for (let depth = 0; depth < 3; depth += 1) {
		const cause = (current as { cause?: unknown } | null | undefined)?.cause;
		if (!cause || typeof cause !== "object") return "";
		const { code, address, port, message } = cause as { code?: unknown; address?: unknown; port?: unknown; message?: unknown };
		if (typeof code === "string") {
			const where = typeof address === "string" ? `${address}${typeof port === "number" ? `:${port}` : ""}` : "";
			return ` (${where ? `${code} ${where}` : code})`;
		}
		// No `code` (fetch refuses to connect at all, e.g. a forbidden port): the plain message is all there is.
		if (typeof message === "string" && message && message !== base) return ` (${message})`;
		current = cause;
	}
	return "";
}

/** Transport that aborts the REQUEST at the deadline. The SDK's own `timeout`/`maxTotalTimeout` are protocol-level
 * timers: they reject the pending request but leave the socket open, so a server that accepts the connection and never
 * answers overshoots the budget (measured: 5540 ms for a 5000 ms budget). The transport overwrites `requestInit.signal`
 * with its own controller, so the deadline has to come in through a wrapped `fetch`. */
function transportOf(server: McpServerDefinition, token: string | undefined, deadline: AbortSignal): StreamableHTTPClientTransport {
	const fetchWithDeadline: typeof fetch = (input, init) => {
		const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
		return fetch(input, { ...init, signal });
	};
	// The catalog's headers go in first so the transport-critical ones the SDK manages (Accept) and the agent's own
	// credential (Authorization, only when `auth: "bearer"`) cannot be shadowed by a config entry: `headersOf` rejects
	// both when they would conflict.
	const headers: Record<string, string> = { Accept: "application/json, text/event-stream", ...server.headers };
	if (token) headers.Authorization = `Bearer ${token}`;
	return new StreamableHTTPClientTransport(new URL(server.url), {
		requestInit: { headers },
		fetch: fetchWithDeadline,
		reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
	});
}

/** `deadlineAt` is an absolute instant (`Date.now()`-based), not a duration: every request of the attempt — connect,
 * `tools/list`, each page — computes its own remaining time from the SAME deadline, so a slow first request cannot
 * extend the budget of the next one. */
async function withClient<T>(server: McpServerDefinition, token: string | undefined, deadlineAt: number, run: (client: Client) => Promise<T>): Promise<T> {
	const client = new Client({ name: MCP_CLIENT_NAME, version: "1.0.0" }, { capabilities: {} });
	const deadline = AbortSignal.timeout(Math.max(1, deadlineAt - Date.now()));
	try {
		const remaining = Math.max(1, deadlineAt - Date.now());
		await client.connect(transportOf(server, token, deadline), { timeout: remaining, maxTotalTimeout: remaining });
		return await run(client);
	} finally {
		await client.close().catch(() => {});
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Pause between the two `tools/list` attempts. Never crosses the deadline: if the remaining time is not enough for the
 * whole pause, the retry is not worth trying and the attempt is over. */
const RETRY_PAUSE_MS = 250;

/** `tools/list`, following `nextCursor` (capped), with one retry: a read is safe to repeat.
 * `budgetMs` is a deadline for BOTH attempts plus the pause between them: the boot waits at most this long for one
 * server/agent, whether it answers slowly, hangs, or fails twice. */
export async function listTools(server: McpServerDefinition, token: string | undefined, budgetMs = server.timeoutMs): Promise<McpTool[]> {
	const deadline = Date.now() + budgetMs;
	let lastError: unknown;
	for (let attempt = 1; attempt <= 2; attempt += 1) {
		if (deadline - Date.now() <= 0) break;
		try {
			return await withClient(server, token, deadline, async (client) => {
				const tools: McpTool[] = [];
				let cursor: string | undefined;
				for (let page = 0; page < 20; page += 1) {
					const pageBudget = Math.max(1, deadline - Date.now());
					const result = await client.listTools(cursor ? { cursor } : undefined, { timeout: pageBudget, maxTotalTimeout: pageBudget });
					tools.push(...result.tools);
					cursor = result.nextCursor;
					if (!cursor) break;
				}
				return tools;
			});
		} catch (error) {
			lastError = error;
			// Not enough time left for the whole pause: a retry that starts closer to the deadline than the pause itself
			// is not a retry, it is the deadline with extra steps.
			if (attempt === 2 || deadline - Date.now() <= RETRY_PAUSE_MS) break;
			await sleep(RETRY_PAUSE_MS);
		}
	}
	// Only a timeout of our own deadline becomes a deadline message: a refused connection that happened to arrive at the
	// end of the budget is still a refused connection, and "Request timed out" points the reader to the wrong place.
	if (isDeadlineError(lastError)) throw new Error(`excedeu ${budgetMs} ms`);
	throw new Error(errorMessage(lastError, secretsOf(server, token)));
}

/** The SDK reports our deadline as "Request timed out"; the transport reports it as an abort of the request. */
function isDeadlineError(error: unknown): boolean {
	if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return true;
	if (error instanceof Error && error.cause instanceof Error && error.cause.name === "TimeoutError") return true;
	return /aborted|timed? ?out/i.test(errorMessage(error));
}

/** One `tools/call`. No retry, by design: the protocol offers no idempotency guarantee. */
export async function callTool(server: McpServerDefinition, token: string | undefined, tool: string, args: Record<string, unknown>): Promise<McpCallResult> {
	try {
		return await withClient(server, token, Date.now() + server.timeoutMs, (client) =>
			client.callTool({ name: tool, arguments: args }, undefined, { timeout: server.timeoutMs, maxTotalTimeout: server.timeoutMs }),
		);
	} catch (error) {
		throw new Error(errorMessage(error, secretsOf(server, token)));
	}
}

// ─── Discovery cache ────────────────────────────────────────────────────────
// Names, descriptions, input schemas and annotations: no tokens, no URLs with credentials. It lets a server that is
// down at boot keep its tools (when the server opts into `useCacheWhenDown`) and gives `mcp-tools.json` a diagnostic
// value.

/** Cached per agent: an entry keyed by agent name, never by token or hash, so scopes never mix and no credential ever
 * reaches the file. A v1 entry (flat `tools`) is ignored: it cannot be attributed to an agent, so it is re-discovered. */
type CachedTool = { name: string; description?: string; inputSchema?: McpTool["inputSchema"]; annotations?: McpTool["annotations"] };
type CachedTools = { checkedAt: string; tools: CachedTool[] };
type CacheEntry = { url: string; agents: Record<string, CachedTools> };
type Cache = Record<string, CacheEntry>;

function cacheFile(dataDir: string): string {
	return join(dataDir, "mcp-tools.json");
}

function readCache(dataDir: string): Cache {
	const file = cacheFile(dataDir);
	if (!existsSync(file)) return {};
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; servers?: Record<string, unknown> };
		// v1 (flat `tools`) cannot be attributed to an agent; v2 dropped schema and annotations and forced every cached
		// tool into `replay: "unsafe"`. Both are re-discovered instead of trusted.
		if (parsed.version !== CACHE_VERSION) return {};
		const servers = parsed.servers;
		if (!servers || typeof servers !== "object") return {};
		const cache: Cache = {};
		for (const [name, entry] of Object.entries(servers)) {
			const value = entry as Partial<CacheEntry> | undefined;
			if (!value || typeof value.url !== "string" || !value.agents || typeof value.agents !== "object") continue;
			const agents: Record<string, CachedTools> = {};
			for (const [agent, tools] of Object.entries(value.agents as Record<string, Partial<CachedTools>>)) {
				if (!tools || !Array.isArray(tools.tools)) continue;
				agents[agent] = {
					checkedAt: String(tools.checkedAt ?? ""),
					tools: tools.tools.filter((tool): tool is CachedTool => typeof tool?.name === "string"),
				};
			}
			cache[name] = { url: value.url, agents };
		}
		return cache;
	} catch {
		return {};
	}
}

function writeCache(dataDir: string, cache: Cache): void {
	try {
		mkdirSync(dataDir, { recursive: true });
		writeFileSync(cacheFile(dataDir), `${JSON.stringify({ version: CACHE_VERSION, servers: cache }, null, "\t")}\n`);
	} catch {
		// A cache we cannot write is not worth a failed boot.
	}
}

/** Bumped whenever the shape changes: a cache from another version is ignored, never migrated. */
const CACHE_VERSION = 3;

/** A tool served from cache keeps its `inputSchema` and `annotations` — both are public metadata the credential already
 * returns: args are still validated and `readOnlyHint` still decides whether the call is replayable. The mark stays as
 * a warning about the list being old (the server may have changed the tool since it was cached). */
const CACHE_MARK = "(lista de tools do cache: pode estar desatualizada)";

const EMPTY_SCHEMA: McpTool["inputSchema"] = { type: "object", properties: {} };

function fromCache(entry: CachedTools): McpTool[] {
	return entry.tools.map((tool) => ({
		name: tool.name,
		description: `${tool.description ?? tool.name} ${CACHE_MARK}`,
		inputSchema: tool.inputSchema ?? EMPTY_SCHEMA,
		...(tool.annotations ? { annotations: tool.annotations } : {}),
	}));
}

/**
 * Lists the tools of every configured server, PER AGENT: one discovery per agent with its own credential, in parallel,
 * and all of a server's attempts under a single `min(MCP_DISCOVERY_TIMEOUT_MS, server.timeoutMs)` deadline. A server
 * whose callers all fail is dropped (or served from each agent's own cached list when the server asked for that).
 */
export async function discoverMcp(
	servers: readonly McpServerDefinition[],
	options: { agents: readonly string[]; bindings: McpBindings; dataDir: string; log: Log },
): Promise<Discovery> {
	if (servers.length === 0) return { servers: [] };
	const { agents, bindings, dataDir, log } = options;
	const cache = readCache(dataDir);

	const found = await Promise.all(
		servers.map(async (server): Promise<ServerTools | undefined> => {
			const callers = agents.filter((agent) => bindings[agent]?.[server.name] !== undefined);
			if (callers.length === 0) {
				log(`[mcp] ${server.name}: nenhum agente vinculado, tools omitidas`);
				return undefined;
			}
			// Per server, not global: a server with a long `timeoutMs` still gets its discovery capped at the boot budget.
			const budget = Math.min(MCP_DISCOVERY_TIMEOUT_MS, server.timeoutMs);
			const scopes = await Promise.all(
				callers.map(async (agent): Promise<AgentTools | undefined> => {
					const binding = bindings[agent]![server.name]!;
					// The binding's definition, not the catalog's: `mergeInline` already applied the agent's overrides there.
					const definition = binding.server;
					const token = binding.access.token;
					if (definition.auth !== "none" && !token) {
						log(`[mcp] ${server.name}: ${agent} sem credencial, tools omitidas`);
						return undefined;
					}
					try {
						const tools = await listTools(definition, token, budget);
						checkExcludeTypo(definition, binding.access, agent, tools.map((tool) => tool.name), log);
						log(`[mcp] ${server.name}: ${tools.length} tools descobertas para ${agent}`);
						const entry = (cache[server.name] ??= { url: definition.url, agents: {} });
						entry.url = definition.url;
						entry.agents[agent] = {
							checkedAt: new Date().toISOString(),
							tools: tools.map(({ name, description, inputSchema, annotations }) => ({
								name,
								...(description ? { description } : {}),
								...(inputSchema ? { inputSchema } : {}),
								...(annotations ? { annotations } : {}),
							})),
						};
						return { agent, tools, source: "live" };
					} catch (error) {
						log(`[mcp] ${server.name}: descoberta de ${agent} falhou: ${errorMessage(error, secretsOf(definition, token))}`);
						const cached = cache[server.name];
						const own = cached && cached.url === definition.url ? cached.agents[agent] : undefined;
						if (!definition.useCacheWhenDown || !own || own.tools.length === 0) return undefined;
						checkExcludeTypo(definition, binding.access, agent, own.tools.map((tool) => tool.name), log);
						log(`[mcp] ${server.name}: ${own.tools.length} tools do cache de ${agent} (${own.checkedAt})`);
						return { agent, tools: fromCache(own), source: "cache" };
					}
				}),
			);
			const usable = scopes.filter((scope): scope is AgentTools => scope !== undefined);
			return usable.length > 0 ? { server, agents: usable } : undefined;
		}),
	);
	writeCache(dataDir, cache);
	return { servers: found.filter((entry): entry is ServerTools => entry !== undefined) };
}
