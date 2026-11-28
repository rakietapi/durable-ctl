// npm run memory -- <command>
//   stats                      contagens
//   search <consulta>          busca híbrida (mostra por quais sinais cada resultado veio)
//   core [agente]              o núcleo como entra no prompt
//   add <texto> [--core]       guarda uma memória
//   forget <id>                arquiva
//   seed-core                  grava o núcleo inicial de config/core-seed.local.json (idempotente)
//   backfill | reembed         preenche/refaz embeddings (reembed após trocar EMBED_MODEL/EMBED_DIM)
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../config.ts";
import { openMemory } from "../memory/index.ts";
import type { RememberInput } from "../memory/store.ts";

const [command = "stats", ...rest] = process.argv.slice(2);
const store = await openMemory(() => {});
if (!store) throw new Error("Memória indisponível: confira DATABASE_URL e o Postgres");

/** Starting core: config/core-seed.local.json (private, gitignored); see config/core-seed.example.json. */
function loadCoreSeed(): RememberInput[] {
	const file = process.env.CORE_SEED_FILE ?? join(ROOT, "config", "core-seed.local.json");
	if (!existsSync(file)) {
		throw new Error(`Núcleo inicial não encontrado: ${file}. Copie config/core-seed.example.json para config/core-seed.local.json e edite.`);
	}
	return JSON.parse(readFileSync(file, "utf8")) as RememberInput[];
}

function print(lines: string[]) {
	console.log(lines.join("\n"));
}

try {
	switch (command) {
		case "stats":
			console.log(await store.stats());
			break;
		case "search": {
			const hits = await store.recall(rest.join(" "), { limit: 8, includeCore: true });
			print(hits.map((h) => `#${h.id} ${h.score.toFixed(4)} [${h.via.join("+")}] ${h.topic ?? ""} — ${h.content.slice(0, 160)}`));
			if (!hits.length) console.log("nada");
			break;
		}
		case "core": {
			const agent = rest[0] ?? "";
			const entries = await store.core(agent);
			const chars = entries.reduce((n, m) => n + m.content.length, 0);
			print(entries.map((m) => `#${m.id}${m.agent ? ` (${m.agent})` : ""} ${m.content}`));
			console.log(`\n${chars}/${store.coreBudget} caracteres ≈ ${Math.round(chars / 2.7)} tokens`);
			break;
		}
		case "add": {
			const core = rest.includes("--core");
			console.log(await store.remember({ content: rest.filter((a) => a !== "--core").join(" "), core, source: "cli" }));
			break;
		}
		case "forget":
			console.log(await store.forget(Number(rest[0])));
			break;
		case "seed-core": {
			for (const entry of loadCoreSeed()) {
				const result = await store.remember({ ...entry, core: true, coreScope: entry.coreScope ?? "team", source: "seed" });
				console.log(result.kind, result.kind === "saved" ? `#${result.id}` : "", entry.topic);
			}
			break;
		}
		case "backfill":
			console.log(`${await store.backfill()} preenchidas`);
			break;
		case "reembed":
			console.log(`${await store.reembed()} re-embeddadas`);
			break;
		default:
			console.log("comandos: stats | search <q> | core [agente] | add <texto> [--core] | forget <id> | seed-core | backfill | reembed");
	}
} finally {
	await store.close();
}
