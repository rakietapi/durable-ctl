// Embeddings from Ollama (/api/embed) or any OpenAI-compatible server (/v1/embeddings), so the VPS can run either.
// Failures return undefined: memory keeps working on full-text + trigram, and missing vectors are backfilled later.

export type Embedder = {
	readonly model: string;
	readonly dim: number;
	/** Vectors for documents (what is stored). */
	documents(texts: string[]): Promise<number[][] | undefined>;
	/** Vector for a search query. */
	query(text: string): Promise<number[] | undefined>;
	healthy(): Promise<boolean>;
};

export type EmbedConfig = { url: string; model: string; dim: number; api: "ollama" | "openai"; apiKey?: string; keepAlive: string };

const TIMEOUT_MS = 120_000; // a cold model load can take a while

/** embeddinggemma was trained with task prefixes; other models take the raw text. */
function prefixes(model: string): { doc: (t: string) => string; query: (t: string) => string } {
	if (model.startsWith("embeddinggemma")) {
		return { doc: (t) => `title: none | text: ${t}`, query: (t) => `task: search result | query: ${t}` };
	}
	if (model.startsWith("nomic-embed")) return { doc: (t) => `search_document: ${t}`, query: (t) => `search_query: ${t}` };
	return { doc: (t) => t, query: (t) => t };
}

export function createEmbedder(config: EmbedConfig, log: (line: string) => void = console.warn): Embedder {
	const prefix = prefixes(config.model);
	let lastError = "";
	const call = async (input: string[]): Promise<number[][] | undefined> => {
		try {
			const base = config.url.replace(/\/+$/, "");
			const headers: Record<string, string> = { "Content-Type": "application/json" };
			if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
			const signal = AbortSignal.timeout(TIMEOUT_MS);
			let vectors: number[][];
			if (config.api === "ollama") {
				const body = JSON.stringify({ model: config.model, input, keep_alive: config.keepAlive, truncate: true });
				const response = await fetch(`${base}/api/embed`, { method: "POST", headers, body, signal });
				if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
				vectors = ((await response.json()) as { embeddings: number[][] }).embeddings;
			} else {
				const body = JSON.stringify({ model: config.model, input, dimensions: config.dim });
				const response = await fetch(`${base}/v1/embeddings`, { method: "POST", headers, body, signal });
				if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
				vectors = ((await response.json()) as { data: { embedding: number[] }[] }).data.map((d) => d.embedding);
			}
			if (vectors.some((v) => v.length !== config.dim)) {
				throw new Error(`modelo ${config.model} devolveu ${vectors[0]?.length} dimensões, EMBED_DIM=${config.dim}`);
			}
			lastError = "";
			return vectors;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			// Log once per distinct failure, not on every call.
			if (message !== lastError) log(`[memory] embeddings indisponíveis (${config.url}, ${config.model}): ${message}`);
			lastError = message;
			return undefined;
		}
	};
	return {
		model: config.model,
		dim: config.dim,
		documents: (texts) => (texts.length === 0 ? Promise.resolve([]) : call(texts.map(prefix.doc))),
		query: async (text) => (await call([prefix.query(text)]))?.[0],
		healthy: async () => (await call(["ping"])) !== undefined,
	};
}
