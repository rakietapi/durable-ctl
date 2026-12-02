import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Project root, independent of the current working directory. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
