// npm run turns-smoke: a task longer than the turn limit gets the wrap-up notice and lands with a partial delivery.
import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "durable-ctl-turns-"));
process.env.DATA_DIR = dir;
process.env.DATABASE_URL = "";
process.env.DEFAULT_CWD = dir;
process.env.MAX_TURNS_VIERZEHN = "6";
const cache = join(process.cwd(), "data", "ollama-models.json");
if (existsSync(cache)) copyFileSync(cache, join(dir, "ollama-models.json"));

const { BACKGROUND_CONTEXT: context } = await import("@earendil-works/chord/context");
const { LiveDoc } = await import("@earendil-works/pi-durable");
const { openTeam } = await import("../team.ts");
const { TEST_HEADER } = await import("./fixtures.ts");
const team = await openTeam(() => {});
const vierzehn = team.agents.get("vierzehn")!.conversation;

const settled = await (
	await vierzehn.submit(
		{
			type: "input",
			content:
				`${TEST_HEADER}\nCrie 10 arquivos parte1.txt ... parte10.txt, cada um com o resultado de \`date +%N\`, ` +
				"UM arquivo por rodada de ferramenta (uma chamada bash por vez, sem juntar comandos). No fim, liste o que criou.",
		},
		context,
	)
).wait(context);
const page = await vierzehn.entries({ order: "ascending" }, 200, undefined, context);
let rounds = 0;
for (const e of page.items) {
	const m = e.model?.[0];
	if (e.kind === "team.wrapup") console.log(`  📣 aviso recebido após ${rounds} rodadas: ${JSON.stringify(e.data)}`);
	if (m?.role === "assistant") {
		if (m.content.some((c) => c.type === "toolCall")) rounds++;
		const text = m.content.map((c) => (c.type === "text" ? c.text : "")).join("").trim();
		if (text && !m.content.some((c) => c.type === "toolCall")) console.log(`  💬 ${text.replace(/\s+/g, " ").slice(0, 300)}`);
	}
}
let live = await team.harness.snapshot(LiveDoc, vierzehn.id, context);
if (live?.runFailure?.reason === "turn_limit") {
	// What the gateway does after a hard cut: ask once for the summary, without tools.
	const { TURN_LIMIT_SUMMARY } = await import("../extensions/budget.ts");
	console.log("  ✂ cortada; pedindo resumo (como o gateway faz)");
	const summary = await (await vierzehn.submit({ type: "input", content: TURN_LIMIT_SUMMARY }, context)).wait(context);
	const last = (await vierzehn.entries({}, 3, undefined, context)).items.find((e) => e.model?.[0]?.role === "assistant")?.model?.[0];
	console.log(`  📋 resumo (${summary.status}): ${last?.role === "assistant" ? last.content.map((c) => (c.type === "text" ? c.text : "")).join("").replace(/s+/g, " ").slice(0, 300) : ""}`);
}
console.log(`status: ${settled.status}${settled.status === "unanswered" ? ` (${settled.reason})` : ""}; rodadas: ${rounds}/6; falha: ${live?.runFailure?.reason ?? "nenhuma"}`);
await team.close();
