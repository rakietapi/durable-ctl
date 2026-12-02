// Turn budget: the turn limit is a runaway-loop guard, not a way to cut work. A few rounds before it, the agent is
// told (as a steer) to land the task: finish if it can, otherwise deliver what it has and the exact next step.
import {
	defineExtension,
	defineTask,
	GenerationTask,
	hook,
	hookTask,
	LiveDoc,
} from "@earendil-works/pi-durable";
import { Roster } from "./team.ts";

/** Rounds left when the agent is told to wrap up, and when it gets the last call. */
export const WRAP_UP_AT = 3;
const LAST_CALL_AT = 1;

/**
 * The run ends right after the round that reaches the limit runs its tools: the model gets no turn to answer.
 * So with `remaining` rounds left it may call tools `remaining - 1` more times, and must answer without tools after.
 */
function wrapUpText(remaining: number, max: number): string {
	if (remaining <= LAST_CALL_AT) {
		return `[sistema] ÚLTIMA CHANCE: se chamar qualquer ferramenta agora, a execução é cortada sem entregar nada (limite ${max}). ` +
			"Responda AGORA, sem ferramentas: o que foi feito (com evidência), o que falta e o próximo passo exato.";
	}
	return `[sistema] Limite de rodadas próximo (${max} por execução): você pode chamar ferramentas no máximo mais ${remaining - 1} vez(es); ` +
		"depois disso a execução é cortada sem entrega. Sua resposta final precisa vir numa mensagem SEM ferramentas. " +
		"Se não dá para concluir assim, pare de explorar e entregue o que já tem: o que foi feito (com evidência), o que falta e o próximo passo exato. " +
		"O usuário pode mandar continuar.";
}

/** Asked after a run hit the limit anyway (the gateway does this once per run): what was done, without tools. */
export const TURN_LIMIT_SUMMARY =
	"[sistema] A execução anterior atingiu o limite de rodadas de ferramenta. SEM chamar ferramentas, " +
	"responda agora: (1) o que foi concluído, com evidência; (2) o que falta; (3) o próximo passo exato. " +
	"O usuário pode mandar continuar para retomar de onde parou.";

type WrapUpInput = { remaining: number; max: number };

/** Steers the running work with the wrap-up notice; the steer lands after the current tool round. */
const WrapUpTask = defineTask<WrapUpInput, { phase: "steer" }, null>({
	name: "team.wrapup",
	version: 1,
	initial: () => ({ phase: "steer" }),
	phases: {
		steer: async (task, runtime, context) => {
			const conversation = (await runtime.conversation(runtime.conversationId, context))!;
			await runtime.commit(async (tx) => {
				await conversation
					.admit(tx, {
						type: "input",
						content: wrapUpText(task.input.remaining, task.input.max),
						entry: { kind: "team.wrapup", data: { remaining: task.input.remaining, max: task.input.max } },
						whenBusy: "steer",
						// Only meaningful inside the run that asked for it.
						whenIdle: "reject",
						requestId: `wrapup:${task.id}`,
					})
					.catch(() => undefined); // the run ended meanwhile: nothing to steer
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, context);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** Runs already warned (conversation:first entry), so a run is told once. */
const warned = new Set<string>();

export function createBudgetExtension(maxTurnsOf: (agent: string) => number) {
	return defineExtension({
		name: "budget",
		tasks: [WrapUpTask],
		hooks: [
			hook(GenerationTask, {
				afterTools: async (_assistant, _results, api, context) => {
					const run = (await api.snapshot(LiveDoc, api.conversationId, context))?.run;
					if (!run) return undefined;
					const roster = (await api.snapshot(Roster, context))?.agents ?? {};
					const agent = Object.entries(roster).find(([, id]) => id === api.conversationId)?.[0];
					if (!agent) return undefined;
					const max = maxTurnsOf(agent);
					const remaining = max - run.turns;
					// Two notices per run: the wrap-up, then the last call.
					const level = remaining <= LAST_CALL_AT ? "last" : remaining <= WRAP_UP_AT ? "wrap" : undefined;
					const key = `${api.conversationId}:${run.first ?? run.taskId}:${level}`;
					if (!level || remaining <= 0 || warned.has(key)) return undefined;
					warned.add(key);
					return { tasks: [hookTask(WrapUpTask, { remaining, max })] };
				},
			}),
		],
	});
}
