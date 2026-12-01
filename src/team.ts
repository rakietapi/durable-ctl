// Opens the durable Session and makes sure every agent has its conversation, configured from SOUL.md and .env.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	type Conversation,
	type ConversationId,
	createRegistry,
	Harness,
	type CompactionSettings,
	type HarnessSettings,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { AGENT_NAMES, AGENT_TOOLS, MEMORY_TOOLS, type AgentConfig, type AgentName, config, loadAgent, mcpToolsOf } from "./config.ts";
import { discoverMcp } from "./mcp/client.ts";
import { createMcpExtension, planMcpTools } from "./extensions/mcp.ts";
import { loadMcpConfig, setMcpToolNames } from "./config/mcp.ts";
import { assertModel, openModels } from "./models.ts";
import { Roster, TeamTools } from "./extensions/team.ts";
import { FileTools } from "./extensions/files.ts";
import { WebTools } from "./extensions/web.ts";
import { BudgetTools } from "./extensions/budget.ts";
import { createGuardExtension } from "./extensions/guard.ts";
import { createMemoryExtension } from "./extensions/memory.ts";
import type { AgentPolicy } from "./guard/policy.ts";
import { openMemory } from "./memory/index.ts";
import type { MemoryStore } from "./memory/store.ts";
import { pruneScratch, scratchDirOf, scratchSection } from "./scratch.ts";
import { agentShellEnv, toolsInstalled } from "./shell-env.ts";

const context = BACKGROUND_CONTEXT;

export type Team = {
	harness: Harness;
	agents: Map<AgentName, { config: AgentConfig; conversation: Conversation }>;
	nameOf(conversationId: ConversationId): AgentName | undefined;
	memory: MemoryStore | undefined;
	close(): Promise<void>;
};

const baseSettings = {
	toolExecution: "parallel",
	retry: { maxRetries: 4 },
	stream: { timeoutMs: 300_000 },
	// A failed run (model error, turn limit) still lets queued messages from colleagues run.
	afterFailedRun: "continue",
} satisfies HarnessSettings;

