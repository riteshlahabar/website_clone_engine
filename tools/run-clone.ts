/**
 * Run one clone from a JSON spec, logging to the console.
 *
 * The UI is the product's only interface, and that stays true — this exists so
 * a change to the translation table can be measured against a real site
 * without a browser in the loop, which is the check CLAUDE.md's third rule
 * asks for. It calls the same `runClone` the HTTP route calls.
 *
 *   node tools/run-clone.ts <spec.json>
 */
import { readFile } from "node:fs/promises";
import { runClone } from "../server/clone/pipeline.ts";
import { parseCloneSpec } from "../server/shared/clone.ts";
import type { JobLogger } from "../server/lib/jobs.ts";

const logger: JobLogger = {
  jobId: "local",
  log: (message) => console.log(message),
  step: (message) => console.log(`\n» ${message}`),
  success: (message) => console.log(`✓ ${message}`),
  warn: (message) => console.log(`! ${message}`),
  command: (message) => console.log(`$ ${message}`),
};

const file = process.argv[2];
if (!file) throw new Error("usage: node tools/run-clone.ts <spec.json>");

const parsed = parseCloneSpec(JSON.parse(await readFile(file, "utf8")));
if (!parsed.ok) throw new Error(`Invalid spec:\n  ${parsed.errors.join("\n  ")}`);

const result = await runClone(parsed.spec, logger);
console.log(`\n${JSON.stringify(result, null, 1)}`);
