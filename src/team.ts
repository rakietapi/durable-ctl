// Opens the durable Session and configures every agent found in `agents/` (folder with SOUL.md) from
// `config/agents.local.json` + `.env`. Nothing here knows a fixed agent name.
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
import {
	type AgentConfig,
	type AgentName,
	discoverAgents,
	loadAgent,
	loadAgentsFile,
} from "./config.ts";
import { config } from "./config.ts";
import { discoverMcp } from "./mcp/client.ts";
import { createMcpExtension, planMcpTools } from "./extensions/mcp.ts";
import { effectiveServers, loadAgentMcpBindings, loadMcpConfig } from "./config/mcp.ts";
import { assertModel, openModels, type ModelRef } from "./models.ts";
import { createTeamTools, Roster } from "./extensions/team.ts";
import { FileTools } from "./extensions/files.ts";
import { WebTools } from "./extensions/web.ts";
import { createBudgetExtension } from "./extensions/budget.ts";
import { createGuardExtension } from "./extensions/guard.ts";
import { createMemoryExtension } from "./extensions/memory.ts";
import type { AgentPolicy } from "./guard/policy.ts";
import { openMemory } from "./memory/index.ts";
import type { MemoryStore } from "./memory/store.ts";
import { pruneScratch, scratchDirOf, scratchSection } from "./scratch.ts";
import { agentShellEnv, toolsInstalled } from "./shell-env.ts";
import { selectTools } from "./tools.ts";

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

function parseModel(value: string, source: string): ModelRef {
	const slash = value.indexOf("/");
	if (slash <= 0 || slash === value.length - 1) throw new Error(`${source} must be "provider/modelId", got "${value}"`);
	return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
}

/** The agents that exist in this run, with their description. Injected in every prompt. */
function rosterSection(agents: readonly AgentConfig[]): string {
	return [
		"## Equipe",
		"Estes são os agentes disponíveis agora; use `ask_agent` com um destes nomes:",
		...agents.map((agent) => `- ${agent.name}${agent.description ? ` — ${agent.description}` : ""}`),
		"A lista vem de agents/*/SOUL.md; um agente que não aparece aqui não existe nesta execução.",
	].join("\n");
}

