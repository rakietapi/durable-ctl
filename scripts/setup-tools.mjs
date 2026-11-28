// npm run setup:tools — creates tools/python (venv) with tools/requirements.txt. Idempotent; safe to rerun on the VPS.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const venv = join(root, "tools", "python");
const win = process.platform === "win32";
const python = process.env.PYTHON ?? (win ? "python" : "python3");
const run = (cmd, args) => execFileSync(cmd, args, { stdio: "inherit", cwd: root });

if (!existsSync(venv)) run(python, ["-m", "venv", venv]);
const vpy = join(venv, win ? "Scripts/python.exe" : "bin/python");
run(vpy, ["-m", "pip", "install", "-q", "--disable-pip-version-check", "-U", "-r", join(root, "tools", "requirements.txt")]);
run(vpy, ["-c", "import pandas, openpyxl, xlsxwriter, docx, pypdf, matplotlib, markdown; print('tools/python ok')"]);
if (!win) for (const f of readdirSync(join(root, "tools", "bin"))) chmodSync(join(root, "tools", "bin", f), 0o755);
console.log("Também necessário para PDF: Chrome/Chromium (no Linux: apt install chromium) ou CHROME=<caminho>.");
