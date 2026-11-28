import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createModels, type MutableModels } from "@earendil-works/pi-ai";
import { ensureOllamaApiKey, OLLAMA_PROVIDER_ID, ollamaCloudProvider } from "./providers/ollama-cloud.ts";

export type ModelRef = { provider: string; modelId: string };

/** Models collection for the daemon: Ollama Cloud, catalog refreshed at startup. */
export async function openModels(dataDir: string): Promise<MutableModels> {
	mkdirSync(dataDir, { recursive: true });
	if (!ensureOllamaApiKey()) {
		throw new Error("No Ollama Cloud key: set OLLAMA_API_KEY in .env (or log in with pi: ~/.pi/agent/auth.json)");
	}
	const models = createModels();
	models.setProvider(ollamaCloudProvider({ cacheFile: join(dataDir, "ollama-models.json") }));
	const result = await models.refresh({ providers: [OLLAMA_PROVIDER_ID] });
	const error = result.errors.get(OLLAMA_PROVIDER_ID);
	if (error) console.warn(`[models] Ollama Cloud catalog refresh failed, using cache: ${error.message}`);
	return models;
}

/** Throws with the available ids when a configured model is unknown. */
export function assertModel(models: MutableModels, ref: ModelRef, source: string): void {
	if (models.getModel(ref.provider, ref.modelId)) return;
	const known = models.getModels(ref.provider).map((m) => m.id);
	throw new Error(
		`${source}: unknown model ${ref.provider}/${ref.modelId}. ` +
			(known.length ? `Available: ${known.join(", ")}` : `Provider ${ref.provider} has no models.`),
	);
}
