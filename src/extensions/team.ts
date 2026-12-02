// Team extension: agents message each other (ask_agent) and schedule future work for themselves (schedule).
// Both run as durable background tasks: a restart, a crash, or the sender finishing its turn loses nothing.
import { type Context, BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	type Conversation,
	type ConversationId,
	defineDoc,
	defineExtension,
	defineTask,
	defineTool,
	type Extension,
	SubmissionSettled,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { config } from "../config.ts";

// ─── State ───────────────────────────────────────────────────────────────────

/** Agent name → its conversation. One per Session. */
export const Roster = defineDoc<{ agents: Record<string, ConversationId> }>({
	kind: "team.roster",
	version: 1,
	scope: "session",
	initial: () => ({ agents: {} }),
	checkpointWhen: () => false,
});

/** Where this conversation's answers are shown: the Discord channel of the work it is doing. */
/** `replyTo`: the Discord message the final answer replies to (the person's request). */
export const Route = defineDoc<{ channelId?: string; replyTo?: string }>({
	kind: "team.route",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => false,
});

/**
 * Época da conversa: contador monótono + estado de pausa (fencing). `n` só cresce: a pausa
 * incrementa e trava, a retoma incrementa e destrava. Sobrevive a restart, compaction e crash —
 * é o relógio lógico que separa "antes" de "depois" de uma ordem de parar. Entregas consultam o
 * estado: em pausa, pedidos de colegas e lembretes são RETIDOS (registro de auditoria, sem turno,
 * sem modelo) e os remetentes são avisados. O dono nunca é travado pelo fence.
 */
export const Epoch = defineDoc<{ n: number; held: boolean; reason?: string; by?: string; at?: number }>({
	kind: "team.epoch",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ n: 0, held: false }),
	checkpointWhen: () => false,
});

// ─── Pausa e retoma (época) ─────────────────────────────────────────────────

const backgroundContext = BACKGROUND_CONTEXT;

/** Grava a próxima época da conversa. Chamar dentro de um commit em andamento. */
async function bumpEpoch(
	tx: Tx,
	conversationId: ConversationId,
	patch: { held: boolean; reason: string; by: string; at: number },
): Promise<number> {
	const epoch = await tx.doc(Epoch, conversationId);
	epoch.n += 1;
	epoch.held = patch.held;
	epoch.reason = patch.reason;
	epoch.by = patch.by;
	epoch.at = patch.at;
	return epoch.n;
}

/**
 * Pausa mecânica (o caminho de `!stop` e de `team:pausa`): trava a época e esvazia a conversa —
 * a fila de colegas é RETIRADA (não mantida) e o turno ao vivo é abortado. Durável: se algo cair
 * no meio, o restart refaz o que faltou. Devolve a época nova.
 */
export async function holdAgent(
	conversation: Conversation,
	by: string,
	reason: string,
	ctx: Context = backgroundContext,
): Promise<number> {
	const n = await conversation.commit(
		(tx) => bumpEpoch(tx, conversation.id, { held: true, reason, by, at: Date.now() }),
		ctx,
	);
	await conversation.abort(ctx);
	return n;
}

/**
 * Retoma: incrementa a época e destrava. NÃO acorda ninguém — silêncio é o padrão; a colega fica
 * ociosa até ter trabalho real. Devolve a época nova.
 */
export async function resumeAgent(
	conversation: Conversation,
	by: string,
	reason: string,
	ctx: Context = backgroundContext,
): Promise<number> {
	return conversation.commit(
		(tx) => bumpEpoch(tx, conversation.id, { held: false, reason, by, at: Date.now() }),
		ctx,
	);
}

function textOf(message: AssistantMessage | undefined): string {
	return (message?.content ?? []).flatMap((c) => (c.type === "text" ? [c.text] : [])).join("").trim();
}

// ─── ask_agent ───────────────────────────────────────────────────────────────

type AskInput = {
	from: string;
	to: string;
	fromConversation: ConversationId;
	toConversation: ConversationId;
	message: string;
};
type AskState = { phase: "deliver" } | { phase: "collect" } | { phase: "report"; report: string };

/**
 * Pausa durável (o caminho da tool `team_hold`): duas fases — grava a época e depois esvazia a
 * conversa. Se o daemon cair entre elas, o task recomeça em `stop`: o abort é idempotente e o
 * bump, no pior caso, incrementa a época mais uma vez (inofensivo: épocas só precisam crescer).
 */
export const HoldTask = defineTask<
	{ conversationId: ConversationId; reason: string; by: string },
	{ phase: "bump" } | { phase: "stop" },
	null
