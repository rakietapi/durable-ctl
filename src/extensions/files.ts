// send_file: an agent hands files to the person on Discord. The tool copies each file into the outbox and records it
// in the tool result's details; the Discord gateway uploads it when it sees that entry. So the upload survives
// restarts (the entry is durable) and never happens twice (the gateway's entry cursor).
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import { config } from "../config.ts";

export const SEND_FILE_TOOL = "send_file";
const MAX_FILES = 10;

/** What the gateway reads from a send_file result. */
export type OutboxFile = { path: string; name: string; bytes: number };
export type SendFileDetails = { discordFiles: OutboxFile[]; caption?: string };

function human(bytes: number): string {
	return bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

const sendFile = defineTool({
	name: SEND_FILE_TOOL,
	description:
		"Envia arquivos (documentos, imagens, logs, patches, CSV, PDF...) ao usuário no Discord, no canal da conversa. " +
		`Até ${MAX_FILES} arquivos, ${human(config.maxUploadBytes)} cada. Caminhos relativos são resolvidos no seu diretório de trabalho. ` +
		"Gere arquivos temporários no scratchpad.",
	parameters: obj({
		paths: arr(str(), { minItems: 1, maxItems: MAX_FILES, description: "Caminhos dos arquivos" }),
		caption: opt(str({ description: "Texto curto que acompanha os arquivos" })),
	}),
	replay: "safe",
	execute: async (args, api, context) => {
		const cwd = (await api.agent(context)).cwd ?? process.cwd();
		const dir = join(config.outboxDir, String(api.taskId));
		mkdirSync(dir, { recursive: true });
		const files: OutboxFile[] = [];
		const problems: string[] = [];
		for (const [index, raw] of args.paths.entries()) {
			const source = isAbsolute(raw) ? raw : resolve(cwd, raw);
			try {
				const stat = statSync(source);
				if (!stat.isFile()) {
					problems.push(`${raw}: não é um arquivo`);
					continue;
				}
				if (stat.size > config.maxUploadBytes) {
					problems.push(`${raw}: ${human(stat.size)} excede o limite de ${human(config.maxUploadBytes)} (compacte ou divida)`);
					continue;
				}
				// A stable copy: the original may change or be pruned before the gateway uploads it.
				const name = basename(source);
				const copy = join(dir, `${index}-${name}`);
				copyFileSync(source, copy);
				files.push({ path: copy, name, bytes: stat.size });
			} catch (error) {
				problems.push(`${raw}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		const lines = [
			...files.map((f) => `enviado: ${f.name} (${human(f.bytes)})`),
			...problems.map((p) => `falhou: ${p}`),
		];
		const details: SendFileDetails = { discordFiles: files, ...(args.caption ? { caption: args.caption } : {}) };
		return {
			output: [{ type: "text" as const, text: lines.join("\n") }],
			details,
			isError: files.length === 0,
		};
	},
});

export const FileTools = defineExtension({ name: "files", tools: [sendFile] });
