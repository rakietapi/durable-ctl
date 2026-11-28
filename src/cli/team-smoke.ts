// npm run team-smoke: sechzehn delegates to vierzehn via ask_agent; the answer must come back to sechzehn.
// Uses a temporary data dir, the models from .env, and prints both transcripts.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "durable-ctl-team-"));
process.env.DATA_DIR = dir;
process.env.DEFAULT_CWD = dir;
const secret = crypto.randomUUID().slice(0, 8);
writeFileSync(join(dir, "secret.txt"), secret);

const { BACKGROUND_CONTEXT: context } = await import("@earendil-works/chord/context");
const { openTeam } = await import("../team.ts");
const { copyFileSync, existsSync } = await import("node:fs");
const cache = join(process.cwd(), "data", "ollama-models.json");
if (existsSync(cache)) copyFileSync(cache, join(dir, "ollama-models.json"));

const team = await openTeam();
const sechzehn = team.agents.get("sechzehn")!.conversation;
const vierzehn = team.agents.get("vierzehn")!.conversation;

const dump = async (name: string, id: typeof sechzehn) => {
	const page = await id.entries({ order: "ascending" }, 100, undefined, context);
	console.log(`\n── ${name} ──`);
	for (const entry of page.items) {
		const m = entry.model?.[0];
		if (!m || m.role === "system") continue;
		const text =
			typeof m.content === "string"
				? m.content
				: m.content.map((c) => (c.type === "text" ? c.text : c.type === "toolCall" ? `🔧 ${c.name}(${JSON.stringify(c.arguments)})` : "")).join(" ");
		console.log(`${m.role.padEnd(10)} ${text.replace(/\s+/g, " ").slice(0, 220)}`);
	}
};

const started = Date.now();
await sechzehn.submit(
	{
		type: "input",
		content:
			"Teste de integração: peça à vierzehn (via ask_agent) para rodar `cat secret.txt` no diretório de trabalho dela e responder só com a saída. " +
			"Quando a resposta dela chegar, me diga qual foi o valor.",
	},
	context,
);
// Wait until sechzehn has received vierzehn's report and answered it.
for (let i = 0; i < 180; i++) {
	await new Promise((r) => setTimeout(r, 1000));
	const page = await sechzehn.entries({}, 30, undefined, context);
	const gotReport = page.items.some((e) => e.kind === "team.report");
	const idle = (await team.harness.inspect(context)).tasks.length === 0;
	if (gotReport && idle) break;
}
await dump("sechzehn", sechzehn);
await dump("vierzehn", vierzehn);
const last = (await sechzehn.entries({}, 1, undefined, context)).items[0]?.model?.[0];
const finalText = last && last.role === "assistant" ? last.content.map((c) => (c.type === "text" ? c.text : "")).join("") : "";
console.log(`\nesperado ${secret} → ${finalText.includes(secret) ? "OK" : "FALHOU"} em ${Math.round((Date.now() - started) / 1000)}s`);
await team.close();
