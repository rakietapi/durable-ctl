// npm run agents-smoke: discovery + per-agent config, deterministic, no model, no network.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate from any real .env: memory off, no leftover per-agent vars.
delete process.env.DATABASE_URL;
for (const key of Object.keys(process.env)) {
	if (/^(AGENTS_DIR|AGENTS_CONFIG|MCP_CONFIG|DEFAULT_MODEL|AGENT_MODEL_|DISCORD_TOKEN_|MCP_MAIL)/.test(key)) delete process.env[key];
}

const root = mkdtempSync(join(tmpdir(), "agents-smoke-"));
const agentsDir = join(root, "agents");
const configDir = join(root, "config");
mkdirSync(agentsDir, { recursive: true });
mkdirSync(configDir, { recursive: true });

const makeAgent = (name: string, soul = `# ${name}`) => {
	mkdirSync(join(agentsDir, name), { recursive: true });
	writeFileSync(join(agentsDir, name, "SOUL.md"), soul);
};
makeAgent("coder");
makeAgent("reviewer");
writeFileSync(join(agentsDir, "TEAM.md"), "## Equipe\nCompartilhado.");
writeFileSync(join(agentsDir, "solto.md"), "não é agente");
mkdirSync(join(agentsDir, "vazio"), { recursive: true });
mkdirSync(join(agentsDir, "nome inválido"), { recursive: true });

