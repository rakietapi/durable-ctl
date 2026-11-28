// One daemon per data dir: a second one would write the same SQLite and log in the same bots.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: exists, owned by someone else.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Takes data/daemon.pid, or returns the PID of the daemon already holding it. */
export function acquireDaemonLock(dataDir: string): { ok: true; release: () => void } | { ok: false; pid: number } {
	mkdirSync(dataDir, { recursive: true });
	const file = join(dataDir, "daemon.pid");
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			// "wx": fails if the file exists, so two starts cannot both win.
			writeFileSync(file, String(process.pid), { flag: "wx" });
			const release = () => {
				try {
					if (readFileSync(file, "utf8").trim() === String(process.pid)) rmSync(file, { force: true });
				} catch {
					// Already gone.
				}
			};
			process.on("exit", release);
			return { ok: true, release };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const pid = Number(readFileSync(file, "utf8").trim());
			if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)) return { ok: false, pid };
			// Stale lock from a crash: remove and retry once.
			rmSync(file, { force: true });
		}
	}
	throw new Error(`Não foi possível obter ${file}`);
}
