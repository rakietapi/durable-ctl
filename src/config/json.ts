// Helpers shared by the config loaders (`config/agents.local.json`, `config/mcp.local.json`).
//
// This module knows nothing about agents or MCP: it only parses, validates and resolves values. Both loaders import
// it, so it must not import them (no cycles).
import { existsSync, readFileSync } from "node:fs";

/** Reads a JSON file. Missing file → `undefined` (the caller decides what that means); broken file → hard error. */
export function readJsonFile(path: string): unknown {
	if (!existsSync(path)) return undefined;
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		throw new Error(`arquivo ${path} ilegível: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!text.trim()) return undefined;
	try {
		return JSON.parse(text);
	} catch (error) {
		throw new Error(`JSON inválido em ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * Resolves a secret written as `env:VAR`, `${VAR}` or as a literal.
 * The resolved value is NEVER echoed in an error: only whether it resolved.
 */
export function resolveSecret(raw: unknown, where: string): string | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "string") throw new Error(`${where} deve ser string`);
	const text = raw.trim();
	if (!text) return undefined;
	const name = text.startsWith("env:") ? text.slice(4).trim() : /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(text)?.[1];
	if (!name) return text;
	const value = process.env[name]?.trim();
	return value ? value : undefined;
}

export function stringList(value: unknown, where: string): string[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
		throw new Error(`${where} deve ser uma lista de strings`);
	return (value as string[]).map((item) => item.trim()).filter(Boolean);
}

export function positiveInt(value: unknown, where: string, fallback: number): number {
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error(`${where} deve ser um número > 0`);
	return Math.round(value);
}

export function optionalString(value: unknown, where: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new Error(`${where} deve ser string`);
	const text = value.trim();
	return text ? text : undefined;
}

export function objectOf(value: unknown, where: string): Record<string, unknown> {
	if (value === undefined || value === null) return {};
	if (typeof value !== "object" || Array.isArray(value)) throw new Error(`${where} deve ser um objeto`);
	return value as Record<string, unknown>;
}

/** `*` and `?` globs; everything else is literal. */
export function glob(pattern: string): RegExp {
	const body = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
	return new RegExp(`^${body}$`);
}

export function matchesAny(name: string, patterns: readonly string[]): boolean {
	return patterns.some((pattern) => glob(pattern).test(name));
}

export function isGlob(pattern: string): boolean {
	return /[*?]/.test(pattern);
}

/** Which tools an agent gets. `include: ["*"]` = all; `include: []` = none. `exclude` always wins. */
export type ToolSelection = { include: string[]; exclude: string[] };

export const ALL_TOOLS: ToolSelection = { include: ["*"], exclude: [] };

/**
 * `tools` accepts a plain list (same as `include`) or `{ include, exclude }`.
 * An absent `include` means "all"; an empty list means "none".
 */
export function parseToolSelection(value: unknown, where: string, fallback: ToolSelection): ToolSelection {
	if (value === undefined || value === null) return { include: [...fallback.include], exclude: [...fallback.exclude] };
	if (Array.isArray(value)) return { include: stringList(value, where), exclude: [] };
	if (typeof value !== "object") throw new Error(`${where} deve ser uma lista ou { include, exclude }`);
	const entry = value as Record<string, unknown>;
	const include = entry.include === undefined ? [...fallback.include] : stringList(entry.include, `${where}.include`);
	const exclude = entry.exclude === undefined ? [...fallback.exclude] : stringList(entry.exclude, `${where}.exclude`);
	return { include, exclude };
}