>({
	name: "team.hold",
	version: 1,
	initial: () => ({ phase: "bump" }),
	phases: {
		bump: async (task, runtime, context) => {
			await runtime.commit(async (tx) => {
				await bumpEpoch(tx, task.input.conversationId, {
					held: true,
					reason: task.input.reason,
					by: task.input.by,
					at: runtime.now(),
				});
				return { status: "running", checkpoint: { phase: "stop" } };
			}, context);
		},
		stop: async (task, runtime, context) => {
			const target = await runtime.conversation(task.input.conversationId, context);
			if (target) await target.abort(context);
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/**
 * Delivers one message to another agent, parks until it is answered (holding no process), and reports the answer
 * back to the sender as a new input. Request IDs make every step idempotent across restarts.
 */
export const AskTask = defineTask<AskInput, AskState, null>({
	name: "team.ask",
	version: 1,
	initial: () => ({ phase: "deliver" }),
	phases: {
		deliver: async (task, runtime, context) => {
			const { from, to, toConversation, message } = task.input;
			const target = (await runtime.conversation(toConversation, context))!;
			// Portaria: em pausa, nada é entregue. O pedido vira registro de auditoria (sem turno,
			// sem modelo) e o remetente é avisado — é a trava contra o reprocessamento de mensagens velhas.
			const epoch = await runtime.snapshot(Epoch, toConversation, context);
			if (epoch?.held) {
				const report =
					`[${to} está em pausa (época ${String(epoch.n)}, por ${String(epoch.by ?? "?")}): ${String(epoch.reason ?? "")} — pedido retido, nada entregue. Precisando dela, é team_resume.]`;
				await runtime.commit(async (tx) => {
					await target.admit(tx, {
						type: "write",
						entry: { kind: "team.hold-retained", data: { from, to, text: message } },
					});
					return { status: "running", checkpoint: { phase: "report", report } };
				}, context);
				return;
			}
			await runtime.commit(async (tx) => {
				await target.admit(tx, {
					type: "input",
					content: `[pedido de ${from}] ${message}`,
					entry: { kind: "team.request", data: { from, text: message } },
					whenBusy: "followUp",
					// Sem onAbort: "keep": um abort (pausa, !stop) RETIRA o que estava enfileirado.
					// Era daí que vinha o reprocessamento: fila mantida virava turnos respondendo o passado.
					requestId: `ask:${task.id}`,
					notify: { taskId: task.id, key: "answered" },
				});
				return { status: "sleeping", signals: [SubmissionSettled.key("answered")], checkpoint: { phase: "collect" } };
			}, context);
		},
		collect: async (task, runtime, context) => {
			const state = await runtime.readSignal(SubmissionSettled, "answered", context);
			const settled = state?.kind === "value" ? state.value : undefined;
			await runtime.commit(async (tx) => {
				let report: string;
				if (settled === undefined) report = `[${task.input.to} não respondeu]`;
				else if (settled.status === "unanswered") report = `[${task.input.to} falhou: ${settled.reason}]`;
				else if (settled.type === "input") {
					const answer = await tx.entry(AssistantEntry, settled.answer);
					report = textOf(answer?.model?.[0] as AssistantMessage | undefined) || "(resposta vazia)";
				} else report = "(sem resposta)";
				return { status: "running", checkpoint: { phase: "report", report } };
			}, context);
		},
		report: async (task, runtime, context) => {
			if (task.state.checkpoint.phase !== "report") return;
			const { to, fromConversation } = task.input;
			const report = task.state.checkpoint.report;
			const sender = (await runtime.conversation(fromConversation, context))!;
			await runtime.commit(async (tx) => {
				await sender.admit(tx, {
					type: "input",
					content: `[resposta de ${to}] ${report}`,
					entry: { kind: "team.report", data: { from: to, text: report } },
					whenBusy: "followUp",
					requestId: `ask-report:${task.id}`,
				});
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, context);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** Team tools with a dynamic roster: the descriptions name the agents that exist in this run, so the prompt never
 * points at an agent that is not there. The runtime still validates against the roster. */
const askAgentTool = (names: string) =>
	defineTool({
	name: "ask_agent",
	description:
		`Envia um pedido a outra agente da equipe (${names}). Não espera: a resposta ` +
		"chega depois como uma nova mensagem '[resposta de <nome>] ...'. A colega não vê sua conversa: inclua todo o " +
		"contexto necessário (objetivo, arquivos, critérios de aceite).",
	parameters: obj({
		agent: str({ description: `Nome da agente: ${names}` }),
		message: str({ description: "Pedido completo e autossuficiente" }),
	}),
	// Re-running after a crash could deliver twice; the model sees the interruption instead.
	replay: "unsafe",
	execute: async (args, api, context) => {
		const reply = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], isError });
		const roster = (await api.snapshot(Roster, context))?.agents ?? {};
		const from = Object.entries(roster).find(([, id]) => id === api.conversationId)?.[0] ?? "desconhecida";
		const to = args.agent.trim().toLowerCase();
		const toConversation = roster[to];
		if (toConversation === undefined) return reply(`Agente desconhecida: ${to}. Equipe: ${Object.keys(roster).join(", ")}`, true);
		if (to === from) return reply("Você não pode pedir a si mesma.", true);
		// Portaria de resposta imediata: sem gastar tarefa — o modelo já fica sabendo e pode retomar.
		const epoch = await api.snapshot(Epoch, toConversation, context);
		if (epoch?.held)
			return reply(
				`**${to} está em pausa** (época ${String(epoch.n)}, por ${String(epoch.by ?? "?")}): ${String(epoch.reason ?? "")}. Se o trabalho deve voltar, use team_resume nela antes de pedir algo.`,
			);
		const taskId = await api.commit(async (tx) => {
			// The receiver answers in the same channel the sender is working in.
			const senderRoute = await tx.doc(Route, api.conversationId);
			const targetRoute = await tx.doc(Route, toConversation);
			if (senderRoute.channelId !== undefined) targetRoute.channelId = senderRoute.channelId;
			// The colleague answers the channel, not the person's message: that reply belongs to the sender.
			delete targetRoute.replyTo;
			const input: AskInput = { from, to, fromConversation: api.conversationId, toConversation, message: args.message };
			// Background: the sender's Stop and idle waits do not reach it.
			return tx.createTask(AskTask, input, { ownership: { kind: "conversation" }, background: true });
		}, context);
		return reply(`Pedido enviado a ${to} (${String(taskId)}). A resposta chegará como nova mensagem; não espere por ela.`);
	},
});

// ─── schedule ────────────────────────────────────────────────────────────────

type ReminderInput = { conversationId: ConversationId; at: number; message: string };

/** Sleeps durably until `at`, then wakes its agent with the message. */
export const ReminderTask = defineTask<ReminderInput, { phase: "wait" } | { phase: "deliver" }, null>({
	name: "team.reminder",
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: {
		wait: (task, runtime, context) => runtime.sleepUntil(task.input.at, { phase: "deliver" }, context),
		deliver: async (task, runtime, context) => {
			const agent = (await runtime.conversation(task.input.conversationId, context))!;
			// Portaria: lembrete para agente em pausa não abre turno; fica só como registro de auditoria.
			const epoch = await runtime.snapshot(Epoch, task.input.conversationId, context);
			if (epoch?.held) {
				await runtime.commit(async (tx) => {
					await agent.admit(tx, {
						type: "write",
						entry: { kind: "team.hold-retained", data: { lembrete: true, text: task.input.message } },
					});
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}, context);
				return;
			}
			await runtime.commit(async (tx) => {
				await agent.admit(tx, {
					type: "input",
					content: `[lembrete agendado] ${task.input.message}`,
					entry: { kind: "team.reminder", data: { text: task.input.message } },
					whenBusy: "followUp",
					requestId: `reminder:${task.id}`,
				});
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, context);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

function parseWhen(when: string, now: number): number | undefined {
	const relative = /^\s*(\d+(?:\.\d+)?)\s*(s|m|min|h|d)\s*$/i.exec(when);
	if (relative) {
		const unit = { s: 1e3, m: 6e4, min: 6e4, h: 36e5, d: 864e5 }[relative[2]!.toLowerCase() as "s"]!;
		return now + Number(relative[1]) * unit;
	}
	const absolute = Date.parse(when);
	return Number.isNaN(absolute) ? undefined : absolute;
}

const scheduleTool = () =>
	defineTool({
	name: "schedule",
	description:
		"Agenda uma mensagem para você mesma no futuro, para retomar um trabalho (checar CI, revisar algo, " +
		"lembrar o usuário). Sobrevive a reinícios. Quando chegar a hora, você recebe '[lembrete agendado] <mensagem>'.",
	parameters: obj({
		when: str({ description: "Relativo ('30m', '2h', '1d') ou data ISO 8601 com fuso ('2026-12-01T09:00:00-03:00')" }),
		message: str({ description: "O que você deve fazer quando acordar, com o contexto necessário" }),
	}),
	replay: "unsafe",
	execute: async (args, api, context) => {
		const at = parseWhen(args.when, api.now());
		if (at === undefined || at <= api.now()) {
			return { output: [{ type: "text" as const, text: `Horário inválido ou no passado: ${args.when}` }], isError: true };
		}
		const input: ReminderInput = { conversationId: api.conversationId, at, message: args.message };
		const id: TaskId = await api.commit(
			(tx) => tx.createTask(ReminderTask, input, { ownership: { kind: "conversation" }, background: true }),
			context,
		);
		const local = new Date(at).toLocaleString("pt-BR", { timeZone: config.timeZone });
		return { output: [{ type: "text" as const, text: `Agendado para ${local} (${String(id)}).` }] };
	},
});

// ─── team_hold / team_resume: a época como trava ────────────────────────────

const holdTool = (names: string) =>
	defineTool({
	name: "team_hold",
	description:
		"Coloca uma colega (ou o time inteiro) em pausa mecânica: incrementa a época, retira da fila dela tudo o que " +
		"estava enfileirado, aborta o turno em andamento e retém pedidos novos (nada vira turno enquanto durar). Use " +
		"quando o trabalho deve parar de vez — ex.: o dono pediu uma parada — ou quando ela entrou em repetição, " +
		"reprocessando mensagens antigas. Enquanto estiver em pausa, pedidos a ela voltam como '[X está em pausa ...]'. " +
		"Retome com team_resume.",
	parameters: obj({
		agent: str({ description: `Nome da agente (${names}) ou 'all' para o time inteiro` }),
		reason: str({ description: "Motivo curto e claro; o dono pode cobrá-lo depois" }),
	}),
	replay: "unsafe",
	execute: async (args, api, context) => {
		const reply = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], isError });
		const roster = (await api.snapshot(Roster, context))?.agents ?? {};
		const from = Object.entries(roster).find(([, id]) => id === api.conversationId)?.[0] ?? "desconhecida";
		const wanted = args.agent.trim().toLowerCase();
		const targets = wanted === "all" ? Object.keys(roster) : [wanted];
		if (targets.length === 0 || targets.some((name) => roster[name] === undefined))
			return reply(`Agente desconhecida: ${wanted}. Equipe: ${Object.keys(roster).join(", ")}`, true);
		const ids = [];
		for (const name of targets) {
			const input = { conversationId: roster[name]!, reason: args.reason.trim(), by: from };
			ids.push(
				String(
					await api.commit(
						(tx) => tx.createTask(HoldTask, input, { ownership: { kind: "conversation" }, background: true }),
						context,
					),
				),
			);
		}
		return reply(
			`Pausa pedida para ${targets.join(", ")} (época incrementada; fila e turno ao vivo caem em seguida). Tarefas: ${ids.join(", ")}.`,
		);
	},
});

const resumeTool = (names: string) =>
	defineTool({
	name: "team_resume",
	description:
		"Retoma uma colega (ou o time inteiro) que está em pausa: incrementa a época e destrava a portaria. NÃO acorda " +
		"ninguém: a colega fica ociosa até receber trabalho real; o que muda é que os pedidos novos voltam a ser entregues.",
	parameters: obj({
		agent: str({ description: `Nome da agente (${names}) ou 'all' para o time inteiro` }),
		reason: str({ description: "Por que está retomando" }),
	}),
	replay: "unsafe",
	execute: async (args, api, context) => {
		const reply = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], isError });
		const roster = (await api.snapshot(Roster, context))?.agents ?? {};
		const from = Object.entries(roster).find(([, id]) => id === api.conversationId)?.[0] ?? "desconhecida";
		const wanted = args.agent.trim().toLowerCase();
		const targets = wanted === "all" ? Object.keys(roster) : [wanted];
		if (targets.length === 0 || targets.some((name) => roster[name] === undefined))
			return reply(`Agente desconhecida: ${wanted}. Equipe: ${Object.keys(roster).join(", ")}`, true);
		const notes = [];
		for (const name of targets) {
			const toConversation = roster[name]!;
			const before = await api.snapshot(Epoch, toConversation, context);
			notes.push(`${name}: época ${String(before?.n ?? 0)} (${before?.held ? "em pausa" : "sem pausa"})`);
			await api.commit(
				async (tx) => bumpEpoch(tx, toConversation, { held: false, reason: args.reason.trim(), by: from, at: api.now() }),
				context,
			);
		}
		return reply(`Retomada (época incrementada, portaria destravada): ${notes.join(", ")}. Ninguém foi acordado.`);
	},
});

export function createTeamTools(agentNames: readonly string[]): Extension {
	const roster = agentNames.join(", ");
	return defineExtension({
		name: "team",
		tasks: [AskTask, HoldTask, ReminderTask],
		tools: [askAgentTool(roster), holdTool(roster), resumeTool(roster), scheduleTool()],
	});
}

