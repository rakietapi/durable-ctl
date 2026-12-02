// npm run context-smoke: compaction at the agent's token budget, and the fresh context after idleness.
// Temporary data dir, memory disabled, a small budget so it triggers in a few requests.
import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "durable-ctl-context-"));
process.env.DATA_DIR = dir;
process.env.DATABASE_URL = "";
import { firstAgentEnv } from "./fixtures.ts";
firstAgentEnv("CONTEXT_MAX_TOKENS", "12000");
const cache = join(process.cwd(), "data", "ollama-models.json");
if (existsSync(cache)) copyFileSync(cache, join(dir, "ollama-models.json"));

const { BACKGROUND_CONTEXT: context } = await import("@earendil-works/chord/context");
const { openTeam } = await import("../team.ts");
const { freshContextIfIdle } = await import("../context.ts");
const { TEST_HEADER } = await import("./fixtures.ts");
const team = await openTeam(() => {});
const [firstName] = [...team.agents.keys()];
const agent = team.agents.get(firstName!)!.conversation;

const lastPrompt = async () => {
	const items = (await agent.entries({}, 30, undefined, context)).items;
	const m = items.find((e) => e.model?.[0]?.role === "assistant")?.model?.[0];
	return m?.role === "assistant" ? m.usage.input + m.usage.cacheRead : 0;
};
const say = async (text: string) => {
	await (await agent.submit({ type: "input", content: `${TEST_HEADER}\n${text}` }, context)).wait(context);
	await agent.waitForIdle(context);
	return lastPrompt();
};

// A long "document" per message so the context grows fast (~3k tokens each).
const filler = (n: number) =>
	Array.from({ length: 60 }, (_, i) => `Requisito ${n}.${i}: o módulo ${n} deve registrar o evento ${i} com carimbo de tempo e origem.`).join("\n");
console.log("── crescimento até o teto de 12k (compactação)");
for (let n = 1; n <= 6; n++) {
	const prompt = await say(`Anote estes requisitos do módulo ${n} e responda só "ok ${n}":\n${filler(n)}`);
	const compactions = (await agent.entries({}, 200, undefined, context)).items.filter((e) => e.kind === "pi.compaction").length;
	console.log(`  msg ${n}: contexto da requisição ${Math.round(prompt / 100) / 10}k tokens; compactações até agora: ${compactions}`);
}

console.log("\n── nova tarefa após 2h ociosa (reset com passagem)");
const before = await lastPrompt();
const fresh = await freshContextIfIdle(team.harness, agent, Date.now() + 2 * 3600_000);
console.log(`  reset: ${JSON.stringify(fresh)}`);
const after = await say("Nova tarefa: em uma frase, qual foi sua última resposta antes desta mensagem?");
const answer = (await agent.entries({}, 5, undefined, context)).items.find((e) => e.model?.[0]?.role === "assistant")?.model?.[0];
console.log(`  contexto: antes ${Math.round(before / 100) / 10}k → depois ${Math.round(after / 100) / 10}k tokens`);
console.log(`  resposta (continuidade via passagem): ${answer?.role === "assistant" ? answer.content.map((c) => (c.type === "text" ? c.text : "")).join("").slice(0, 160) : ""}`);
await team.close();
