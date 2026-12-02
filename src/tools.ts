// Which native tools an agent gets. The selection comes from the agent config (`tools.include` / `tools.exclude`).
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { MEMORY_TOOL_NAMES } from "./config/agents.ts";
import { type ToolSelection, glob, isGlob } from "./config/json.ts";

/**
 * Expands the selection against the available tools.
 * - `include: []` = no tools; an absent include = all (`*`).
 * - `exclude` always wins.
 * - An unknown literal name is a boot error (typo); a glob that matches nothing is a warning.
 * - Memory tools disappear without a database (warning, not an error).
 */
export function selectTools(
	selection: ToolSelection,
	available: ReadonlyMap<string, ToolRegistration>,
	options: { agent: string; memoryEnabled: boolean; log?: (line: string) => void },
): ToolRegistration[] {
	const log = options.log ?? (() => {});
	const where = `agente "${options.agent}": tools`;
	const included = new Set<string>();
	for (const pattern of selection.include) {
		if (isGlob(pattern)) {
			const hits = [...available.keys()].filter((name) => glob(pattern).test(name));
			if (hits.length === 0) log(`[tools] ${options.agent}: include "${pattern}" não casou com nenhuma tool`);
			for (const name of hits) included.add(name);
			continue;
		}
		if (!available.has(pattern)) throw new Error(`${where}.include contém "${pattern}" (não existe)`);
		included.add(pattern);
	}
	const excluded = new Set<string>();
	for (const pattern of selection.exclude) {
		if (isGlob(pattern)) {
			const hits = [...available.keys()].filter((name) => glob(pattern).test(name));
			if (hits.length === 0) log(`[tools] ${options.agent}: exclude "${pattern}" não casou com nenhuma tool`);
			for (const name of hits) excluded.add(name);
			continue;
		}
		if (!available.has(pattern)) throw new Error(`${where}.exclude contém "${pattern}" (não existe)`);
		excluded.add(pattern);
	}
	const memoryTools = new Set<string>(MEMORY_TOOL_NAMES);
	const chosen: ToolRegistration[] = [];
	for (const [name, tool] of available) {
		if (!included.has(name) || excluded.has(name)) continue;
		if (!options.memoryEnabled && memoryTools.has(name)) {
			log(`[tools] ${options.agent}: tool de memória "${name}" removida (sem DATABASE_URL)`);
			continue;
		}
		chosen.push(tool);
	}
	return chosen;
}
