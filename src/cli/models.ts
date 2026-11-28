// npm run models            → list Ollama Cloud models usable by the agents (tool calling)
// npm run models -- <id>    → also send a one-line test prompt to that model
import "dotenv/config";
import { resolve } from "node:path";
import { openModels } from "../models.ts";
import { OLLAMA_PROVIDER_ID } from "../providers/ollama-cloud.ts";

const dataDir = resolve(process.env.DATA_DIR ?? "data");
const models = await openModels(dataDir);
const list = models.getModels(OLLAMA_PROVIDER_ID);
console.log(`${list.length} modelos com tool calling em ${OLLAMA_PROVIDER_ID}:\n`);
for (const m of list) {
	const flags = [m.reasoning ? "thinking" : "", m.input.includes("image") ? "vision" : ""].filter(Boolean).join(",");
	console.log(`  ${OLLAMA_PROVIDER_ID}/${m.id.padEnd(32)} ctx ${String(m.contextWindow).padStart(8)}  ${flags}`);
}

const probe = process.argv[2];
if (probe) {
	const model = models.getModel(OLLAMA_PROVIDER_ID, probe);
	if (!model) throw new Error(`Modelo desconhecido: ${probe}`);
	console.log(`\nTestando ${probe}...`);
	const started = Date.now();
	const answer = await models.completeSimple(model, {
		messages: [{ role: "user", content: "Responda apenas: ok", timestamp: Date.now() }],
	});
	const text = answer.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
	console.log(`stopReason=${answer.stopReason} em ${Date.now() - started}ms → ${JSON.stringify(text.trim())}`);
	if (answer.errorMessage) console.log(`erro: ${answer.errorMessage}`);
}
