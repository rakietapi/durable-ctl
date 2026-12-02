// npm run setup — first-boot setup from zero:
//   1. creates agents/<name>/SOUL.md for at least one agent (asks for a name; defaults to "coder");
//   2. creates agents/TEAM.md if missing;
//   3. creates config/agents.local.json from the example if missing;
//   4. stops tracking agents/ in git (agent souls stay local; the folder becomes content-only).
// Idempotent: existing agents and configs are never overwritten.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const root = resolve(import.meta.dirname, "..");
const agentsDir = join(root, "agents");
const configDir = join(root, "config");

const question = (text) =>
	new Promise((resolveAsk) => {
		const rl = createInterface({ input: process.stdin, output: process.stdout });
		rl.question(text, (answer) => {
			rl.close();
			resolveAsk(answer.trim());
		});
	});

const validName = (name) => /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name);

// 1. At least one agent.
mkdirSync(agentsDir, { recursive: true });
const souls = readdirSync(agentsDir).filter(
	(name) => name !== "TEAM.md" && !name.startsWith(".") && existsSync(join(agentsDir, name, "SOUL.md")),
);

if (souls.length === 0) {
	const answer = await question("Nome do primeiro agente [coder]: ");
	const name = validName(answer) ? answer : "coder";
	if (answer && !validName(answer)) console.log(`nome inválido ("${answer}"); usando "coder"`);
	mkdirSync(join(agentsDir, name), { recursive: true });
	if (!existsSync(join(agentsDir, name, "SOUL.md"))) {
		writeFileSync(
			join(agentsDir, name, "SOUL.md"),
			`# ${name}\n\nVocê é ${name}, um agente autônomo da equipe. Edite este arquivo para definir sua ` +
				"especialidade, tom e regras: ele é lido em todo boot.\n",
		);
	}
	console.log(`agente criado: agents/${name}/SOUL.md`);
} else {
	console.log(`agentes existentes: ${souls.join(", ")}`);
}

// 2. Shared instructions.
if (!existsSync(join(agentsDir, "TEAM.md"))) {
	writeFileSync(
		join(agentsDir, "TEAM.md"),
		"## Equipe\nVocês são agentes independentes e duráveis: seu trabalho sobrevive a reinícios.\n\n" +
			"A lista de agentes vem de agents/*/SOUL.md e aparece no seu prompt. Precisa de algo fora da sua " +
			"especialidade? Use a tool `ask_agent` com um pedido objetivo e completo.\n",
	);
	console.log("agents/TEAM.md criado");
} else {
	console.log("agents/TEAM.md já existe");
}

// 3. Agent config from the example.
if (!existsSync(join(configDir, "agents.local.json"))) {
	const example = join(configDir, "agents.example.json");
	writeFileSync(join(configDir, "agents.local.json"), existsSync(example) ? readFileSync(example, "utf8") : "");
	console.log("config/agents.local.json criado a partir do exemplo; ajuste modelos antes de ligar o daemon");
} else {
	console.log("config/agents.local.json já existe");
}

// 4. agents/ leaves the git index; the files stay on disk.
let untracked = false;
try {
	if (execFileSync("git", ["ls-files", "agents"], { cwd: root, encoding: "utf8" }).trim()) {
		execFileSync("git", ["rm", "-r", "--cached", "agents"], { cwd: root, stdio: "ignore" });
		untracked = true;
	}
} catch {
	// No git or nothing tracked: fine.
}
const gitignorePath = join(root, ".gitignore");
const ignoreText = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf8") : "";
if (!/^agents\/?$/m.test(ignoreText)) {
	writeFileSync(gitignorePath, ignoreText + (ignoreText.endsWith("\n") || !ignoreText ? "" : "\n") + "agents/\n");
}
console.log(untracked ? "agents/ saiu do índice do git (arquivos mantidos); comite quando quiser" : "agents/ não versionado (gitignore atualizado)");
console.log("pronto: configure .env (chaves, DISCORD_TOKEN_<NOME>) e rode `npm start`");
