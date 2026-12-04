/**
 * Inline markup, and the lists built out of it.
 *
 * The translation table used to read an element's *own* text nodes and stop
 * there, so every marked-up phrase lost whatever was marked up:
 * `<h1>Rasgulla <em>Makhana (5HP)</em></h1>` became a heading reading
 * "Rasgulla" and the `<em>` was never visited, because a widget had already
 * been emitted for the `<h1>`. `extract.ts` now records such an element's
 * inner HTML as `richText`; this module turns it into something a widget can
 * hold.
 *
 * The guiding idea is that a phrase built only from inline tags is the one
 * case where the markup path and the native path are the same thing. A text
 * widget holding `<div class="mk-kicker"><span></span> Packaging</div>` is
 * pixel-identical to the source — the source's own stylesheet paints it,
 * child combinators and all — *and* it is one thing the user clicks and
 * retypes. Nothing is approximated, so nothing can drift.
 */
import * as cheerio from "cheerio";
import { publishableClasses } from "./css.ts";
import type { SimpleNode } from "./simplify.ts";

/** Attributes that make markup behave rather than read. */
const EVENT_ATTRIBUTE = /\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi;

/** A `javascript:` href is an event handler with a click in front of it. */
const JAVASCRIPT_HREF = /(\shref\s*=\s*)(["'])\s*javascript:[^"']*\2/gi;

/** Schemes a cloned link may use. Everything else becomes "#". */
const SAFE_SCHEME = /^(https?:|mailto:|tel:|#|\/|\.)/i;

/**
 * A link target that is safe to publish.
 *
 * A `javascript:` or `data:` href is script with a click in front of it, and
 * a cloned page is markup from somewhere else — the same reasoning
 * `sanitizeHtml` applies to a whole band, applied to one anchor.
 */
export function safeHref(url: string | undefined): string {
  if (!url) return "#";
  return SAFE_SCHEME.test(url.trim()) ? url : "#";
}

/**
 * Tags that are invalid outside a particular parent.
 *
 * A widget holding a bare `<li>` is malformed markup: the browser hoists it
 * out and the item loses its styling. These keep their contents and lose
 * their tag, except where the list builder below emits the parent too.
 */
const NEEDS_PARENT = new Set([
  "li", "dt", "dd", "td", "th", "tr", "thead", "tbody", "tfoot",
  "caption", "col", "colgroup", "option", "optgroup",
]);

/**
 * Make captured inline markup safe to publish.
 *
 * The tag set was already restricted when the markup was captured, so what is
 * left is attributes: an inline handler would run in the clone against a DOM
 * that no longer matches, and a `javascript:` href is the same problem with a
 * click in front of it. Same reasoning as `sanitizeHtml` in hybrid.ts, at
 * phrase scale.
 */
export function sanitizeInline(html: string): string {
  return html.replace(EVENT_ATTRIBUTE, "").replace(JAVASCRIPT_HREF, '$1$2#$2');
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function escapeText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The opening tag for a node, carrying the attributes the source gave it. */
function openTag(node: SimpleNode): string {
  const attributes: string[] = [];
  const classes = publishableClasses(node.classes);
  if (classes) attributes.push(` class="${escapeAttribute(classes)}"`);
  if (node.tag === "a" && node.href) {
    attributes.push(` href="${escapeAttribute(safeHref(node.href))}"`);
  }
  return `<${node.tag}${attributes.join("")}>`;
}

/**
 * One node's content as inline HTML, or undefined if it has none.
 *
 * `text` is the fallback for a plain leaf, so callers ask this one question
 * instead of branching on which of the two fields the capture happened to set.
 */
export function innerHtmlOf(node: SimpleNode): string | undefined {
  if (node.richText) return sanitizeInline(node.richText);
  const text = node.text?.trim();
  if (!text) return undefined;
  return escapeText(text);
}

/**
 * A node reproduced whole: its own tag and classes around its content.
 *
 * Keeping the tag is the point. A source rule like `.mk-kicker > span` is a
 * *child* combinator, so dropping the `<div class="mk-kicker">` and handing
 * the class to Elementor's widget wrapper instead leaves it matching nothing —
 * on the test site that rule draws the gold dash in front of every section
 * kicker, on all nine pages.
 */
export function elementHtmlOf(node: SimpleNode): string | undefined {
  const inner = innerHtmlOf(node);
  if (inner === undefined) return undefined;
  // Its real tag would be hoisted out of the widget by the parser, so it gets
  // the one tag that is always valid here instead.
  if (NEEDS_PARENT.has(node.tag)) return `<p>${inner}</p>`;
  return `${openTag(node)}${inner}</${node.tag}>`;
}

/** Elementor stores an icon as a library name and a CSS class pair. */
export type ElementorIcon = { value: string; library: string };

export type IconListItem = {
  /** Inline HTML: Elementor runs `wp_kses_post` over `icon_list[].text`. */
  text: string;
  icon?: ElementorIcon;
};

export type IconList = {
  items: IconListItem[];
  /** The source's own marker size, so the glyph lands where the badge expects. */
  iconSize?: number;
};

/**
 * Glyphs a hand-written list uses as its marker, and the Font Awesome icon
 * that stands in for each.
 *
 * Elementor ships Font Awesome Free 5.15.3, so these are FA5 names —
 * `fa-times`, not FA6's `fa-xmark`. A glyph that is not here keeps its own
 * markup inside the item's text, which costs nothing but a tidier panel.
 */
const GLYPH_ICONS: Array<{ glyphs: string[]; icon: ElementorIcon }> = [
  { glyphs: ["✓", "✔", "☑", "✅"], icon: { value: "fas fa-check", library: "fa-solid" } },
  { glyphs: ["✕", "✖", "✗", "✘", "×", "❌"], icon: { value: "fas fa-times", library: "fa-solid" } },
  { glyphs: ["→", "➔", "➜", "⟶", "»", "›"], icon: { value: "fas fa-arrow-right", library: "fa-solid" } },
  { glyphs: ["★", "☆", "⭐"], icon: { value: "fas fa-star", library: "fa-solid" } },
  { glyphs: ["•", "●", "◦", "∙"], icon: { value: "fas fa-circle", library: "fa-solid" } },
  { glyphs: ["+", "＋"], icon: { value: "fas fa-plus", library: "fa-solid" } },
  { glyphs: ["−", "–", "—"], icon: { value: "fas fa-minus", library: "fa-solid" } },
];

function iconForGlyph(glyph: string): ElementorIcon | undefined {
  const trimmed = glyph.trim();
  if (!trimmed) return undefined;
  return GLYPH_ICONS.find((entry) => entry.glyphs.includes(trimmed))?.icon;
}

/** Tags a list item uses to hold its marker. */
const MARKER_TAGS = new Set(["span", "b", "i", "em", "strong"]);

/**
 * Split a list item into its marker and the rest of its text.
 *
 * The shape this recognises — `<li><span>✓</span> Some label</li>` — is how a
 * hand-written site draws a tick list, and it is the only one worth
 * recognising: a leading element holding a single glyph, then the label.
 */
function splitMarker(html: string): { icon?: ElementorIcon; text: string } {
  const $ = cheerio.load(html, null, false);
  const contents = $.root().contents();
  const first = contents.first();
  if (first.length === 0) return { text: html };

  const element = first.get(0) as { type?: string; tagName?: string } | undefined;
  if (!element || element.type !== "tag") return { text: html };
  if (!MARKER_TAGS.has(element.tagName ?? "")) return { text: html };
  if (first.children().length > 0) return { text: html };

  const icon = iconForGlyph(first.text());
  if (!icon) return { text: html };
  first.remove();
  return { icon, text: ($.root().html() ?? "").trim() };
}

function px(value: string | undefined): number {
  const parsed = parseFloat(value ?? "");
  return Number.isFinite(parsed) ? Math.round(parsed) : 0;
}

/** Every item is inline text — no nested block, no image, no SVG icon. */
function itemsAreInline(children: SimpleNode[]): boolean {
  if (children.length === 0) return false;
  if (!children.every((child) => child.tag === "li")) return false;
  if (children.some((child) => child.svg || child.src)) return false;
  return !children.some((child) => child.children.length > 0 && !child.richText);
}

/**
 * A `<ul>`/`<ol>` as Elementor's Icon List, or null if it is not one.
 *
 * Null is not a failure — the caller falls back to a text widget holding the
 * list markup verbatim, which edits perfectly well in the WYSIWYG. This path
 * exists for the better case: a repeater, where items are added, reordered and
 * deleted from the panel the way a list in Elementor is meant to behave.
 */
export function asIconList(node: SimpleNode): IconList | null {
  if (node.tag !== "ul" && node.tag !== "ol") return null;
  const children = node.children as SimpleNode[];
  // One item is a sentence, not a list; a repeater would only get in the way.
  if (children.length < 2) return null;
  if (!itemsAreInline(children)) return null;

  const parts: Array<{ icon?: ElementorIcon; text: string }> = [];
  for (const child of children) {
    const html = innerHtmlOf(child);
    if (html === undefined) return null;
    const part = splitMarker(html);
    if (part.text.length === 0) return null;
    parts.push(part);
  }

  // All or nothing: half a list with icons and half without reads as a bug,
  // and any marker left unrecognised is still there in that item's own text.
  const iconised = parts.every((part) => part.icon !== undefined);

  const iconSize = children
    .map((child) => px((child.children[0] as SimpleNode | undefined)?.styles["font-size"]))
    .find((size) => size > 0);

  return {
    items: parts.map((part) => ({
      text: part.text,
      ...(iconised && part.icon ? { icon: part.icon } : {}),
    })),
    ...(iconised && iconSize ? { iconSize } : {}),
  };
}

/**
 * A whole list reproduced as markup: `<ul class="…"><li class="…">…</li></ul>`.
 *
 * The fallback for every list the repeater cannot hold. Returns undefined when
 * an item carries something that is not inline, because then the list is
 * layout rather than text and the container path should have it.
 */
export function listHtmlOf(node: SimpleNode): string | undefined {
  if (node.tag !== "ul" && node.tag !== "ol") return undefined;
  const children = node.children as SimpleNode[];
  if (!itemsAreInline(children)) return undefined;

  const items: string[] = [];
  for (const child of children) {
    const inner = innerHtmlOf(child);
    if (inner === undefined) return undefined;
    const kept = publishableClasses(child.classes);
    const classes = kept ? ` class="${escapeAttribute(kept)}"` : "";
    items.push(`<li${classes}>${inner}</li>`);
  }
  return `${openTag(node)}${items.join("")}</${node.tag}>`;
}
