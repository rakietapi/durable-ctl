// Fresh context per task: when a new request reaches an agent that has been idle for a while with a large context,
// start over with a short handoff instead of resending the old transcript on every request of the new task.
// Old details stay reachable through memory (recall) and the stored transcript.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type Conversation, type Harness, LiveDoc } from "@earendil-works/pi-durable";
import { config } from "./config.ts";

const context = BACKGROUND_CONTEXT;
/** Below this the old context is cheap: keep it for continuity. */
const MIN_CONTEXT_TO_RESET = 8_000;
const HANDOFF_CHARS = 1_200;

export type FreshContext = { reset: false } | { reset: true; idleMinutes: number; contextTokens: number };

export async function freshContextIfIdle(harness: Harness, conversation: Conversation, now = Date.now()): Promise<FreshContext> {
	if (config.idleResetMinutes <= 0) return { reset: false };
	// Busy: the message steers the running work; never cut it.
	if ((await harness.snapshot(LiveDoc, conversation.id, context))?.run) return { reset: false };

	const recent = (await conversation.entries({}, 40, undefined, context)).items; // newest first
	let lastAt = 0;
	let contextTokens = 0;
	let lastAnswer = "";
	for (const entry of recent) {
		if (entry.kind === "pi.reset" || entry.kind === "pi.compaction") break; // the context already starts here
		const message = entry.model?.[0];
		if (!message || message.role === "system") continue;
		lastAt = Math.max(lastAt, message.timestamp ?? 0);
		if (message.role === "assistant") {
			const assistant = message as AssistantMessage;
			if (contextTokens === 0 && assistant.usage) contextTokens = assistant.usage.input + assistant.usage.cacheRead;
			if (!lastAnswer && !assistant.content.some((c) => c.type === "toolCall")) {
				lastAnswer = assistant.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("").trim();
			}
		}
	}
	const idleMinutes = lastAt ? (now - lastAt) / 60_000 : 0;
	if (!lastAt || idleMinutes < config.idleResetMinutes || contextTokens < MIN_CONTEXT_TO_RESET) return { reset: false };

	const answer = lastAnswer.length > HANDOFF_CHARS ? `${lastAnswer.slice(0, HANDOFF_CHARS)}…` : lastAnswer;
	const handoff =
		`[contexto renovado após ${Math.round(idleMinutes)} min ociosa; o histórico anterior foi arquivado para economizar tokens]\n` +
		(answer ? `Sua última resposta foi:\n«${answer}»\n` : "") +
		"Se precisar de algo de antes, use recall ou pergunte ao usuário.";
	await conversation.reset(handoff, context);
	return { reset: true, idleMinutes, contextTokens };
}
