/**
 * Capture one source page's simplified sections to a JSON fixture.
 *
 * The mapper is the slowest thing in this project to iterate on, because every
 * change otherwise means relaunching Chromium against a live site. This writes
 * the one input `mapSectionsHybrid` needs — the captured sections — so the
 * translation table can be worked on against a real page in milliseconds.
 *
 *   node tools/capture-fixture.ts <url> <slug> <outDir>
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { openCaptureSession } from "../server/clone/capture.ts";
import type { JobLogger } from "../server/lib/jobs.ts";

const logger: JobLogger = {
  jobId: "fixture",
  log: (message) => console.log(message),
  step: (message) => console.log(`» ${message}`),
  success: (message) => console.log(`✓ ${message}`),
  warn: (message) => console.log(`! ${message}`),
  command: (message) => console.log(`$ ${message}`),
};

const [url, slug, outDir] = process.argv.slice(2);
if (!url || !slug || !outDir) {
  throw new Error("usage: node tools/capture-fixture.ts <url> <slug> <outDir>");
}

await mkdir(outDir, { recursive: true });
const session = await openCaptureSession({ screenshotDir: outDir }, logger);
try {
  const page = await session.capture(url, slug);
  await writeFile(
    path.join(outDir, `${slug}.sections.json`),
    JSON.stringify({ url: page.url, sections: page.sections, stats: page.stats }, null, 1),
  );
  console.log(`${page.sections.length} section(s) → ${path.join(outDir, `${slug}.sections.json`)}`);
} finally {
  await session.close();
}
