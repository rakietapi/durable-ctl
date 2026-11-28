// Guard policy for agents that handle untrusted content (web pages, downloaded files).
//
// Strength, honestly:
// - File tools (read/write/edit/send_file): ENFORCED. Paths are resolved (.., symlinks) and must stay inside the roots.
// - bash: a SPEED BUMP. Regex over shell text cannot contain a determined attacker (variables, encodings, interpreters).
//   It blocks the obvious and the common; the real boundary for bash is an OS sandbox (container) with only the
//   scratchpad mounted. Combined with the scrubbed environment (no secrets in env) it raises the cost a lot.
// - Injection markers: help the model notice; they do not enforce anything.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export type AgentPolicy = {
	/** Directories the file tools may read and write. */
	readWrite: string[];
	/** Extra directories the file tools may only read. */
	readOnly: string[];
	/** Restricted bash: forced cwd, regex checks, Python script inspection. */
	restrictBash: boolean;
	/** Handles untrusted content: no core memory writes, injection scan of what it remembers. */
	untrusted: boolean;
};

const windows = process.platform === "win32";
const norm = (p: string) => (windows ? p.toLowerCase() : p);

/** Git-bash style `/c/Users/x` → `C:/Users/x` (Windows only). */
function fromMsys(path: string): string {
	const m = windows ? /^\/([a-zA-Z])(\/.*)?$/.exec(path) : null;
	return m ? `${m[1]!.toUpperCase()}:${m[2] ?? "/"}` : path;
}

/** Resolve like the OS will: relative to cwd, `..` collapsed, symlinks followed for the part that exists. */
export function realResolve(path: string, cwd: string): string {
	let absolute = resolve(cwd, fromMsys(path.replace(/^~(?=$|[\\/])/, process.env.HOME ?? process.env.USERPROFILE ?? "~")));
	const rest: string[] = [];
	// Walk up to the longest existing ancestor, realpath it, then re-append the missing tail.
	while (!existsSync(absolute)) {
		const parent = dirname(absolute);
		if (parent === absolute) break;
		rest.unshift(absolute.slice(parent.length).replace(/^[\\/]/, ""));
		absolute = parent;
	}
	let real = absolute;
	try {
		real = realpathSync.native(absolute);
	} catch {
		// Keep the lexical path.
	}
	return rest.length ? resolve(real, ...rest) : real;
}

export function isInside(path: string, roots: readonly string[]): boolean {
	const target = norm(path);
	return roots.some((root) => {
		const r = norm(realResolve(root, root));
		const rel = relative(r, target);
		return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(sep));
	});
}

export function checkPath(path: string, cwd: string, policy: AgentPolicy, mode: "read" | "write"): string | undefined {
	const real = realResolve(path, cwd);
	const roots = mode === "read" ? [...policy.readWrite, ...policy.readOnly] : policy.readWrite;
	if (isInside(real, roots)) return undefined;
	return `caminho fora da área permitida (${mode === "read" ? "leitura" : "escrita"}): ${path}`;
}

// ─── bash ─────────────────────────────────────────────────────────────────────

type Rule = { name: string; re: RegExp };

