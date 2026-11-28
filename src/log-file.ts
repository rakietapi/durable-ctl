// `--log <file>`: also append stdout/stderr to a UTF-8 file. For supervisors without output redirection
// (Windows Task Scheduler); systemd uses StandardOutput=append: instead.
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export function teeToLogFile(argv: readonly string[]): void {
	const index = argv.indexOf("--log");
	const path = index >= 0 ? argv[index + 1] : undefined;
	if (!path) return;
	const file = resolve(path);
	mkdirSync(dirname(file), { recursive: true });
	const stream = createWriteStream(file, { flags: "a", encoding: "utf8" });
	for (const target of [process.stdout, process.stderr]) {
		const write = target.write.bind(target);
		target.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
			stream.write(chunk);
			// No console attached (hidden task): writing to it may fail; the file is what matters.
			try {
				return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
			} catch {
				return true;
			}
		}) as typeof target.write;
	}
	process.on("uncaughtException", (error) => {
		stream.write(`${new Date().toISOString()} [daemon] erro fatal: ${error.stack ?? error}\n`);
		stream.end(() => process.exit(1));
	});
}
