// npm run service:install | service:remove | service:status [-- --system]
// Windows: tarefa agendada (scripts/install-service.ps1). Linux: systemd (scripts/install-service.sh).
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const [action = "status", ...extra] = process.argv.slice(2);
const dir = import.meta.dirname;
const win = process.platform === "win32";
const name = "durable-ctl";

const run = (cmd, args) => {
	const result = spawnSync(cmd, args, { stdio: "inherit" });
	process.exit(result.status ?? 1);
};
const ps = (command) => run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command]);

if (win) {
	const script = join(dir, "install-service.ps1");
	if (action === "install") {
		// Register, then start now (the trigger alone waits for the next logon).
		ps(`& '${script}'; if ($?) { Start-ScheduledTask -TaskName ${name}; 'Iniciada.' }`);
	} else if (action === "remove") {
		ps(`& '${script}' -Remove`);
	} else {
		ps(
			`$t = Get-ScheduledTask ${name} -ErrorAction SilentlyContinue; if (-not $t) { 'Tarefa ${name} não instalada.'; exit 1 }; ` +
				`$i = Get-ScheduledTaskInfo ${name}; ` +
				`"Tarefa ${name}: $($t.State) | última execução: $($i.LastRunTime) | resultado: $($i.LastTaskResult)"`,
		);
	}
} else {
	const script = join(dir, "install-service.sh");
	const system = extra.includes("--system");
	const ctl = system ? ["sudo", "systemctl"] : ["systemctl", "--user"];
	if (action === "install") {
		const r = spawnSync("bash", [script, ...extra], { stdio: "inherit" });
		if (r.status !== 0) process.exit(r.status ?? 1);
		run(ctl[0], [...ctl.slice(1), "restart", name]);
	} else if (action === "remove") {
		run("bash", [script, "--remove", ...extra]);
	} else {
		run(ctl[0], [...ctl.slice(1), "status", "--no-pager", name]);
	}
}
