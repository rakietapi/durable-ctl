// npm run memory-smoke: an agent uses the core section, recall and remember against a throwaway database.
import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

const dir = mkdtempSync(join(tmpdir(), "durable-ctl-memory-"));
process.env.DATA_DIR = dir;
const base = (process.env.DATABASE_URL ?? "postgres://postgres@localhost:5432/durable_ctl").replace(/\/[^/]*$/, "");
const admin = new pg.Client({ connectionString: `${base}/postgres` });
await admin.connect();
await admin.query("DROP DATABASE IF EXISTS durable_ctl_smoke");
await admin.query("CREATE DATABASE durable_ctl_smoke");
await admin.end();
process.env.DATABASE_URL = `${base}/durable_ctl_smoke`;
const cache = join(process.cwd(), "data", "ollama-models.json");
if (existsSync(cache)) copyFileSync(cache, join(dir, "ollama-models.json"));

const { BACKGROUND_CONTEXT: context } = await import("@earendil-works/chord/context");
const { openTeam } = await import("../team.ts");
const { TEST_HEADER, TEST_PERSON } = await import("./fixtures.ts");
const team = await openTeam(() => {});
const memory = team.memory!;
await memory.remember({
	content: `${TEST_PERSON.name} = @${TEST_PERSON.username}, dona das agentes. Prefere respostas curtas.`,
	core: true,
	source: "test",
});
await memory.remember({
	content:
		"Deploy do app-exemplo: no servidor, `cd ~/services && docker compose pull app-exemplo && docker compose up -d app-exemplo`; healthcheck em https://app.example.com/healthz.",
	topic: "app-exemplo deploy",
	source: "test",
});
const [firstName] = [...team.agents.keys()];
const agentConv = team.agents.get(firstName!)!.conversation;

const ask = async (content: string) => {
	const settled = await (await agentConv.submit({ type: "input", content }, context)).wait(context);
	const page = await agentConv.entries({}, 12, undefined, context);
	const calls = [...page.items]
		.reverse()
		.flatMap((e): unknown[] => (e.model?.[0]?.role === "assistant" ? e.model[0].content : []))
		.flatMap((c: any) => (c.type === "toolCall" ? [`${c.name}(${JSON.stringify(c.arguments).slice(0, 120)})`] : []));
	const last = page.items.at(-1)?.model?.[0];
	const answer = last?.role === "assistant" ? last.content.map((c) => (c.type === "text" ? c.text : "")).join("") : "";
	console.log(`\n> ${content}\n  status ${settled.status}; tools: ${calls.join(", ") || "nenhuma"}\n  ${answer.replace(/\s+/g, " ").slice(0, 300)}`);
};

await ask(`${TEST_HEADER}\nComo faço deploy do app-exemplo mesmo?`);
await ask(
	`${TEST_HEADER}\nGuarde isso: o backup diário do Postgres do servidor roda às 03:00 via cron do usuário deploy e vai para ~/backups/pg.`,
);
const hits = await memory.recall("backup do banco na vps", { limit: 1 });
console.log(`\nrecall direto após remember: ${hits[0] ? `#${hits[0].id} ${hits[0].content.slice(0, 100)}` : "nada"}`);
const usage = (await team.harness.usage(context)).models;
console.log("usage:", JSON.stringify(Object.values(usage).map((u) => ({ input: u.input, cacheRead: u.cacheRead, output: u.output }))));
await team.close();