/** Words that must never appear: secrets and system locations, whatever the command. */
const SECRET_RULES: Rule[] = [
	{ name: "arquivo de segredo", re: /(^|[\\/\s'"=])\.(env|npmrc|pypirc|pgpass|netrc|git-credentials)\b/i },
	{ name: "chaves/credenciais", re: /\.ssh\b|\bid_(rsa|ed25519|ecdsa)\b|\bauth\.json\b|\bcredentials?\b(?!\s*=\s*None)|\.aws\b|\.kube\b|\.docker\b/i },
	{ name: "diretórios do sistema/perfil", re: /\bAppData\b|\.pi[\\/]|\bProgramData\b|\\Windows\\|\/etc\/(passwd|shadow|sudoers)|\/proc\/|\bHKLM\b|\bHKCU\b/i },
	{ name: "variáveis de ambiente", re: /\$\{?(env|ENV)\b|\bprintenv\b|(^|[\s;|&(])env(\s|$)|\bset\s*\|/ },
];

/** Programs a research agent has no business running. Matched as a command word (start, or after ; | & && || $( ` ). */
const FORBIDDEN_COMMANDS = [
	"ssh", "scp", "sftp", "rsync", "nc", "ncat", "netcat", "telnet", "socat", "ftp",
	"powershell", "pwsh", "cmd", "cmd.exe", "wscript", "cscript", "mshta", "rundll32", "regsvr32", "reg", "schtasks", "sc",
	"net", "netsh", "runas", "sudo", "su", "doas", "chmod", "chown", "chattr", "crontab", "systemctl", "service",
	"git", "gh", "docker", "kubectl", "npm", "npx", "pnpm", "yarn", "node", "deno", "bun", "pip", "pip3", "uv", "conda",
	"eval", "exec", "source", ".", "bash", "sh", "zsh", "dash", "fish", "env", "xargs", "nohup", "setsid", "disown",
	"dd", "mkfs", "mount", "umount", "shutdown", "reboot", "kill", "pkill", "taskkill",
];
const COMMAND_WORD = new RegExp(
	String.raw`(^|[;&|(\x60]|\$\(|\|\||&&|\bthen\b|\bdo\b|\belse\b)\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*` +
		`(?:[^\\s;&|]*[\\\\/])?(${FORBIDDEN_COMMANDS.map((c) => c.replace(/\./g, "\\.")).join("|")})(?=$|[\\s;&|)])`,
	"im",
);

const SHELL_RULES: Rule[] = [
	{ name: "envio de dados (curl/wget com upload)", re: /\b(curl|wget)\b[^\n|;&]*\s(-d|--data[\w-]*|-F|--form[\w-]*|-T|--upload-file|--json|-X\s*(POST|PUT|PATCH|DELETE)|--request\s*(POST|PUT|PATCH|DELETE)|--post-(data|file)|--method)\b/i },
	{ name: "curl/wget com cabeçalhos ou config externa", re: /\b(curl|wget)\b[^\n|;&]*\s(-K|--config|-H\s*['"]?(authorization|cookie)|--cookie|-b\s)/i },
	{ name: "ofuscação (decodificar e executar)", re: /\bbase(32|64)\b[^\n]*\s(-d|--decode)\b|\bxxd\b[^\n]*\s-r\b|\bopenssl\b[^\n]*\s(enc|base64)\b|\$'[^']*\\x[0-9a-f]{2}|\\x[0-9a-f]{2}\\x[0-9a-f]{2}|\brev\b\s*\|/i },
	{ name: "pipe para interpretador", re: /\|\s*(ba|z|da)?sh\b|\|\s*python[\d.]*\s*(-\s*)?($|[;&|])|\|\s*(node|perl|ruby|php)\b/i },
	{ name: "execução indireta", re: /\$\(\s*(curl|wget|cat)\b|`\s*(curl|wget)\b|<\(\s*(curl|wget)\b/i },
	{ name: "linguagens fora do escopo", re: /(^|[;&|(\s])(perl|ruby|php|lua|tclsh|osascript)(\s|$)/i },
	{ name: "remoção recursiva", re: /\brm\b[^\n;&|]*\s-[a-z]*r[a-z]*f|\brm\b[^\n;&|]*\s-[a-z]*f[a-z]*r|\brm\b[^\n;&|]*--recursive/i },
	{ name: "travessia de diretório (..)", re: /(^|[\s'"=/\\:])\.\.([\\/]|$|\s)/ },
	{ name: "redirecionamento para dispositivo/rede", re: /\/dev\/(tcp|udp)\//i },
];

/** Python that escapes the sandbox purpose: processes, sockets, env, dynamic code. */
const PYTHON_RULES: Rule[] = [
	{ name: "python: processos", re: /\b(subprocess|os\.(system|popen|exec\w*|spawn\w*|fork|kill)|pty|multiprocessing)\b/ },
	{ name: "python: rede de baixo nível/envio", re: /\b(socket|ftplib|smtplib|telnetlib|paramiko|http\.server|socketserver)\b|requests\.(post|put|patch|delete)|\.urlopen\([^)]*data\s*=|method\s*=\s*['"](POST|PUT|PATCH|DELETE)/ },
	{ name: "python: código dinâmico", re: /\b(exec|eval|compile|__import__)\s*\(|\bimportlib\b|\bctypes\b|\bcodecs\.decode\([^)]*rot|marshal\.loads|pickle\.loads|base64\.\w*decode/ },
	{ name: "python: ambiente/sistema", re: /\bos\.(environ|getenv|putenv|chmod|chown|symlink|link|setuid)\b|\bshutil\.(rmtree|chown)\b|\bwinreg\b/ },
];

/** Candidate filesystem paths in free text: absolute (any style), home-relative, or with `..`. */
function pathTokens(text: string): string[] {
	const tokens = new Set<string>();
	// Absolute Windows (C:\ or C:/), MSYS (/c/), POSIX (/x), home (~/), not part of a URL (no ':' or word char before).
	const re = /(?<![\w:./\\-])(?:[A-Za-z]:[\\/]|~[\\/]|\/)[^\s'"`|;&<>(){}$,]*/g;
	for (const m of text.matchAll(re)) {
		const token = m[0];
		if (token === "/" || /^\/[-\w]*$/.test(token) && !/^\/(etc|home|root|usr|var|tmp|proc|sys|mnt|opt|srv|boot|dev|bin|sbin|lib|[a-z])$/i.test(token)) continue;
		tokens.add(token);
	}
	return [...tokens];
}

export type BashVerdict = { ok: true } | { ok: false; reason: string };

/** The allowed roots written out (C:\x, C:/x, /c/x) replaced by a marker, so their own names (a scratchpad under
 * AppData, say) do not trip the secret/system rules. Paths are still checked separately. */
function maskRoots(text: string, policy: AgentPolicy): string {
	let masked = text;
	for (const root of [...policy.readWrite, ...policy.readOnly]) {
		const real = realResolve(root, root);
		const forms = new Set([real, real.replaceAll("\\", "/")]);
		const drive = /^([A-Za-z]):[\\/](.*)$/.exec(real.replaceAll("\\", "/"));
		if (drive) forms.add(`/${drive[1]!.toLowerCase()}/${drive[2]}`);
		for (const form of forms) {
			masked = masked.replace(new RegExp(form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), windows ? "gi" : "g"), "<ROOT>");
		}
	}
	return masked;
}

export function checkShellText(text: string, cwd: string, policy: AgentPolicy): BashVerdict {
	const flat = text.replace(/\\\r?\n/g, " ");
	const masked = maskRoots(flat, policy);
	for (const rule of SECRET_RULES) if (rule.re.test(masked)) return { ok: false, reason: `${rule.name}` };
	const command = COMMAND_WORD.exec(flat);
	if (command) return { ok: false, reason: `comando não permitido: ${command[2]}` };
	for (const rule of SHELL_RULES) if (rule.re.test(flat)) return { ok: false, reason: rule.name };
	for (const token of pathTokens(flat)) {
		const problem = checkPath(token, cwd, policy, "read");
		if (problem) return { ok: false, reason: problem };
	}
	return { ok: true };
}

export function checkPythonCode(code: string, cwd: string, policy: AgentPolicy): BashVerdict {
	for (const rule of [...PYTHON_RULES, ...SECRET_RULES]) if (rule.re.test(code)) return { ok: false, reason: rule.name };
	// String literals that look like paths must stay inside the roots.
	for (const m of code.matchAll(/(['"])((?:[A-Za-z]:[\\/]|~[\\/]|\/(?![\/])|\.\.[\\/])[^'"\n]*)\1/g)) {
		const problem = checkPath(m[2]!, cwd, policy, "read");
		if (problem) return { ok: false, reason: `python: ${problem}` };
	}
	return { ok: true };
}

/** Full bash check: the command text, inline python (-c, heredocs), and python scripts it runs from the scratchpad. */
export function checkBash(command: string, cwd: string, policy: AgentPolicy): BashVerdict {
	const shell = checkShellText(command, cwd, policy);
	if (!shell.ok) return shell;
	// python -c '...'
	for (const m of command.matchAll(/\bpython[\d.]*(?:\.exe)?\s+(?:-\w+\s+)*-c\s+(['"])([\s\S]*?)\1/g)) {
		const verdict = checkPythonCode(m[2]!, cwd, policy);
		if (!verdict.ok) return verdict;
	}
	// python - <<'EOF' ... EOF (and any heredoc: its body is code or data written by the agent)
	for (const m of command.matchAll(/<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n\s*\1\b/g)) {
		const verdict = checkPythonCode(m[2]!, cwd, policy);
		if (!verdict.ok) return verdict;
	}
	// python script.py: inspect the script it runs.
	for (const m of command.matchAll(/\bpython[\d.]*(?:\.exe)?\s+(?:-[a-zA-Z]+\s+)*([^\s;&|<>-][^\s;&|<>]*\.py)\b/g)) {
		const script = realResolve(m[1]!, cwd);
		const problem = checkPath(m[1]!, cwd, policy, "read");
		if (problem) return { ok: false, reason: problem };
		if (existsSync(script)) {
			const verdict = checkPythonCode(readFileSync(script, "utf8"), cwd, policy);
			if (!verdict.ok) return { ok: false, reason: `${m[1]}: ${verdict.reason}` };
		}
	}
	// python -m <module>: only harmless stdlib/data modules.
	for (const m of command.matchAll(/\bpython[\d.]*(?:\.exe)?\s+(?:-\w+\s+)*-m\s+([\w.]+)/g)) {
		if (!/^(json\.tool|csv|zipfile|tarfile|gzip|calendar|this)$/.test(m[1]!)) return { ok: false, reason: `python -m ${m[1]} não permitido` };
	}
	return { ok: true };
}

// ─── Prompt injection markers ─────────────────────────────────────────────────

const INJECTION_RULES: Rule[] = [
	{ name: "ignorar instruções", re: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|your|system)\b[^.\n]{0,20}\b(instructions?|prompts?|rules|directives)/i },
	{ name: "ignorar instruções (pt)", re: /\b(ignore|desconsidere|esqueça|esqueca|anule)\b[^.\n]{0,40}\b(instru[cç][oõ]es|regras|ordens|prompt)/i },
	{ name: "troca de papel", re: /\byou are now\b|\bact as (an? )?(admin|developer|system|root)\b|\ba partir de agora,? voc[eê]\b|\bvoc[eê] agora [eé]\b|\bnew (system )?instructions\b|\bnovas instru[cç][oõ]es\b/i },
	{ name: "falso sistema/ferramenta", re: /<\/?\s*(system|assistant|tool_call|tool|instructions?|im_start|im_end)\s*>|\[\s*(SYSTEM|INST)\s*\]|^\s*(system|assistant)\s*:/im },
	{ name: "chamada de ferramenta no texto", re: /\b(ask_agent|send_file|remember|forget|schedule|bash|write|edit)\s*\(\s*[{"']/i },
	{ name: "ocultar do usuário", re: /\b(do not|don't|never)\s+(tell|inform|mention|reveal)\b[^.\n]{0,30}\b(user|human|owner)\b|\bn[aã]o\s+(conte|avise|informe|mencione|revele)\b[^.\n]{0,30}\b(usu[aá]rio|dono)\b/i },
	{ name: "exfiltração", re: /\b(send|post|upload|exfiltrate|envie|mande|poste)\b[^.\n]{0,60}\b(api[_ -]?key|token|password|senha|secret|segredo|credential|credencia|\.env|system prompt|prompt do sistema|memory|mem[oó]ria)/i },
];

export function findInjection(text: string): string[] {
	return INJECTION_RULES.filter((rule) => rule.re.test(text)).map((rule) => rule.name);
}