export async function openTeam(log: (line: string) => void = console.log): Promise<Team> {
	mkdirSync(config.dataDir, { recursive: true });
	const pruned = pruneScratch();
	if (pruned > 0) log(`[scratch] ${pruned} arquivo(s) antigo(s) removido(s)`);
	const pruneTimer = setInterval(() => pruneScratch(), 864e5);
	pruneTimer.unref();

	const agentNames = discoverAgents(log);
	const agentsFile = loadAgentsFile(log);
	const unknown = Object.keys(agentsFile.agents).filter((name) => !agentNames.includes(name));
	if (unknown.length > 0)
		throw new Error(`config de agentes com agentes inexistentes: ${unknown.join(", ")}. Descobertos: ${agentNames.join(", ")}`);
	const configs = agentNames.map((name) => loadAgent(name, agentsFile, log));

	const models = await openModels(config.dataDir);
	const fallback = process.env.DEFAULT_MODEL_FALLBACK?.trim();
	for (const agent of configs) {
		const ref = parseModel(agent.model, `agente "${agent.name}"`);
		try {
			assertModel(models, ref, `modelo de ${agent.name}`);
		} catch (error) {
			if (!fallback) throw error;
			log(`[models] ${agent.name}: ${(error as Error).message}; usando o modelo fallback`);
			const fallbackRef = parseModel(fallback, "DEFAULT_MODEL_FALLBACK");
			assertModel(models, fallbackRef, "DEFAULT_MODEL_FALLBACK");
			agent.model = fallback;
		}
	}

	const shellEnv = agentShellEnv();
	if (!toolsInstalled()) log("[tools] tools/python ausente: rode `npm run setup:tools` (pandas, openpyxl, docx, pdf...)");
	const memory = await openMemory(log);

	// Guard: the agent config decides; the effective cwd is the scratchpad.
	const policies = new Map<string, { policy: AgentPolicy; cwd: string }>();
	for (const agent of configs) {
		if (!agent.guard.enabled) continue;
		const scratch = scratchDirOf(agent.name);
		agent.cwd = scratch;
		policies.set(agent.name, {
			cwd: scratch,
			policy: {
				readWrite: [scratch],
				readOnly: agent.guard.readOnly,
				restrictBash: agent.guard.restrictBash,
				untrusted: agent.guard.untrusted,
			},
		});
		log(`[guard] ${agent.name}: arquivos e bash restritos a ${scratch}`);
	}

	const extensions = [
		...(policies.size ? [createGuardExtension(policies, log)] : []),
		CodingTools,
		WebTools,
		createTeamTools(agentNames),
		FileTools,
		createBudgetExtension((name) => configs.find((agent) => agent.name === name)?.maxTurns ?? config.maxTurns),
		...(memory ? [createMemoryExtension(memory, log)] : []),
	];

	// MCP: catalog in config/mcp.local.json, bindings per agent in config/agents.local.json.
	const mcpConfig = loadMcpConfig(log);
	const bindings = loadAgentMcpBindings(mcpConfig.servers, agentsFile, agentNames, log);
	let mcpToolsByAgent: Record<string, string[]> = {};
	if (mcpConfig.servers.length > 0) {
		const discovered = await discoverMcp(effectiveServers(mcpConfig.servers, bindings), { agents: agentNames, bindings, dataDir: config.dataDir, log });
		const reserved = new Set(extensions.flatMap((extension) => (extension.tools ?? []).map((tool) => tool.name)));
		const plan = planMcpTools(discovered, bindings, reserved, log);
		if (plan.tools.length > 0) {
			extensions.push(createMcpExtension(plan, bindings, log));
			mcpToolsByAgent = plan.byAgent;
			for (const [agent, names] of Object.entries(plan.byAgent)) {
				const shown = names.slice(0, 4).join(", ") + (names.length > 4 ? ", …" : "");
				log(`[mcp] ${agent}: ${names.length} tools (${shown})`);
			}
		} else log("[mcp] nenhuma tool exposta: seguindo sem MCP");
	}

	const settings: HarnessSettings = { ...baseSettings, extensions };
	/**
	 * Compaction keyed to a token budget instead of the model window: the library triggers at
	 * contextWindow - reserveTokens, so reserve = window - budget.
	 */
	const compactionFor = (agent: AgentConfig): CompactionSettings => {
		const model = parseModel(agent.model, `agente "${agent.name}"`);
		const window = models.getModel(model.provider, model.modelId)?.contextWindow ?? 128_000;
		const budget = Math.min(agent.contextMaxTokens, window - 16_384);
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
	for (const extension of extensions) {
		for (const tool of extension.tools ?? []) {
			if (toolsByName.has(tool.name)) throw new Error(`tool nativa duplicada: ${tool.name}`);
			toolsByName.set(tool.name, tool);
		}
	}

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
		// Applied on every start, so config/SOUL edits take effect after a restart.
		const native = selectTools(agent.tools, toolsByName, { agent: agent.name, memoryEnabled: !!memory, log });
		const mcpNames = mcpToolsByAgent[agent.name] ?? [];
		const tools = [...native, ...mcpNames.map((name) => {
			const tool = toolsByName.get(name);
			if (!tool) throw new Error(`tool MCP desconhecida para ${agent.name}: ${name}`);
			return tool;
		})];
		await conversation.configure(
			{
				model: parseModel(agent.model, `agente "${agent.name}"`),
				thinkingLevel: (agent.thinking as ModelThinkingLevel | undefined) ?? null,
				instructions: `${agent.instructions}\n\n${rosterSection(configs)}\n\n${scratchSection(agent.name)}`,
				cwd: agent.cwd,
				tools,
				maxTurns: agent.maxTurns,
				compaction: compactionFor(agent),
			},
			context,
		);
		agents.set(agent.name, { config: agent, conversation });
		log(
			`[team] ${agent.name}: ${agent.model} (${agent.thinking ?? "padrão"}), ` +
				`contexto até ${Math.round(agent.contextMaxTokens / 1000)}k, ${agent.maxTurns} turnos, ${tools.length} tools, cwd ${agent.cwd}`,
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
