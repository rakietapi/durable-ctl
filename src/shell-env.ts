// Environment of the agents' bash: the agents' Python venv and tools/bin first on PATH, UTF-8 everywhere, and none
// of durable-ctl's own secrets (Discord tokens, API keys from .env) — an agent running `env` must not see them.
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { parse } from "dotenv";
import { ROOT } from "./config.ts";

const TOOLS = join(ROOT, "tools");
const VENV = join(TOOLS, "python");
const VENV_BIN = join(VENV, process.platform === "win32" ? "Scripts" : "bin");

export function agentShellEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	// Every key durable-ctl reads from .env, plus anything that looks like a credential of ours.
	const envFile = join(ROOT, ".env");
	const ours = existsSync(envFile) ? Object.keys(parse(readFileSync(envFile))) : [];
	for (const key of Object.keys(process.env)) {
		if (ours.includes(key) || /^(DISCORD_TOKEN_|OLLAMA_API_KEY$|EMBED_API_KEY$|DATABASE_URL$)/.test(key)) env[key] = undefined;
	}
	// Windows keeps PATH as "Path"; write back to the same key so the child has one PATH.
	const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
	const extra = [join(TOOLS, "bin"), ...(existsSync(VENV_BIN) ? [VENV_BIN] : [])];
	env[pathKey] = [...extra, process.env[pathKey] ?? ""].join(delimiter);
	if (existsSync(VENV_BIN)) env.VIRTUAL_ENV = VENV;
	env.PYTHONUTF8 = "1";
	env.PYTHONIOENCODING = "utf-8";
	env.MPLBACKEND = "Agg";
	return env;
}

export function toolsInstalled(): boolean {
	return existsSync(VENV_BIN);
}
