// npm run check:private — fails if any file that would be published contains a term from config/private-terms.local.txt
// (one term or /regex/ per line, gitignored). Run before pushing; works with or without git.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dirname, "..");
const termsFile = join(root, "config", "private-terms.local.txt");
if (!existsSync(termsFile)) {
	console.error("Crie config/private-terms.local.txt (um termo ou /regex/ por linha) com nomes, ids e domínios privados.");
	process.exit(2);
}
const patterns = readFileSync(termsFile, "utf8")
	.split(/\r?\n/)
	.map((l) => l.trim())
	.filter((l) => l && !l.startsWith("#"))
	.map((l) => (l.startsWith("/") && l.lastIndexOf("/") > 0 ? new RegExp(l.slice(1, l.lastIndexOf("/")), "i") : new RegExp(l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")));

// Files git would publish; without git, everything outside the ignored dirs.
let files;
try {
	files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter(Boolean);
} catch {
	const skip = new Set(["node_modules", "data", ".git", "python"]);
	const walk = (dir) =>
		readdirSync(dir).flatMap((name) => {
			const path = join(dir, name);
			if (skip.has(name) || name === ".env" || name.endsWith(".local.json") || name.endsWith(".local.txt")) return [];
			return statSync(path).isDirectory() ? walk(path) : [relative(root, path)];
		});
	files = walk(root);
}
let hits = 0;
for (const file of files) {
	if (file === "package-lock.json") continue;
	const lines = readFileSync(join(root, file), "utf8").split("\n");
	lines.forEach((line, i) => {
		for (const re of patterns) {
			if (re.test(line)) {
				hits++;
				console.log(`${file}:${i + 1}: ${re} → ${line.trim().slice(0, 120)}`);
			}
		}
	});
}
console.log(hits ? `\n${hits} ocorrência(s) privada(s). Não publique.` : `ok: ${files.length} arquivos sem termos privados.`);
process.exit(hits ? 1 : 0);