export async function openTeam(log: (line: string) => void = console.log): Promise<Team> {
	mkdirSync(config.dataDir, { recursive: true });
	const pruned = pruneScratch();
	if (pruned > 0) log(`[scratch] ${pruned} arquivo(s) antigo(s) removido(s)`);
	const pruneTimer = setInterval(() => pruneScratch(), 864e5);
	pruneTimer.unref();
	const configs = AGENT_NAMES.map(loadAgent);
	const models = await openModels(config.dataDir);
	for (const agent of configs) assertModel(models, agent.model, `modelo de ${agent.name}`);

	const shellEnv = agentShellEnv();
	if (!toolsInstalled()) log("[tools] tools/python ausente: rode `npm run setup:tools` (pandas, openpyxl, docx, pdf...)");
	const memory = await openMemory(log);
	// Guarded agents work in their scratchpad; the guard extension enforces it.
	const policies = new Map<string, { policy: AgentPolicy; cwd: string }>();
	for (const agent of configs) {
		if (!config.guardedAgents.includes(agent.name)) continue;
		const scratch = scratchDirOf(agent.name);
		agent.cwd = scratch;
		policies.set(agent.name, {
			cwd: scratch,
			policy: { readWrite: [scratch], readOnly: config.guardReadOnly(agent.name), restrictBash: true, untrusted: true },
		});
		log(`[guard] ${agent.name}: arquivos e bash restritos a ${scratch}`);
	}
	const extensions = [
		...(policies.size ? [createGuardExtension(policies, log)] : []),
		CodingTools,
		WebTools,
		TeamTools,
		FileTools,
		BudgetTools,
		...(memory ? [createMemoryExtension(memory, log)] : []),
	];
	// MCP servers contribute tools to whoever `config/mcp.local.json` allows. No file = no discovery, no change.
	const mcpConfig = loadMcpConfig(log);
	if (mcpConfig.servers.length > 0) {
		const discovered = await discoverMcp(mcpConfig, { agents: AGENT_NAMES, dataDir: config.dataDir, log });
		const reserved = new Set(extensions.flatMap((extension) => (extension.tools ?? []).map((tool) => tool.name)));
		const plan = planMcpTools(discovered, AGENT_NAMES, reserved, log);
		if (plan.tools.length > 0) {
			extensions.push(createMcpExtension(plan, log));
			setMcpToolNames(plan.byAgent);
			for (const [agent, names] of Object.entries(plan.byAgent)) {
				const shown = names.slice(0, 4).join(", ") + (names.length > 4 ? ", …" : "");
				log(`[mcp] ${agent}: ${names.length} tools (${shown})`);
			}
		} else log("[mcp] nenhuma tool exposta: seguindo sem MCP");
	}
	const settings: HarnessSettings = { ...baseSettings, extensions };
	/**
	 * Compaction keyed to a token budget instead of the model window: the library triggers at
	 * contextWindow - reserveTokens, so reserve = window - budget. Background compaction starts a quarter earlier,
	 * so the request rarely has to wait for the summary.
	 */
	const compactionFor = (agent: AgentConfig): CompactionSettings => {
		const window = models.getModel(agent.model.provider, agent.model.modelId)?.contextWindow ?? 128_000;
		const budget = Math.min(config.contextMaxTokensOf(agent.name), window - 16_384);
		return {
			enabled: true,
			reserveTokens: window - budget,
			keepRecentTokens: Math.min(config.contextKeepTokens, Math.floor(budget / 3)),
			backgroundTokens: Math.floor(budget / 4),
		};
	};

	const registry = createRegistry();
	for (const extension of extensions) registry.install(extension);
	const toolsByName = new Map<string, ToolRegistration>();
	for (const extension of extensions) for (const tool of extension.tools ?? []) toolsByName.set(tool.name, tool);

	const harness = await Harness.open(
		await openNodeSqliteStorage(join(config.dataDir, "durable.sqlite")),
		{
			models,
			registry,
			settings,
			env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? process.cwd(), shellEnv }),
			onReport: (report) => log(`[durable] ${report.kind}: ${report.error instanceof Error ? report.error.message : String(report.error)}`),
		},
		context,
	);

	const roster = { ...((await harness.snapshot(Roster, context))?.agents ?? {}) };
	const agents: Team["agents"] = new Map();
	for (const agent of configs) {
		let conversation = roster[agent.name] ? await harness.conversation(roster[agent.name]!, context) : undefined;
		if (conversation === undefined) {
			conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
			await harness.commit(async (tx) => {
				(await tx.doc(Roster)).agents[agent.name] = conversation!.id;
			}, context);
			roster[agent.name] = conversation.id;
			log(`[team] ${agent.name}: nova conversa ${conversation.id}`);
		}
		// Applied on every start, so SOUL.md / .env edits take effect after a restart.
		const wanted = [...AGENT_TOOLS[agent.name], ...mcpToolsOf(agent.name)].filter(
			(name) => memory || !(MEMORY_TOOLS as readonly string[]).includes(name),
		);
		const tools = wanted.map((name) => {
			const tool = toolsByName.get(name);
			if (!tool) throw new Error(`Tool desconhecida em AGENT_TOOLS.${agent.name}: ${name}`);
			return tool;
		});
		await conversation.configure(
			{
				model: agent.model,
				thinkingLevel: (agent.thinkingLevel as ModelThinkingLevel | undefined) ?? null,
				instructions: `${agent.instructions}\n\n${scratchSection(agent.name)}`,
				cwd: agent.cwd,
				tools,
				maxTurns: config.maxTurnsOf(agent.name),
				compaction: compactionFor(agent),
			},
			context,
		);
		agents.set(agent.name, { config: agent, conversation });
		log(
			`[team] ${agent.name}: ${agent.model.provider}/${agent.model.modelId} (${agent.thinkingLevel ?? "padrão"}), ` +
				`contexto até ${Math.round(config.contextMaxTokensOf(agent.name) / 1000)}k, ${config.maxTurnsOf(agent.name)} turnos, cwd ${agent.cwd}`,
		);
	}

	// Continue whatever the last process left: runs, colleague messages, reminders.
	harness.resume();

	return {
		harness,
		agents,
		nameOf: (id) => [...agents].find(([, a]) => a.conversation.id === id)?.[0],
		memory,
		close: async () => {
			await harness.close(context);
			await memory?.close();
		},
	};
}
