// npm run hold-smoke: pausa, portaria (fence) e retoma — determinístico, sem chamar modelo.
//
// Cobre o mecanismo da época por completar:
//   1. pausa via helper (o caminho de `!stop`/`team:pausa`): época incrementa e `held` fica de pé;
//   2. pausa via HoldTask (o caminho da tool `team_hold`): task durável termina e incrementa de novo;
//   3. fence de ASK: `team.ask` contra agente em pausa NÃO vira turno — vira `team.hold-retained`
//      (registro de auditoria, sem input, sem modelo) e o remetente recebe "[X está em pausa ...]";
//   4. fence de REMINDER: lembrete para agente em pausa também não abre turno;
//   5. nenhum turno de modelo na agente pausada: zero entradas `assistant` novas;
//   6. retoma: `held=false`, época incrementada.
// O que NÃO é afirmado: que o modelo obedecerá — comportamento de modelo é flanqueado por construção;
// aqui se testa o transporte, que é o que a infraestrutura garante.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskId } from "@earendil-works/pi-durable";

const dir = mkdtempSync(join(tmpdir(), "durable-ctl-hold-"));
process.env.DATA_DIR = dir;
process.env.DEFAULT_CWD = dir;

const { BACKGROUND_CONTEXT: context } = await import("@earendil-works/chord/context");
const { copyFileSync, existsSync } = await import("node:fs");
const cache = join(process.cwd(), "data", "ollama-models.json");
if (existsSync(cache)) copyFileSync(cache, join(dir, "ollama-models.json"));

const { openTeam } = await import("../team.ts");
const { Epoch, HoldTask, AskTask, ReminderTask, holdAgent, resumeAgent } = await import("../extensions/team.ts");

const team = await openTeam();
const names = [...team.agents.keys()];
const heldConv = team.agents.get(names[0]!)!.conversation;
const senderConv = team.agents.get(names[1]!)!.conversation;

type Fail = string;
const failures: Fail[] = [];
const check = (label: string, pass: boolean, detail = "") => {
	console.log(`${pass ? "PASS" : "FALHA"}  ${label}${detail ? ` — ${detail}` : ""}`);
	if (!pass) failures.push(label);
};

const kindsOf = async (conv: typeof heldConv) =>
	(await conv.entries({}, 200, undefined, context)).items.map((e) => e.kind ?? "?");
const assistantCount = async (conv: typeof heldConv) =>
	(await conv.entries({}, 200, undefined, context)).items.filter((e) => e.model?.[0]?.role === "assistant").length;
const waitFor = async (predicate: () => Promise<boolean>, ms = 30_000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await predicate()) return true;
		await new Promise((r) => setTimeout(r, 200));
	}
	return false;
};
const waitTaskTerminal = async (id: TaskId) =>
	waitFor(async () => {
		const record = await team.harness.getTask(id, context);
		return record?.state.status === "terminal";
	});

const assistantsBefore = await assistantCount(heldConv);

// 1. Pausa pelo caminho helper (o de `!stop`): época 1.
const epochAfterHold = await holdAgent(heldConv, "smoke", "repetição reprocessando mensagens velhas", context);
check("pausa incrementa a época para 1", epochAfterHold === 1, String(epochAfterHold));
const snapshot = await team.harness.snapshot(Epoch, heldConv.id, context);
check("doc da época: held com o motivo gravado", snapshot?.held === true && snapshot.reason === "repetição reprocessando mensagens velhas");

// 2. Pausa pelo caminho da task (o de `team_hold`): época 2, e a task termina.
const holdTaskId = await team.harness.commit(
	(tx) =>
		tx.createTask(
			HoldTask,
			{ conversationId: heldConv.id, reason: "teste HoldTask", by: "smoke" },
			{ ownership: { kind: "conversation" }, conversationId: senderConv.id, background: true },
		),
	context,
);
check(
	"HoldTask (caminho da tool) termina após bump+abort",
	await waitTaskTerminal(holdTaskId),
	`task ${String(holdTaskId)}`,
);const snapshot2 = await team.harness.snapshot(Epoch, heldConv.id, context);
check("HoldTask incrementa a época para 2", snapshot2?.n === 2 && snapshot2.held === true, String(snapshot2?.n));

// 3. Fence de ask: pedido à agente pausada não é entregue.
const reported = waitFor(async () =>
	(await senderConv.entries({}, 30, undefined, context)).items.some(
		(e) => e.kind === "team.report" && JSON.stringify(e.model?.[0]?.content ?? "").includes("em pausa"),
	),
);
await team.harness.commit(
	(tx) =>
		tx.createTask(
			AskTask,
			{ from: "smoke", to: names[0]!, fromConversation: senderConv.id, toConversation: heldConv.id, message: "não deveria virar turno" },
			{ ownership: { kind: "conversation" }, conversationId: senderConv.id, background: true },
		),
	context,
);
check("remetente recebe '[<colega> está em pausa ...]'", await reported);
const kindsAfterAsk = await kindsOf(heldConv);
check("pedido virou team.hold-retained (auditória)", kindsAfterAsk.includes("team.hold-retained"));
check("nÃO existe team.request na conversa retida", !kindsAfterAsk.includes("team.request"));

// 4. Fence de reminder: lembrete para a agente pausada também não abre turno.
const reminderId = await team.harness.commit(
	(tx) =>
		tx.createTask(
			ReminderTask,
			{ conversationId: heldConv.id, at: Date.now() - 1, message: "lembrete que não deve acordar ninguém" },
			{ ownership: { kind: "conversation" }, conversationId: heldConv.id, background: true },
		),
	context,
);
check("ReminderTask termina retido", await waitTaskTerminal(reminderId), `task ${String(reminderId)}`);

// 5. Zero turnos de modelo: nenhuma entrada assistant na agente pausada desde o início do teste.
const assistantsAfter = await assistantCount(heldConv);
check("nenhum turno de modelo na conversa em pausa", assistantsAfter === assistantsBefore, `${assistantsBefore} → ${assistantsAfter}`);

// 6. Retoma: época 3, destravada; ninguém acordado.
const epochAfterResume = await resumeAgent(heldConv, "smoke", "fim do teste", context);
check("retoma incrementa a época para 3", epochAfterResume === 3, String(epochAfterResume));
const snapshot3 = await team.harness.snapshot(Epoch, heldConv.id, context);
check("doc da época: destravado", snapshot3?.held === false && snapshot3?.n === 3, JSON.stringify(snapshot3 ?? {}));

console.log(`\n${failures.length === 0 ? "RESULTADO: PASSOU" : `RESULTADO: ${failures.length} falha(s)`}`);
await team.close();
process.exit(failures.length === 0 ? 0 : 1);
