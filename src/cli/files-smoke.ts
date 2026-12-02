// npm run files-smoke: an agent writes a report in its scratchpad and sends it with send_file; checks the outbox entry.
import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "durable-ctl-files-"));
process.env.DATA_DIR = dir;
const cache = join(process.cwd(), "data", "ollama-models.json");
if (existsSync(cache)) copyFileSync(cache, join(dir, "ollama-models.json"));

const { BACKGROUND_CONTEXT: context } = await import("@earendil-works/chord/context");
const { openTeam } = await import("../team.ts");
const { TEST_HEADER } = await import("./fixtures.ts");
const team = await openTeam();
const [firstName] = [...team.agents.keys()];
const agent = team.agents.get(firstName!)!.conversation;

const submission = await agent.submit(
	{
		type: "input",
		content:
			`${TEST_HEADER}\n` +
			"Crie no seu scratchpad um arquivo relatorio.md com um título e a saída de `node -v`, e me envie o arquivo pelo Discord.",
	},
	context,
);
const settled = await submission.wait(context);
console.log("status:", settled.status);
const page = await agent.entries({ order: "ascending" }, 100, undefined, context);
for (const entry of page.items) {
	const m = entry.model?.[0];
	if (!m || m.role === "system") continue;
	if (m.role === "toolResult") {
		console.log(`toolResult ${m.toolName}: ${JSON.stringify(m.details ?? null).slice(0, 300)}`);
	} else if (m.role === "assistant") {
		const parts = m.content.map((c) => (c.type === "text" ? c.text : c.type === "toolCall" ? `🔧 ${c.name}(${JSON.stringify(c.arguments).slice(0, 160)})` : ""));
		console.log(`assistant ${parts.join(" ").replace(/\s+/g, " ").slice(0, 300)}`);
	}
}
const sent = page.items.find((e) => e.model?.[0]?.role === "toolResult" && e.model[0].toolName === "send_file");
const files = ((sent?.model?.[0] as { details?: { discordFiles?: { path: string }[] } } | undefined)?.details?.discordFiles ?? []);
console.log(`\nsend_file: ${files.length} arquivo(s); no outbox: ${files.every((f) => existsSync(f.path)) ? "sim" : "não"}`);
await team.close();
