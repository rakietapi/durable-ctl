// Fictitious identity for smoke tests: never a real person or Discord account.
export const TEST_PERSON = { name: "Alice", display: "alice", username: "alice_dev", id: "100000000000000001" };
export const TEST_HEADER = `[Discord] ${TEST_PERSON.name}, pela conta ${TEST_PERSON.display} (@${TEST_PERSON.username}, id ${TEST_PERSON.id}):`;

import { discoverAgents } from "../config.ts";

/** The agents the smokes see, in discovery order (deterministic folder sort). */
export function agentNames(): string[] {
	return discoverAgents(() => {});
}

/**
 * Sets a per-agent env var (`<VAR>_<FIRST_AGENT>`) for the first discovered agent, before `openTeam`.
 * Smokes that need a knob per agent use this instead of hardcoding a name.
 */
export function firstAgentEnv(varName: string, value: string): string {
	const first = agentNames()[0]!;
	process.env[`${varName}_${first.toUpperCase()}`] = value;
	return first;
}
