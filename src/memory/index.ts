import { config } from "../config.ts";
import { openDb } from "./db.ts";
import { createEmbedder } from "./embed.ts";
import { MemoryStore } from "./store.ts";

/**
 * Opens team memory, or returns undefined when DATABASE_URL is unset or Postgres is unreachable at startup:
 * the agents then run without memory tools rather than not at all.
 */
export async function openMemory(log: (line: string) => void = console.log): Promise<MemoryStore | undefined> {
	const { databaseUrl, embed, coreBudget } = config.memory;
	if (!databaseUrl) {
		log("[memory] DATABASE_URL vazio: agentes sem memória de longo prazo");
		return undefined;
	}
	const store = new MemoryStore(openDb(databaseUrl), createEmbedder(embed, log), { coreBudget });
	try {
		await store.init();
	} catch (error) {
		log(`[memory] Postgres indisponível, agentes sem memória nesta execução: ${error instanceof Error ? error.message : error}`);
		await store.close().catch(() => {});
		return undefined;
	}
	const stats = await store.stats();
	log(`[memory] ${stats.total} memórias (${stats.core} no núcleo), embeddings ${embed.model}@${embed.url}`);
	// Vectors missing from an embedder outage: fill in the background, now and every 10 minutes.
	const fill = () =>
		store
			.backfill()
			.then((n) => n > 0 && log(`[memory] ${n} embedding(s) preenchido(s)`))
			.catch((error) => log(`[memory] backfill: ${error instanceof Error ? error.message : error}`));
	void fill();
	setInterval(fill, 600_000).unref();
	return store;
}
