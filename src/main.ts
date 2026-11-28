// durable-ctl daemon: the four agents as durable conversations, driven over Discord.
import { startDiscord } from "./discord.ts";
import { openTeam } from "./team.ts";

const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);

const team = await openTeam(log);
const stopDiscord = await startDiscord(team, log);
log("[daemon] pronto. Ctrl+C para parar (o trabalho em andamento continua no próximo start).");

let stopping = false;
const shutdown = async (signal: string) => {
	if (stopping) return;
	stopping = true;
	log(`[daemon] ${signal}: encerrando...`);
	const force = setTimeout(() => process.exit(1), 15_000);
	await stopDiscord().catch((e) => log(`[daemon] discord: ${e}`));
	await team.close().catch((e) => log(`[daemon] harness: ${e}`));
	clearTimeout(force);
	process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

// A storage failure closes the Harness; exit so a supervisor restarts us and the work resumes.
team.harness.closed.then((end) => {
	if (end.kind === "failed" && !stopping) {
		log(`[daemon] harness falhou: ${end.error}`);
		process.exit(2);
	}
});
