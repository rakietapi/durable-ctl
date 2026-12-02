// durable-ctl daemon: the configured agents as durable conversations, driven over Discord.
import { config } from "./config.ts";
import { startDiscord } from "./discord.ts";
import { acquireDaemonLock } from "./lock.ts";
import { teeToLogFile } from "./log-file.ts";
import { openTeam } from "./team.ts";

teeToLogFile(process.argv);

const log = (line: string) => console.log(`${new Date().toLocaleString("sv-SE")} ${line}`);

const lock = acquireDaemonLock(config.dataDir);
if (!lock.ok) {
	// Exit 0: a supervisor must not restart-loop because another instance is already serving.
	log(`[daemon] já rodando (PID ${lock.pid}); saindo.`);
	process.exit(0);
}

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
