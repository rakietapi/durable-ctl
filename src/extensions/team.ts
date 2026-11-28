// Team extension: agents message each other (ask_agent) and schedule future work for themselves (schedule).
// Both run as durable background tasks: a restart, a crash, or the sender finishing its turn loses nothing.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	type ConversationId,
	defineDoc,
	defineExtension,
	defineTask,
	defineTool,
	SubmissionSettled,
	type TaskId,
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
 * Delivers one message to another agent, parks until it is answered (holding no process), and reports the answer
 * back to the sender as a new input. Request IDs make every step idempotent across restarts.
 */
export const AskTask = defineTask<AskInput, AskState, null>({
	name: "team.ask",
	version: 1,
	initial: () => ({ phase: "deliver" }),
	phases: {
		deliver: async (task, runtime, context) => {
			const { from, toConversation, message } = task.input;
			const target = (await runtime.conversation(toConversation, context))!;
			await runtime.commit(async (tx) => {
				await target.admit(tx, {
					type: "input",
					content: `[pedido de ${from}] ${message}`,
					entry: { kind: "team.request", data: { from, text: message } },
					whenBusy: "followUp",
					// Another agent's message: an abort of the receiver keeps it queued instead of dropping it.
					onAbort: "keep",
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
					onAbort: "keep",
					requestId: `ask-report:${task.id}`,
				});
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, context);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

const askAgentTool = defineTool({
	name: "ask_agent",
	description:
		"Envia um pedido a outra agente da equipe (sechzehn, achtzehn, vierzehn, zwanzig). Não espera: a resposta " +
		"chega depois como uma nova mensagem '[resposta de <nome>] ...'. A colega não vê sua conversa: inclua todo o " +
		"contexto necessário (objetivo, arquivos, critérios de aceite).",
	parameters: obj({
		agent: str({ description: "Nome da agente: sechzehn, achtzehn, vierzehn ou zwanzig" }),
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
			await runtime.commit(async (tx) => {
				await agent.admit(tx, {
					type: "input",
					content: `[lembrete agendado] ${task.input.message}`,
					entry: { kind: "team.reminder", data: { text: task.input.message } },
					whenBusy: "followUp",
					onAbort: "keep",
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

const scheduleTool = defineTool({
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

export const TeamTools = defineExtension({
	name: "team",
	tasks: [AskTask, ReminderTask],
	tools: [askAgentTool, scheduleTool],
});

