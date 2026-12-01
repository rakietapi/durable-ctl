// npm run team:pausa -- <nome|all> "motivo"   — pausa mecânica: época incrementa, fila sai, turno cai.
// npm run team:retoma -- <nome|all> "motivo"  — retoma: época incrementa, portaria destrava, ninguém é acordado.
//
// Com o daemon de pé, prefira !stop / !retoma no Discord (uma sessão só). Estes comandos abrem
// outra sessão sobre o mesmo sqlite — seguro apenas com o daemon parado, daí a recusa quando ele roda.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { config, type AgentName } from "../config.ts";
import { holdAgent, resumeAgent } from "../extensions/team.ts";
import { openTeam } from "../team.ts";

const [mode, nameArg, ...rest] = process.argv.slice(2);
const reason = rest.join(" ").trim() || "(sem motivo)";
if ((mode !== "pausa" && mode !== "retoma") || !nameArg) {
	console.error(`uso: node src/cli/team-hold.ts <pausa|retoma> <sechzehn|achtzehn|vierzehn|zwanzig|all> "motivo"`);
	process.exit(2);
}

const pidPath = join(config.dataDir, "daemon.pid");
if (existsSync(pidPath)) {
	const pid = Number(readFileSync(pidPath, "utf8").trim());
	const alive =
		Number.isInteger(pid) &&
		pid > 0 &&
		(() => {
			try {
				process.kill(pid, 0);
				return true;
			} catch (error) {
				return (error as NodeJS.ErrnoException).code === "EPERM";
			}
		})();
	if (alive) {
		console.error(`daemon ativo (PID ${pid}): use !stop / !retoma no Discord, ou pare o daemon antes.`);
		process.exit(1);
	}
}

const team = await openTeam();
const wanted = nameArg.toLowerCase();
const names: string[] = wanted === "all" ? [...team.agents.keys()] : [wanted];
const by = `cli (${process.env.USER ?? "ighor"})`;
for (const name of names) {
	const agent = team.agents.get(name as AgentName);
	if (!agent) {
		console.error(`${name}: desconhecida (equipe: ${[...team.agents.keys()].join(", ")})`);
		continue;
	}
	if (mode === "pausa") {
		const epoch = await holdAgent(agent.conversation, by, reason, context);
		console.log(`[pausa] ${name}: época ${epoch} — fila de colegas retirada e turno ao vivo abortado.`);
	} else {
		const epoch = await resumeAgent(agent.conversation, by, reason, context);
		console.log(`[retoma] ${name}: época ${epoch} — portaria destravada, ninguém acordado.`);
	}
}
await team.close();
