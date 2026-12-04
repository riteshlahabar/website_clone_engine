/**
 * Print what the translation table makes of a captured page.
 *
 * Pairs with `capture-fixture.ts`: that writes the sections once, this replays
 * them through the mapper as often as you like. Shows the widget tree, the
 * classes each element carries and everything the mapper could not express —
 * which is the whole input to the native/markup decision.
 *
 *   node tools/map-report.ts <fixture.sections.json> [mode] [--tree]
 */
import { readFile } from "node:fs/promises";
import { mapSectionsHybrid } from "../server/clone/hybrid.ts";
import type { CapturedSection } from "../server/clone/capture.ts";
import type { ElementorNode } from "../server/elementor/compose.ts";

const [file, mode = "editable", ...flags] = process.argv.slice(2);
if (!file) throw new Error("usage: node tools/map-report.ts <fixture.sections.json> [mode] [--tree]");

const fixture = JSON.parse(await readFile(file, "utf8")) as { sections: CapturedSection[] };
const result = mapSectionsHybrid(fixture.sections, {
  mode: mode as "exact" | "auto" | "editable",
  threshold: 0.25,
});

function label(node: ElementorNode): string {
  const classes = (node.settings._css_classes ?? node.settings.css_classes ?? "") as string;
  const kind = node.elType === "widget" ? `widget:${node.widgetType}` : "container";
  const text =
    (node.settings.title as string) ??
    (node.settings.text as string) ??
    (node.settings.editor as string) ??
    ((node.settings.image as { url?: string } | undefined)?.url) ??
    (Array.isArray(node.settings.icon_list)
      ? `[${(node.settings.icon_list as Array<{ text: string }>).map((i) => i.text).join(" | ")}]`
      : undefined) ??
    (node.settings.html as string) ??
    "";
  return `${kind}${classes ? ` .${classes.split(/\s+/).join(".")}` : ""}${
    text ? `  ${JSON.stringify(String(text).replace(/\s+/g, " ").slice(0, 70))}` : ""
  }`;
}

function walk(node: ElementorNode, depth: number): void {
  console.log(`${"  ".repeat(depth)}${label(node)}`);
  for (const child of node.elements) walk(child, depth + 1);
}

const counts = new Map<string, number>();
function tally(node: ElementorNode): void {
  if (node.elType === "widget") {
    const key = node.widgetType ?? "?";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const child of node.elements) tally(child);
}
for (const node of result.elements) tally(node);

console.log(`mode=${mode}  sections=${result.decisions.length}`);
for (const decision of result.decisions) {
  console.log(
    `  ${decision.mode.padEnd(6)} ${decision.tag.padEnd(8)} widgets=${String(decision.widgets).padStart(3)} ` +
      `unmapped=${String(decision.unmapped).padStart(2)} score=${decision.score.toFixed(2)}` +
      `${decision.reason ? `  (${decision.reason})` : ""}`,
  );
}
console.log("widgets:", [...counts].map(([k, v]) => `${k}=${v}`).join(" "));

if (flags.includes("--tree")) {
  console.log("\n--- tree ---");
  for (const node of result.elements) walk(node, 0);
}
