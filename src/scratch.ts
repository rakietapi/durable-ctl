// Scratchpad: one ephemeral working directory per agent, for drafts, downloads and intermediate output, kept out of
// real repositories. Files older than SCRATCH_RETENTION_DAYS are pruned at startup and daily.
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";

export function scratchDirOf(agent: string): string {
	const dir = join(config.scratchDir, agent);
	mkdirSync(join(dir, "inbox"), { recursive: true });
	return dir;
}

export function scratchSection(agent: string): string {
	const dir = scratchDirOf(agent).replaceAll("\\", "/");
	return [
		"## Scratchpad",
		`Seu diretório de rascunho: \`${dir}\``,
		"- Use para trabalho efêmero: rascunhos, scripts descartáveis, downloads, saídas intermediárias, relatórios antes de enviar.",
		"- Nunca crie arquivos temporários dentro dos repositórios de trabalho; use o scratchpad.",
		`- Anexos recebidos pelo Discord são salvos em \`${dir}/inbox/\`.`,
		`- Arquivos com mais de ${config.scratchRetentionDays} dias são apagados automaticamente: o que precisar durar vai para o lugar definitivo.`,
		"- Para entregar um arquivo ao usuário (relatório, imagem, log, patch), gere-o aqui e use `send_file`.",
	].join("\n");
}

/** Delete files older than the retention, then empty directories. Returns how many files were removed. */
export function pruneScratch(root = config.scratchDir, maxAgeMs = config.scratchRetentionDays * 864e5): number {
	let removed = 0;
	const now = Date.now();
	const walk = (dir: string, depth: number) => {
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			const path = join(dir, name);
			try {
				const stat = statSync(path);
				if (stat.isDirectory()) {
					walk(path, depth + 1);
					// Keep the per-agent dirs and their inbox; drop other emptied dirs.
					if (depth >= 1 && name !== "inbox" && readdirSync(path).length === 0) rmSync(path, { recursive: true });
				} else if (now - stat.mtimeMs > maxAgeMs) {
					rmSync(path, { force: true });
					removed++;
				}
			} catch {
				// Busy or vanished file: try again next time.
			}
		}
	};
	walk(root, 0);
	return removed;
}
