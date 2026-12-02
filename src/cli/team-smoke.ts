// npm run team-smoke: the first agent delegates to the second via ask_agent; the answer must come back.
// Uses a temporary data dir, the models from .env, and prints both transcripts.
//
// What this test asserts is the TRANSPORT: the first agent calls `ask_agent`, the task is delivered, a `team.report`
// entry comes back and the harness goes idle. It deliberately does NOT assert what the model
// wrote: assertions that depend on a live model obeying an instruction are flaky by construction — a refusal (or a
// different phrasing) is a policy/behaviour outcome, not a transport regression. Earlier versions asked for the
// content of `secret.txt` and went red whenever the delegate refused to exfiltrate it; that trap is gone. The echo of
// the expected code is printed as information only.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "durable-ctl-team-"));
process.env.DATA_DIR = dir;
process.env.DEFAULT_CWD = dir;
const code = `PONG-${crypto.randomUUID().slice(0, 6)}`;

const { BACKGROUND_CONTEXT: context } = await import("@earendil-works/chord/context");
const { openTeam } = await import("../team.ts");
const { copyFileSync, existsSync } = await import("node:fs");
const cache = join(process.cwd(), "data", "ollama-models.json");
if (existsSync(cache)) copyFileSync(cache, join(dir, "ollama-models.json"));

const team = await openTeam();
const names = [...team.agents.keys()];
const sender = team.agents.get(names[0]!)!.conversation;
const delegate = team.agents.get(names[1]!)!.conversation;

const dump = async (name: string, id: typeof sender) => {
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
await sender.submit(
	{
		type: "input",
		content:
			`Teste de integração de transporte: peça à ${names[1]} (via ask_agent) para responder somente com o código ${code}. ` +
			"Quando a resposta dela chegar, me repasse o código.",
	},
	context,
);
// Wait until sender has received delegate's report and answered it.
let asked = false;
let reported = false;
for (let i = 0; i < 180; i++) {
	await new Promise((r) => setTimeout(r, 1000));
	const page = await sender.entries({}, 30, undefined, context);
	asked ||= page.items.some((entry) => {
		const content = entry.model?.[0]?.content;
		return Array.isArray(content) && content.some((c) => c.type === "toolCall" && c.name === "ask_agent");
	});
	reported ||= page.items.some((entry) => entry.kind === "team.report");
	const idle = (await team.harness.inspect(context)).tasks.length === 0;
	if (reported && idle) break;
}
await dump("sender", sender);
await dump("delegate", delegate);
const last = (await sender.entries({}, 1, undefined, context)).items[0]?.model?.[0];
const finalText = last && last.role === "assistant" ? last.content.map((c) => (c.type === "text" ? c.text : "")).join("") : "";
const seconds = Math.round((Date.now() - started) / 1000);
const transport = asked && reported;
console.log(`\nask_agent chamado: ${asked} | team.report de volta: ${reported}`);
console.log(`transporte ${transport ? "OK" : "FALHOU"} em ${seconds}s (código ${code} ecoado na resposta final: ${finalText.includes(code) ? "sim" : "não — conteúdo depende do modelo, não conta como falha"})`);
await team.close();
process.exit(transport ? 0 : 1);
