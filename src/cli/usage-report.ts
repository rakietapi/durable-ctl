// npm run usage — token economics of the team, from the durable transcripts (read-only; safe while the daemon runs).
// Per agent: requests, input split (fresh vs cache), output, context size, turns per run, what fills the context.
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, type JsonObject, UsageDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { config, discoverAgents, loadAgentsFile, resolveAgentSettings } from "../config.ts";
import { FileTools } from "../extensions/files.ts";
import { createMemoryExtension } from "../extensions/memory.ts";
import { createTeamTools, Roster } from "../extensions/team.ts";
import { WebTools } from "../extensions/web.ts";
import type { MemoryStore } from "../memory/store.ts";

const CHARS_PER_TOKEN = 3.6; // rough, mixed pt-BR/JSON; only for sizes the provider does not report
const k = (n: number) => (n >= 10_000 ? `${(n / 1000).toFixed(0)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)));
const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : "-");

const agentNames = discoverAgents();
const agentsFile = loadAgentsFile();

// Tool definitions sent with every request (schema + description), per agent.
const extensions = [
	CodingTools,
	WebTools,
	createTeamTools(agentNames),
	FileTools,
	createMemoryExtension({} as MemoryStore, () => {}),
];
const toolSize = new Map<string, number>();
for (const ext of extensions) {
	for (const tool of ext.tools ?? []) {
		toolSize.set(tool.name, JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }).length);
	}
}

const harness = await Harness.open(
	await openNodeSqliteStorage(join(config.dataDir, "durable.sqlite")),
	{ models: createModels(), registry: createRegistry(), readOnly: true },
	context,
);
const roster = (await harness.snapshot(Roster, context))?.agents ?? {};

type Row = Record<string, string | number>;
const summary: Row[] = [];
const toolRows: Row[] = [];
const totals = { input: 0, cacheRead: 0, output: 0, requests: 0 };

for (const name of agentNames) {
	const id = roster[name];
	const conversation = id ? await harness.conversation(id, context) : undefined;
	if (!conversation) continue;

	// Walk the whole transcript.
	const entries = [];
	let cursor;
	do {
		const page = await conversation.entries({ order: "ascending" }, 500, cursor, context);
		entries.push(...page.items);
		cursor = page.next;
	} while (cursor);

	let requests = 0, input = 0, cacheRead = 0, output = 0, maxContext = 0, systemChars = 0;
	const runSources: Record<string, number> = {};
	const toolCalls: Record<string, number> = {};
	const toolResultChars: Record<string, number> = {};
	let runs = 0;
	for (const entry of entries) {
		const m = entry.model?.[0];
		if (!m) continue;
		if (m.role === "system") systemChars += JSON.stringify(m.content).length;
		if (m.role === "user") {
			runs++;
			const source = entry.kind.replace(/^pi\./, "");
			runSources[source] = (runSources[source] ?? 0) + 1;
		}
		if (m.role === "assistant" && m.usage) {
			requests++;
			input += m.usage.input;
			cacheRead += m.usage.cacheRead;
			output += m.usage.output;
			maxContext = Math.max(maxContext, m.usage.input + m.usage.cacheRead);
			for (const c of m.content) if (c.type === "toolCall") toolCalls[c.name] = (toolCalls[c.name] ?? 0) + 1;
		}
		if (m.role === "toolResult") {
			const chars = m.content.reduce((n, c) => n + (c.type === "text" ? c.text.length : 1500), 0);
			toolResultChars[m.toolName] = (toolResultChars[m.toolName] ?? 0) + chars;
		}
	}
	const usageDoc = await harness.snapshot(UsageDoc, conversation.id, context);
	const wanted = resolveAgentSettings(name, agentsFile).tools;
	const fixedTools = wanted.include
		.filter((tool) => tool !== "*" && !wanted.exclude.includes(tool))
		.reduce((n, tool) => n + (toolSize.get(tool) ?? 0), 0);
	totals.input += input;
	totals.cacheRead += cacheRead;
	totals.output += output;
	totals.requests += requests;
	const prompt = input + cacheRead;
	summary.push({
		agente: name,
		modelo: Object.keys(usageDoc?.models ?? {}).join(",").replace("ollama-cloud/", "") || "-",
		runs,
		reqs: requests,
		"reqs/run": runs ? (requests / runs).toFixed(1) : "-",
		entrada: k(prompt),
		"cache%": pct(cacheRead, prompt),
		saída: k(output),
		"ctx médio": k(requests ? prompt / requests : 0),
		"ctx máx": k(maxContext),
		"fixo≈": k((systemChars + fixedTools) / CHARS_PER_TOKEN),
		origens: Object.entries(runSources).map(([s, n]) => `${s}:${n}`).join(" "),
	});
	for (const [tool, chars] of Object.entries(toolResultChars).sort((a, b) => b[1] - a[1])) {
		toolRows.push({ agente: name, tool, chamadas: toolCalls[tool] ?? 0, "tokens no contexto≈": k(chars / CHARS_PER_TOKEN), "por chamada≈": k(chars / CHARS_PER_TOKEN / (toolCalls[tool] || 1)) });
	}
}

console.log("── Por agente (entrada = tokens enviados ao modelo; cache% = parte servida do cache)");
console.table(summary);
console.log("── O que as tools despejam no contexto (resultado entra em todas as requisições seguintes da run)");
console.table(toolRows.slice(0, 20));
const prompt = totals.input + totals.cacheRead;
console.log(
	`── Total: ${totals.requests} requisições, entrada ${k(prompt)} (${pct(totals.cacheRead, prompt)} cache, ${k(totals.input)} sem cache), saída ${k(totals.output)}; ` +
		`razão entrada/saída ${(prompt / Math.max(totals.output, 1)).toFixed(0)}:1`,
);
console.log("── Tamanho das definições de tools (enviadas em toda requisição)");
console.table(
	[...toolSize]
		.sort((a, b) => b[1] - a[1])
		.map(([tool, chars]) => ({
			tool,
			"tokens≈": k(chars / CHARS_PER_TOKEN),
			agentes: agentNames.filter((name) => resolveAgentSettings(name, agentsFile).tools.include.includes(tool)).length,
		})),
);
await harness.close(context);
