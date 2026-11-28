// Ollama Cloud as a pi-ai provider: OpenAI-compatible chat completions at https://ollama.com/v1.
// The catalog comes from GET /v1/models + POST /api/show (capabilities, context length), cached on disk
// so the daemon starts offline with the last known list.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createProvider, envApiKeyAuth, type Model, type Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

export const OLLAMA_PROVIDER_ID = "ollama-cloud";
const OLLAMA_BASE = "https://ollama.com";
const BASE_URL = `${OLLAMA_BASE}/v1`;
const FETCH_TIMEOUT_MS = 10_000;
const SHOW_CONCURRENCY = 6;
/** Not chat models: routers and the like. */
const EXCLUDED_FAMILIES = new Set(["clef", "clef-flash"]);

type ChatModel = Model<"openai-completions">;
type ShowResponse = { capabilities?: string[]; model_info?: Record<string, unknown> | null };

/**
 * Use OLLAMA_API_KEY from the environment; otherwise reuse the key pi already stores in
 * ~/.pi/agent/auth.json ("ollama-cloud": { "type": "api_key", "key": ... }).
 */
export function ensureOllamaApiKey(): boolean {
	if (process.env.OLLAMA_API_KEY?.trim()) return true;
	const authPath = join(homedir(), ".pi", "agent", "auth.json");
	if (!existsSync(authPath)) return false;
	try {
		const auth = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, { type?: string; key?: string }>;
		const key = auth[OLLAMA_PROVIDER_ID]?.type === "api_key" ? auth[OLLAMA_PROVIDER_ID]?.key : undefined;
		if (!key) return false;
		process.env.OLLAMA_API_KEY = key;
		return true;
	} catch {
		return false;
	}
}

function contextLength(info: Record<string, unknown> | null | undefined): number {
	for (const [key, value] of Object.entries(info ?? {})) {
		if (key.endsWith(".context_length") && typeof value === "number" && Number.isInteger(value) && value > 0) return value;
	}
	return 128_000;
}

function toModel(id: string, show: ShowResponse): ChatModel {
	const caps = show.capabilities ?? [];
	const reasoning = caps.includes("thinking");
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: OLLAMA_PROVIDER_ID,
		baseUrl: BASE_URL,
		reasoning,
		// Ollama accepts reasoning_effort none/low/medium/high/max.
		...(reasoning
			? { thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: "max" } }
			: {}),
		input: caps.includes("vision") ? ["text", "image"] : ["text"],
		// Subscription billing: no per-token price.
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: contextLength(show.model_info),
		maxTokens: 32_768,
		compat: {
			supportsDeveloperRole: false,
			supportsReasoningEffort: true,
			supportsStore: false,
			maxTokensField: "max_tokens",
			supportsUsageInStreaming: true,
			requiresToolResultName: false,
			requiresAssistantAfterToolResult: false,
			requiresThinkingAsText: false,
			thinkingFormat: "openai",
			supportsStrictMode: false,
		},
	} as ChatModel;
}

async function fetchJson<T>(url: string, init: RequestInit, signal: AbortSignal): Promise<T> {
	const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const response = await fetch(url, { ...init, signal: AbortSignal.any([signal, timeout]) });
	if (!response.ok) throw new Error(`${init.method ?? "GET"} ${url}: HTTP ${response.status}`);
	return (await response.json()) as T;
}

async function fetchCatalog(apiKey: string, signal: AbortSignal): Promise<ChatModel[]> {
	const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
	const list = await fetchJson<{ data?: { id: string }[] }>(`${BASE_URL}/models`, { headers }, signal);
	const ids = (list.data ?? []).map((m) => m.id).filter((id) => !EXCLUDED_FAMILIES.has(id.split(":", 1)[0]!));
	const models: ChatModel[] = [];
	let next = 0;
	const worker = async () => {
		while (next < ids.length) {
			const id = ids[next++]!;
			try {
				const show = await fetchJson<ShowResponse>(
					`${OLLAMA_BASE}/api/show`,
					{ method: "POST", headers, body: JSON.stringify({ model: id }) },
					signal,
				);
				// The harness needs tool calling.
				if (show.capabilities?.includes("tools")) models.push(toModel(id, show));
			} catch {
				// One model failing /api/show does not drop the catalog.
			}
		}
	};
	await Promise.all(Array.from({ length: SHOW_CONCURRENCY }, worker));
	return models.sort((a, b) => a.id.localeCompare(b.id));
}

function readCache(path: string): ChatModel[] {
	try {
		return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as ChatModel[]) : [];
	} catch {
		return [];
	}
}

export function ollamaCloudProvider(options: { cacheFile: string }): Provider<"openai-completions"> {
	return createProvider<"openai-completions">({
		id: OLLAMA_PROVIDER_ID,
		name: "Ollama Cloud",
		baseUrl: BASE_URL,
		auth: { apiKey: envApiKeyAuth("Ollama Cloud API key", ["OLLAMA_API_KEY"]) },
		models: readCache(options.cacheFile),
		api: openAICompletionsApi(),
		fetchModels: async (context) => {
			const key = context.credential?.type === "api_key" ? context.credential.key : process.env.OLLAMA_API_KEY;
			if (!key || !context.allowNetwork) return readCache(options.cacheFile);
			const models = await fetchCatalog(key, context.signal);
			if (models.length > 0) writeFileSync(options.cacheFile, JSON.stringify(models, null, "\t"));
			return models;
		},
	});
}