process.env.AGENTS_DIR = agentsDir;

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
	console.log(`${ok ? "ok     " : "FALHOU "} ${name}${ok || !detail ? "" : ` — ${detail}`}`);
	if (!ok) failures += 1;
};
const logs: string[] = [];
const log = (line: string) => logs.push(line);
const catchBoot = async (run: () => unknown | Promise<unknown>): Promise<string> => {
	try {
		await run();
		return "";
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
};

const { discoverAgents, loadAgentsFile, loadAgent, resolveAgentSettings } = await import("../config.ts");
const { effectiveServers, loadAgentMcpBindings, loadMcpConfig } = await import("../config/mcp.ts");
const { selectTools } = await import("../tools.ts");

// 1. Discovery.
const names = discoverAgents(log);
check("descoberta: só pastas com SOUL.md, ordenadas", JSON.stringify(names) === '["coder","reviewer"]', JSON.stringify(names));
check("descoberta: pasta sem SOUL.md e nome inválido são ignorados com log", logs.some((l) => l.includes("vazio")) && logs.some((l) => l.includes("nome inválido")), logs.join(" | "));
const emptyDir = mkdtempSync(join(tmpdir(), "agents-smoke-empty-"));
process.env.AGENTS_DIR = emptyDir;
const emptyError = await catchBoot(() => discoverAgents(log));
check("descoberta: diretório vazio falha com instrução de setup", emptyError.includes("SOUL.md"), emptyError);
process.env.AGENTS_DIR = agentsDir;

// 2. No config file: defaults.
process.env.AGENTS_CONFIG = join(configDir, "nao-existe.json");
const emptyFile = loadAgentsFile(log);
check("config ausente: sem erro, defaults", Object.keys(emptyFile.agents).length === 0 && emptyFile.defaults.tools.include[0] === "*");
process.env.DEFAULT_MODEL = "ollama-cloud/glm-test";
const defaultsAgent = resolveAgentSettings("coder", emptyFile, log);
check("default: modelo vem de DEFAULT_MODEL", defaultsAgent.model === "ollama-cloud/glm-test");
check("default: maxTurns/contextMaxTokens internos", defaultsAgent.maxTurns === 100 && defaultsAgent.contextMaxTokens === 64_000);

// 3. Full config with precedence.
process.env.AGENT_MODEL_CODER = "ollama-cloud/do-not-use";
process.env.MAX_TURNS_CODER = "77";
const configFile = join(configDir, "agents.json");
writeFileSync(
	configFile,
	JSON.stringify({
		defaults: { thinking: "medium", maxTurns: 90, contextMaxTokens: 32_000, tools: { include: ["*"], exclude: ["forget"] } },
		agents: {
			coder: {
				description: "Implementa código",
				model: "ollama-cloud/glm-5.3",
				maxTurns: 55,
				tools: ["read", "write", "bash", "recall", "remember", "forget"],
				guard: { enabled: true, readOnly: ["./refs"] },
				mcps: { mail: { token: "env:AGENTS_SMOKE_TOKEN", include: ["send_message"] } },
			},
			reviewer: {
				model: "env:AGENTS_SMOKE_MODEL",
				tools: { include: ["read", "fetch_url"], exclude: ["bash"] },
				mcps: { noneServer: { url: "http://127.0.0.1:9/mcp", auth: "none" } },
			},
		},
	}),
);
process.env.AGENTS_SMOKE_TOKEN = "tok-123";
process.env.AGENTS_SMOKE_MODEL = "ollama-cloud/kimi-k3";
process.env.AGENTS_CONFIG = configFile;

const file = loadAgentsFile(log);
const coder = resolveAgentSettings("coder", file, log);
const reviewer = resolveAgentSettings("reviewer", file, log);
check("precedência: modelo do agente vence o env", coder.model === "ollama-cloud/glm-5.3" && reviewer.model === "ollama-cloud/kimi-k3");
check("precedência: maxTurns agente > env > default", coder.maxTurns === 55 && reviewer.maxTurns === 90);
check("precedência: contextMaxTokens do default", coder.contextMaxTokens === 32_000 && reviewer.contextMaxTokens === 32_000);
check("guard: YAML vira política", coder.guard.enabled === true && JSON.stringify(coder.guard.readOnly) === '["./refs"]');
check("guard: agente sem guard fica sem guard", reviewer.guard.enabled === false);
check("binding: token env:VAR resolvido", coder.mcps.mail?.token === "tok-123");
check("binding: auth none inline sem token", reviewer.mcps.noneServer?.auth === "none" && reviewer.mcps.noneServer?.token === undefined);

const coderConfig = loadAgent("coder", file, log);
check("instruções: SOUL + TEAM.md, com cabeçalho", coderConfig.instructions.includes("# coder") && coderConfig.instructions.includes("## TEAM.md") && coderConfig.instructions.includes("Compartilhado"));

// 4. Tool selection: unknown literal errors, unmatched glob warns, exclude wins, memory vanishes without DB.
const badConfig = join(configDir, "agents-bad.json");
writeFileSync(badConfig, JSON.stringify({ agents: { coder: { model: "ollama-cloud/glm-5.3", tools: ["web_fetc"] } } }));
process.env.AGENTS_CONFIG = badConfig;
const badFile = loadAgentsFile(log);

process.env.AGENTS_CONFIG = configFile;
const fakeTool = (name: string) => ({ name }) as never;
const available = new Map([["read", fakeTool("read")], ["write", fakeTool("write")], ["bash", fakeTool("bash")]]);
const globWarnLogs: string[] = [];
selectTools({ include: ["*"], exclude: ["zz_*"] }, available, { agent: "coder", memoryEnabled: true, log: (l) => globWarnLogs.push(l) });
check("selectTools: glob sem match avisa", globWarnLogs.some((l) => l.includes("zz_*")), globWarnLogs.join(" | "));
const unknownError = await catchBoot(() => selectTools({ include: ["nao_existe"], exclude: [] }, available, { agent: "coder", memoryEnabled: true }));
check("selectTools: literal desconhecida erro", unknownError.includes("nao_existe"), unknownError);
const badSettings = loadAgent("coder", badFile, log);
const badToolError = await catchBoot(() => selectTools(badSettings.tools, available, { agent: "coder", memoryEnabled: true }));
check("tool literal desconhecida: erro no boot", badToolError.includes("web_fetc"), badToolError);
const excludeWins = selectTools({ include: ["*"], exclude: ["bash"] }, available, { agent: "coder", memoryEnabled: true });
check("selectTools: exclude vence include", excludeWins.length === 2 && !excludeWins.some((t) => t.name === "bash"));
const memoryLogs: string[] = [];
const memoryOff = selectTools({ include: ["recall", "read"], exclude: [] }, new Map([["recall", fakeTool("recall")], ["read", fakeTool("read")]]), { agent: "coder", memoryEnabled: false, log: (l) => memoryLogs.push(l) });
check("selectTools: memória some sem DATABASE_URL, com aviso", memoryOff.map((t) => t.name).join(",") === "read" && memoryLogs.some((l) => l.includes("recall")));

// 5. MCP: bindings, effective servers, inline, missing url.
const mcpLogs: string[] = [];
process.env.MCP_CONFIG = join(configDir, "mcp.json");
writeFileSync(process.env.MCP_CONFIG, JSON.stringify({ servers: { mail: { url: "http://127.0.0.1:8000/mcp", prefix: "mail" } } }));
const catalog = loadMcpConfig((l) => mcpLogs.push(l));
const bindings = loadAgentMcpBindings(catalog.servers, file, ["coder", "reviewer"], (l) => mcpLogs.push(l));
check("bindings: agente com binding tem server", bindings.coder?.mail !== undefined && bindings.reviewer?.noneServer !== undefined);
const servers = effectiveServers(catalog.servers, bindings);
check(
	"effectiveServers: catálogo vinculado + inline",
	servers.length === 2 && servers.some((s) => s.name === "mail") && servers.some((s) => s.name === "noneServer"),
	JSON.stringify(servers.map((s) => s.name)),
);
const noUrl = join(configDir, "agents-nourl.json");
writeFileSync(noUrl, JSON.stringify({ agents: { coder: { mcps: { ausente: { token: "x" } } } } }));
process.env.AGENTS_CONFIG = noUrl;
const noUrlError = await catchBoot(() => loadAgentMcpBindings(catalog.servers, loadAgentsFile(log), ["coder"], log));
check("binding para server fora do catálogo e sem url: erro", noUrlError.includes("ausente") && noUrlError.includes("url"), noUrlError);
process.env.AGENTS_CONFIG = configFile;

// 6. `${VAR}` secrets resolve and never echo.
const secretConfig = join(configDir, "agents-secret.json");
writeFileSync(secretConfig, JSON.stringify({ agents: { reviewer: { discordToken: "${AGENTS_SMOKE_SECRET}" } } }));
process.env.AGENTS_SMOKE_SECRET = "segredo-abc";
process.env.AGENTS_CONFIG = secretConfig;
const secretFile = loadAgentsFile(log);
const secretToken = resolveAgentSettings("reviewer", secretFile, log).token;
check("discordToken ${VAR} resolvido", secretToken === "segredo-abc", String(secretToken));
check("segredo nunca logado", !logs.join("\n").includes("segredo-abc"), logs.join(" | "));

console.log(`\n${failures === 0 ? "tudo ok" : `${failures} falha(s)`}`);
rmSync(root, { recursive: true, force: true });
rmSync(emptyDir, { recursive: true, force: true });
process.exit(failures === 0 ? 0 : 1);
