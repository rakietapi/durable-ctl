// Memory tools for the team: recall (hybrid search), remember, forget; and a `memory` prompt section with the core facts.
// Token economy: core is small and rarely changes (cached by the provider); recall returns short snippets on demand.
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, type DocumentReader, defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { Memory, MemoryStore } from "../memory/store.ts";
import { Roster } from "./team.ts";

const SNIPPET = 280;

const date = (d: Date) => new Date(d).toISOString().slice(0, 10);
const snippet = (text: string, max = SNIPPET) => {
	const one = text.replace(/\s+/g, " ").trim();
	return one.length > max ? `${one.slice(0, max)}…` : one;
};
const line = (m: Memory, full = false) =>
	`#${m.id} [${date(m.updated_at)}${m.agent ? ` ${m.agent}` : ""}${m.core ? " núcleo" : ""}]` +
	`${m.topic ? ` ${m.topic} —` : ""} ${full ? m.content : snippet(m.content)}` +
	(m.tags.length ? ` {${m.tags.join(", ")}}` : "");
const text = (value: string, isError = false) => ({ output: [{ type: "text" as const, text: value }], isError });

async function agentOf(read: DocumentReader, conversationId: ConversationId, context: Context): Promise<string | undefined> {
	const roster = (await read.snapshot(Roster, context))?.agents ?? {};
	return Object.entries(roster).find(([, id]) => id === conversationId)?.[0];
}

export function createMemoryExtension(store: MemoryStore, log: (line: string) => void = console.warn) {
	const unavailable = (error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		log(`[memory] ${message}`);
		return text(`Memória indisponível agora (${message}). Siga sem ela.`, true);
	};

	const recall = defineTool({
		name: "recall",
		description:
			"Busca na memória de longo prazo da equipe (fatos, decisões, caminhos, pegadinhas já descobertas). " +
			"Use antes de pesquisar/perguntar algo que pode já ter sido resolvido. Retorna trechos; peça `ids` para o texto completo.",
		parameters: obj({
			query: opt(str({ description: "O que procurar, em linguagem natural ou termos exatos" })),
			ids: opt(arr(int(), { maxItems: 10, description: "Ler memórias completas por id" })),
			limit: opt(int({ minimum: 1, maximum: 15, description: "Padrão 5" })),
			tags: opt(arr(str(), { description: "Só memórias com alguma destas tags" })),
		}),
		replay: "safe",
		execute: async (args) => {
			try {
				if (args.ids?.length) {
					const found = await store.get(args.ids);
					return text(found.length ? found.map((m) => line(m, true)).join("\n\n") : "Nenhuma memória com esses ids.");
				}
				if (!args.query?.trim()) return text("Informe query ou ids.", true);
				const hits = await store.recall(args.query, { limit: args.limit ?? 5, ...(args.tags ? { tags: args.tags } : {}) });
				return text(hits.length ? hits.map((h) => line(h)).join("\n") : "Nada encontrado.");
			} catch (error) {
				return unavailable(error);
			}
		},
	});

	const remember = defineTool({
		name: "remember",
		description:
			"Guarda um fato durável para a equipe: decisão, convenção, caminho, credencial-sem-segredo, pegadinha resolvida, " +
			"preferência do usuário. Uma ideia por memória, autossuficiente (sem 'isso', 'ali'), com data se for estado que muda. " +
			"NÃO guarde: progresso de tarefa, logs, o que está no código/docs, segredos. " +
			"`core: true` só para o que toda conversa precisa (quem é o usuário, regras permanentes): entra em todo prompt e tem orçamento pequeno.",
		parameters: obj({
			content: str({ description: "O fato, curto e autossuficiente" }),
			topic: opt(str({ description: "Assunto curto, ex.: 'deploy da api'" })),
			tags: opt(arr(str(), { maxItems: 8 })),
			core: opt(bool()),
			scope: opt(oneOf(["team", "agent"], { description: "Para core: equipe toda (padrão) ou só você" })),
			replaces: opt(int({ description: "Id de memória que esta substitui (desatualizada)" })),
		}),
		replay: "unsafe",
		execute: async (args, api, context) => {
			try {
				const agent = await agentOf(api, api.conversationId, context);
				const result = await store.remember({
					content: args.content,
					...(args.topic ? { topic: args.topic } : {}),
					...(args.tags ? { tags: args.tags } : {}),
					...(args.core ? { core: true, coreScope: args.scope ?? "team" } : {}),
					...(agent ? { agent } : {}),
					...(args.replaces !== undefined ? { replaces: args.replaces } : {}),
				});
				switch (result.kind) {
					case "saved":
						return text(
							`Guardado #${result.id}${result.replaced ? ` (substitui #${result.replaced})` : ""}.` +
								(result.similar.length
									? `\nMemórias parecidas; se alguma ficou obsoleta ou redundante com esta, use forget:\n${result.similar.map((s) => line(s)).join("\n")}`
									: ""),
						);
					case "duplicate":
						return text(
							`Já existe memória equivalente (${Math.round(result.similarity * 100)}%):\n${line(result.existing, true)}\n` +
								"Se a nova versão é melhor, repita com replaces.",
						);
					case "over_budget":
						return text(
							`Núcleo cheio (${result.used}/${result.budget} caracteres). Enxugue: substitua/funda entradas com replaces, ` +
								`ou guarde como memória normal (sem core).\n${result.entries.map((m) => line(m, true)).join("\n")}`,
							true,
						);
					case "not_found":
						return text(`Memória #${result.id} não existe (ou já foi esquecida).`, true);
				}
			} catch (error) {
				return unavailable(error);
			}
		},
	});

	const forget = defineTool({
		name: "forget",
		description: "Arquiva uma memória errada ou obsoleta (por id). Para corrigir, prefira remember com replaces.",
		parameters: obj({ id: int() }),
		replay: "safe",
		execute: async (args) => {
			try {
				return (await store.forget(args.id)) ? text(`Memória #${args.id} esquecida.`) : text(`#${args.id} não encontrada.`, true);
			} catch (error) {
				return unavailable(error);
			}
		},
	});

	// The core section: re-read only when core memory changed in this process, or every 10 minutes (another writer).
	const cache = new Map<string, { version: number; at: number; text: string | undefined }>();
	const coreSection = section("memory", async (input, context) => {
		const agent = (await agentOf(input.read, input.conversationId, context)) ?? "";
		const cached = cache.get(agent);
		if (cached && cached.version === store.coreVersion && Date.now() - cached.at < 600_000) return cached.text;
		try {
			const entries = await store.core(agent);
			const rendered = [
				"Memória de longo prazo: `recall` busca, `remember` guarda (fatos duráveis, não progresso). Núcleo (sempre válido):",
				...entries.map((m) => `- ${m.content}`),
			].join("\n");
			cache.set(agent, { version: store.coreVersion, at: Date.now(), text: rendered });
			return rendered;
		} catch (error) {
			log(`[memory] núcleo indisponível: ${error instanceof Error ? error.message : error}`);
			// Keep the last good text: an outage must not change the prompt (and bust the cache).
			return cached?.text;
		}
	});

	return defineExtension({ name: "memory", tools: [recall, remember, forget], sections: [coreSection] });
}
