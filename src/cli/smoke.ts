// npm run smoke -- [modelId] [thinking]
// End to end on Ollama Cloud: pi-durable Harness on SQLite, a bash tool call, an answer, then reopen
// and check the transcript survived.
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { AssistantEntry, createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { assertModel, openModels } from "../models.ts";
import { OLLAMA_PROVIDER_ID } from "../providers/ollama-cloud.ts";

const context = BACKGROUND_CONTEXT;
const modelId = process.argv[2] ?? "glm-5.3-flash";
const thinkingLevel = (process.argv[3] ?? "low") as ModelThinkingLevel;
const model = { provider: OLLAMA_PROVIDER_ID, modelId };

const models = await openModels(resolve(process.env.DATA_DIR ?? "data"));
assertModel(models, model, "smoke");
const registry = createRegistry();
registry.install(CodingTools);

const dir = mkdtempSync(join(tmpdir(), "durable-ctl-smoke-"));
const file = join(dir, "smoke.sqlite");
const open = async () =>
	Harness.open(
		await openNodeSqliteStorage(file),
		{ models, registry, env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? dir }) },
		context,
	);

const text = (m: AssistantMessage | undefined) =>
	(m?.content ?? []).flatMap((c) => (c.type === "text" ? [c.text] : [])).join("").trim();

// A value the model cannot guess: it must call a tool to read it.
const secret = randomUUID().slice(0, 8);
writeFileSync(join(dir, "secret.txt"), secret);

let harness = await open();
const root = await harness.root(context, { agent: { model, thinkingLevel, cwd: dir } });
const agent = await root.agent(context);
console.log(`modelo ${modelId}, thinking ${thinkingLevel}, tools: ${agent.tools.map((t) => t.name).join(", ")}`);
const started = Date.now();
const submission = await root.submit(
	{ type: "input", content: "Use the bash tool to run `cat secret.txt` in the working directory and reply with only its output." },
	context,
);
const settled = await submission.wait(context);
if (settled.status !== "done" || settled.type !== "input") {
	console.error("FALHOU:", JSON.stringify(settled));
	process.exitCode = 1;
} else {
	const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
	console.log(`resposta em ${Date.now() - started}ms: ${JSON.stringify(text(answer?.model?.[0] as AssistantMessage))}`);
	const page = await root.entries({}, 50, undefined, context);
	const tools = page.items.flatMap((e) => (e.model?.[0]?.role === "toolResult" ? [e.model[0].toolName] : []));
	console.log(`esperado: ${JSON.stringify(secret)}`);
	console.log(`tool calls: ${tools.join(", ") || "nenhuma"}`);
	const usage = await harness.usage(context);
	console.log("usage:", JSON.stringify(usage.models));
}
await harness.close(context);

// Reopen: the conversation and its entries are still there.
harness = await open();
const again = await harness.root(context);
const count = (await again.entries({}, 100, undefined, context)).items.length;
console.log(`após reabrir: mesma conversa=${again.id === root.id}, ${count} entries`);
await harness.close(context);
rmSync(dir, { recursive: true, force: true });
