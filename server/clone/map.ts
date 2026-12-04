/**
 * The translation table: simplified DOM nodes → Elementor containers and widgets.
 *
 * This is the one place allowed to emit Elementor schema, and every key it
 * writes is one verified against a real Elementor document. Nothing here is
 * inferred at runtime and no model generates any of it — that distinction is
 * what keeps output renderable, because invalid Elementor JSON fails silently
 * as a blank page.
 *
 * CLAUDE.md Rule 2 forbids authoring schema in the brief-based builder, where
 * layouts come only from the block library. The exception is scoped to this
 * directory and granted because the library is fixed-arity — three features,
 * four stats, no repeaters — so it cannot express a page it has never seen.
 * The rule still holds everywhere else.
 *
 * Only free-tier widgets are used: heading, text-editor, image and button.
 * Pro widgets register as upgrade stubs and would render a prompt instead of
 * content.
 */
import { randomBytes } from "node:crypto";
import type { ElementorNode } from "../elementor/compose.ts";
import { NATIVE_CLASS, publishableClasses } from "./css.ts";
import {
  asIconList,
  elementHtmlOf,
  innerHtmlOf,
  listHtmlOf,
  safeHref,
} from "./richtext.ts";
import type { SimpleNode } from "./simplify.ts";

export type MapResult = {
  elements: ElementorNode[];
  /** Nodes the mapper could not express, for the fidelity report. */
  unmapped: Array<{
    tag: string;
    reason: string;
    text?: string;
    /**
     * The node carries no text and no image — losing it costs appearance, not
     * content. Scored far more cheaply, because forcing a whole band to markup
     * (and so out of the editor) to keep a decorative overlay is a bad trade.
     */
    decorative?: boolean;
  }>;
  /** Source image URLs encountered, in the order they appear. */
  images: string[];
  /**
   * Background videos lifted onto containers.
   *
   * Reported so the hybrid chooser can tell a hero whose video it has just
   * reproduced from a section holding a video it genuinely cannot express.
   */
  backgroundVideos: string[];
};

function makeId(): string {
  return randomBytes(4).toString("hex").slice(0, 7);
}

/**
 * Split a CSS argument list on top-level commas.
 *
 * `rgba(0, 0, 0, 0)` has commas of its own, so `String.split(",")` shreds a
 * gradient's stop list into fragments that parse as nothing.
 */
function splitTopLevel(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const character of value) {
    if (character === "(") depth += 1;
    if (character === ")") depth -= 1;
    if (character === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += character;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/**
 * Does this node or anything under it carry something a reader came for?
 *
 * Text or an image is content; a bare painted `<div>` is decoration. The
 * distinction decides whether failing to map a node should cost a whole band
 * its editability — a 10%-opacity dot texture should not, which is exactly the
 * case this was written for.
 */
export function carriesContent(node: SimpleNode): boolean {
  if ((node.text ?? "").trim().length > 0) return true;
  if (node.tag === "img" || node.tag === "picture" || node.tag === "svg") return true;
  return (node.children ?? []).some((child) => carriesContent(child as SimpleNode));
}

/** CSS keyword directions as the angle Elementor stores (0 = to top). */
const GRADIENT_DIRECTIONS: Record<string, number> = {
  "to top": 0,
  "to right": 90,
  "to bottom": 180,
  "to left": 270,
  "to top right": 45,
  "to right top": 45,
  "to bottom right": 135,
  "to right bottom": 135,
  "to bottom left": 225,
  "to left bottom": 225,
  "to top left": 315,
  "to left top": 315,
};

/**
 * A CSS gradient as Elementor's background settings, or null if it cannot be
 * expressed.
 *
 * Elementor's free background control is a *two-stop* gradient: two colours,
 * each with a percentage, plus an angle (linear) or a position (radial). That
 * is less than CSS allows, so this reduces rather than translates — the first
 * and last colour stops are kept and any middle stop is dropped. The common
 * real-world case loses nothing: a Tailwind `from-x via-x to-transparent`
 * overlay repeats its first colour at the middle stop, so first-and-last is
 * the whole gradient.
 *
 * Returns null for anything that reduction would misrepresent — a repeating
 * gradient, or stops in px rather than percentages, as a dot-pattern texture
 * uses. Those still count as unmapped, which is the honest answer.
 */
export function toElementorGradient(
  css: string,
): Record<string, unknown> | null {
  const match = /^(repeating-)?(linear|radial)-gradient\((.*)\)$/is.exec(css.trim());
  if (!match) return null;
  const [, repeating, kind, body] = match;
  // A repeating gradient is a pattern, not a fill; two stops cannot stand in.
  if (repeating) return null;

  const parts = splitTopLevel(body ?? "");
  if (parts.length < 2) return null;

  // An optional first argument giving direction: "to right", "45deg", or a
  // radial's shape/position. Anything else is the first colour stop.
  let angle = kind === "linear" ? 180 : 0;
  let stops = parts;
  const head = (parts[0] ?? "").toLowerCase();
  const direction = GRADIENT_DIRECTIONS[head];
  const degrees = /^(-?[\d.]+)deg$/.exec(head);
  if (direction !== undefined) {
    angle = direction;
    stops = parts.slice(1);
  } else if (degrees) {
    angle = Math.round(Number(degrees[1]));
    stops = parts.slice(1);
  } else if (kind === "radial" && /^(circle|ellipse|at |closest|farthest)/.test(head)) {
    stops = parts.slice(1);
  }
  if (stops.length < 2) return null;

  /** "rgba(0, 0, 0, 0) 100%" → colour and percentage. */
  const parseStop = (
    raw: string,
    fallback: number,
  ): { color: string; position: number } | null => {
    const trimmed = raw.trim();
    const withPercent = /^(.*?)\s+(-?[\d.]+)%$/s.exec(trimmed);
    if (withPercent) {
      return { color: withPercent[1]!.trim(), position: Math.round(Number(withPercent[2])) };
    }
    // A length-based stop (`white 2px`) is a pattern's geometry, not a fill.
    if (/\s(-?[\d.]+)(px|rem|em|vh|vw)$/i.test(trimmed)) return null;
    return { color: trimmed, position: fallback };
  };

  const first = parseStop(stops[0]!, 0);
  const last = parseStop(stops[stops.length - 1]!, 100);
  if (!first || !last) return null;

  const settings: Record<string, unknown> = {
    background_background: "gradient",
    background_color: first.color,
    background_color_stop: { unit: "%", size: first.position, sizes: [] },
    background_color_b: last.color,
    background_color_b_stop: { unit: "%", size: last.position, sizes: [] },
    background_gradient_type: kind === "radial" ? "radial" : "linear",
  };
  if (kind === "radial") {
    settings.background_gradient_position = "center center";
  } else {
    settings.background_gradient_angle = { unit: "deg", size: angle, sizes: [] };
  }
  return settings;
}

/**
 * The source element's classes, as Elementor's CSS Classes field wants them.
 *
 * This is what makes `editable` mode worth using. A native widget is editable
 * but is painted from ~35 computed properties, which cannot express a CSS
 * framework; wearing the source's own classes, it is painted by the source's
 * own stylesheet instead — which is already bundled, scoped and loaded.
 *
 * The two do not fight. Elementor writes per-element rules as
 * `.elementor-<post> .elementor-element.elementor-element-<id>`, specificity
 * (0,3,0), while the cloned sheet is scoped to `.wpc-clone .thing`, (0,2,0).
 * So anything set in the Elementor panel wins, and the classes supply
 * everything Elementor has no control for — hover states, pseudo-elements,
 * media queries, gradients.
 */
function cssClassesFor(node: SimpleNode): string | undefined {
  return publishableClasses(node.classes);
}

/**
 * Settings that describe how a thing *looks*, as opposed to what it says.
 *
 * When a node carries its source classes, these have to go. Elementor writes
 * them at specificity (0,3,0) against the cloned sheet's (0,2,0), so leaving
 * them in means Elementor's approximation beats the real stylesheet — measured
 * on the test page, emitting both produced a page 0.80× the right height with
 * every band full-bleed, because `content_width: full` and an explicit padding
 * of 0 overrode `max-w-7xl mx-auto px-6`.
 *
 * Dropping them is not a loss: the class says the same thing, more completely,
 * and the moment the user touches a style control in the panel Elementor writes
 * that key back and takes precedence again. Which is exactly the behaviour you
 * want — the source's design until you change it, then yours.
 */
const PRESENTATION_KEYS = new Set([
  "padding", "margin", "width", "min_height", "boxed_width",
  // `flex_direction` and `flex_gap` are deliberately NOT here, for the same
  // reason as the text colours below: Elementor's default is a declaration,
  // not an absence, so deferring to the stylesheet defers to nothing.
  // `.e-con.e-flex` sets `--flex-direction: column` and the widget gap to
  // `var(--widgets-spacing-row, 20px)`, both read back at
  // `.elementor-element:where(.e-con-full,.elementor-widget)` — and a source
  // that writes `display: flex` without naming a direction, or lays a band out
  // with no gap at all, says nothing that can beat them. Measured on the test
  // site: the breadcrumb's three crumbs stacked one per line, and 20px
  // appeared between every pair of children on the page, which is most of why
  // a natively mapped clone came out 1.1–1.4× the source's height.
  "flex_justify_content", "flex_align_items", "flex_wrap",
  "border_radius", "image_border_radius", "align",
  "background_color", "button_text_color",
  // `title_color` and `text_color` are deliberately NOT here.
  //
  // Everything else on this list defers to the source's stylesheet, which can
  // repaint it. Text colour is the exception, because Elementor paints its own:
  // `.elementor-widget-heading .elementor-heading-title` sets the global colour
  // at specificity (0,2,0), and the source usually sets text colour by
  // *inheritance* from an ancestor (`text-white` on the hero), which loses to
  // any direct rule no matter how specific. Worse, `widget-heading.min.css` is
  // enqueued after the cloned stylesheet, so even an equal-specificity rule of
  // the source's own loses on order. Measured: the home hero's heading rendered
  // in the kit's brown on a dark video background — invisible. Writing the
  // measured colour makes Elementor state the colour we actually saw.
  // Every way Elementor can paint a background. These are not optional extras
  // on this list: Elementor writes them at `.elementor-<post>
  // .elementor-element.elementor-element-<id>`, specificity (0,3,0), against
  // the cloned sheet's (0,2,0) — so a background left here *beats* the source's
  // own stylesheet. Measured: the gradient overlay lifted onto a hero replaced
  // that hero's dark background with a near-transparent wash, leaving white
  // body text on a cream page. `background_background` is handled separately
  // below, because a background *video* has no stylesheet equivalent to defer to.
  "background_image", "background_size", "background_position", "background_repeat",
  "background_color_b", "background_color_stop", "background_color_b_stop",
  "background_gradient_type", "background_gradient_angle", "background_gradient_position",
  "typography_typography", "typography_font_size", "typography_font_weight",
  "typography_font_family", "typography_line_height",
]);

function withoutPresentation(
  settings: Record<string, unknown>,
): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (!PRESENTATION_KEYS.has(key)) kept[key] = value;
  }
  // The source's stylesheet can repaint a colour, a gradient or an image, so
  // those defer to it. It cannot reinstate a background video: that was a DOM
  // element the native path drops, and nothing in the CSS replaces it. So the
  // video declaration stays even when the element wears its source classes.
  if (settings.background_background === "video") {
    kept.background_background = "video";
  } else {
    delete kept.background_background;
  }
  return kept;
}

/**
 * Merge the CSS Classes setting into a settings object, when there is one.
 *
 * The key differs by element type and there is no way to guess it: a widget
 * reads `_css_classes` (registered in `includes/widgets/common-base.php`) while
 * a container reads `css_classes`, no underscore (`includes/elements/
 * container.php`). Writing the widget key on a container is silently ignored —
 * the setting is stored, no error appears anywhere, and the class simply never
 * reaches the markup. Verified against Elementor 4.3.4.
 */
function withClasses(
  settings: Record<string, unknown>,
  node: SimpleNode,
  kind: "widget" | "container",
): Record<string, unknown> {
  const classes = cssClassesFor(node);
  if (kind === "widget") {
    if (!classes) return settings;
    return { ...withoutPresentation(settings), _css_classes: classes };
  }
  // Every generated container is marked, whether or not it carries source
  // classes. The theme makes Elementor's wrappers `display: contents` so cloned
  // *markup* lays itself out as it did on the source — but a natively mapped
  // container *is* the cloned section, and removing its box threw away its
  // background and padding: measured, a hero with `bg-brown-900 py-24` computed
  // the right colour and rendered 0px tall, leaving white text on a cream page.
  // The marker lets that rule exempt these. See NATIVE_CLASS in theme.ts.
  const marked = classes ? `${NATIVE_CLASS} ${classes}` : NATIVE_CLASS;
  if (!classes) {
    // No source classes to defer to, so the measured styles must stay.
    return { ...settings, css_classes: marked };
  }
  return {
    ...withoutPresentation(settings),
    // Structural, not cosmetic, so it survives the strip above. A *boxed*
    // container puts its children inside an extra `.e-con-inner` wrapper, which
    // means a `grid grid-cols-4` container has one child rather than four and
    // every grid in the page collapses to a stack. `full` emits `e-con-full`
    // with no inner wrapper, so the source's own layout classes act on the
    // elements they were written for.
    content_width: "full",
    css_classes: marked,
  };
}

function px(value: string | undefined): number {
  const parsed = parseFloat(value ?? "0");
  return Number.isFinite(parsed) ? Math.round(parsed) : 0;
}

/** Elementor stores colours as hex; the DOM reports rgb()/rgba(). */
export function toHex(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?/.exec(value);
  if (!match) return /^#[0-9a-f]{3,8}$/i.test(value) ? value : undefined;
  const alpha = match[4] === undefined ? 1 : parseFloat(match[4]);
  if (alpha === 0) return undefined; // fully transparent is "no colour"
  const hex = [match[1], match[2], match[3]]
    .map((channel) => Number(channel).toString(16).padStart(2, "0"))
    .join("");
  return `#${hex.toUpperCase()}`;
}

function spacing(node: SimpleNode, kind: "padding" | "margin") {
  return {
    unit: "px",
    top: String(px(node.styles[`${kind}-top`])),
    right: String(px(node.styles[`${kind}-right`])),
    bottom: String(px(node.styles[`${kind}-bottom`])),
    left: String(px(node.styles[`${kind}-left`])),
    isLinked: false,
  };
}

/** Typography settings shared by heading and text widgets. */
function typography(node: SimpleNode, prefix = ""): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  const size = px(node.styles["font-size"]);
  const weight = node.styles["font-weight"];
  const family = (node.styles["font-family"] ?? "").split(",")[0]?.replace(/["']/g, "").trim();
  const align = node.styles["text-align"];

  if (size || weight || family) {
    settings[`${prefix}typography_typography`] = "custom";
    if (size) settings[`${prefix}typography_font_size`] = { unit: "px", size, sizes: [] };
    if (weight && weight !== "normal") settings[`${prefix}typography_font_weight`] = weight;
    if (family) settings[`${prefix}typography_font_family`] = family;
    const lineHeight = parseFloat(node.styles["line-height"] ?? "");
    if (Number.isFinite(lineHeight) && size > 0) {
      settings[`${prefix}typography_line_height`] = {
        unit: "em",
        size: Math.round((lineHeight / size) * 100) / 100,
        sizes: [],
      };
    }
  }
  if (align && align !== "start" && align !== "left") {
    settings.align = align === "end" ? "right" : align;
  }
  return settings;
}

const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const TEXT_TAGS = new Set(["p", "span", "li", "blockquote", "figcaption", "small", "strong", "em", "label", "td", "th"]);

/**
 * Which heading level a node represents, or null if it is body copy.
 * Real heading tags win; otherwise large bold text is treated as a heading,
 * with the level taken from its size so the hierarchy survives.
 */
function inferHeadingLevel(node: SimpleNode): string | null {
  if (HEADING_TAGS.has(node.tag)) return node.tag;
  // Children are a layout box rather than a heading — unless they are inline
  // markup, in which case this is one marked-up phrase and still a candidate.
  if (!node.text || (node.children.length > 0 && !node.richText)) return null;
  // Long passages are paragraphs however they are styled.
  if (node.text.length > 120) return null;

  const size = px(node.styles["font-size"]);
  const weight = parseInt(node.styles["font-weight"] ?? "400", 10);
  const bold = weight >= 600 || node.styles["font-weight"] === "bold";
  if (size < 20 || !bold) return null;

  if (size >= 40) return "h1";
  if (size >= 32) return "h2";
  if (size >= 26) return "h3";
  return "h4";
}

/** A link styled as a block with padding and a background is a button. */
function looksLikeButton(node: SimpleNode): boolean {
  if (node.tag === "button") return true;
  if (node.tag !== "a" || !node.text) return false;
  const background = toHex(node.styles["background-color"]);
  const padded = px(node.styles["padding-top"]) >= 6 && px(node.styles["padding-left"]) >= 10;
  const rounded = px(node.styles["border-radius"]) > 0;
  return Boolean(background) && (padded || rounded);
}

function widgetFor(node: SimpleNode): ElementorNode | null {
  // Inline SVG — almost always an icon.
  //
  // Elementor's free tier has no widget that draws arbitrary SVG: `icon` is
  // limited to its own libraries, and uploading each one as an SVG attachment
  // needs the unfiltered-upload capability. A tiny HTML widget is the honest
  // answer, and it keeps everything *around* the icon natively editable —
  // before this, every icon was dropped and the test page's feature lists and
  // service cards rendered as empty coloured circles.
  if (node.svg) {
    return {
      id: makeId(),
      elType: "widget",
      widgetType: "html",
      settings: withClasses({ html: node.svg }, node, "widget"),
      elements: [],
    };
  }

  // A link wrapping nothing but an image is how every logo is built. The <a>
  // used to become a container with the <img> as a widget inside it, which
  // threw the href away: the cloned logo was the one thing in the header that
  // did not go home.
  if (node.tag === "a" && node.href && !node.text && node.children.length === 1) {
    const only = node.children[0] as SimpleNode;
    if (only.tag === "img" && only.src) {
      const image = widgetFor(only);
      if (image) {
        image.settings.link_to = "custom";
        image.settings.link = { url: safeHref(node.href), is_external: "", nofollow: "" };
        return image;
      }
    }
  }

  // Image
  if (node.tag === "img" && node.src) {
    return {
      id: makeId(),
      elType: "widget",
      widgetType: "image",
      settings: withClasses({
        image: { url: node.src, id: "", alt: node.alt ?? "" },
        image_size: "full",
        ...(px(node.styles["border-radius"]) > 0
          ? {
              image_border_radius: {
                unit: "px",
                top: String(px(node.styles["border-radius"])),
                right: String(px(node.styles["border-radius"])),
                bottom: String(px(node.styles["border-radius"])),
                left: String(px(node.styles["border-radius"])),
                isLinked: true,
              },
            }
          : {}),
      }, node, "widget"),
      elements: [],
    };
  }

  // A bullet list.
  //
  // Elementor's Icon List is a repeater: items are added, reordered and
  // deleted from the panel, which is the whole reason to map a list natively
  // rather than keep it as markup. A list the repeater cannot hold becomes one
  // text widget holding the list, which the WYSIWYG edits perfectly well.
  // What neither does is what the mapper used to do — emit one loose text
  // widget per <li>, with the <ul>, the <li> tags and every marker dropped, so
  // the source's own `ul`/`li` rules matched nothing.
  if (node.tag === "ul" || node.tag === "ol") {
    const list = asIconList(node);
    if (list) {
      const settings: Record<string, unknown> = {
        icon_list: list.items.map((item) => ({
          _id: makeId(),
          text: item.text,
          ...(item.icon ? { selected_icon: item.icon } : {}),
          link: { url: "", is_external: "", nofollow: "" },
        })),
        // A nav, a row of socials, a footer link bar: a list that lays itself
        // out sideways. Elementor's own horizontal mode is `inline`. Left at
        // `traditional` every one of them stacked, because the source's own
        // `flex` class lands on the widget wrapper, not on the <ul> Elementor
        // renders inside it — so the rule that made the nav a row matched
        // nothing and the cloned header came out as a column of links.
        view: isRowLayout(node) ? "inline" : "traditional",
        ...(list.iconSize
          ? { icon_size: { unit: "px", size: list.iconSize, sizes: [] } }
          : {}),
      };
      return {
        id: makeId(),
        elType: "widget",
        widgetType: "icon-list",
        settings: withClasses(settings, node, "widget"),
        elements: [],
      };
    }
    const markup = listHtmlOf(node);
    if (markup) {
      return {
        id: makeId(),
        elType: "widget",
        widgetType: "text-editor",
        settings: { editor: markup },
        elements: [],
      };
    }
  }

  // Button
  if (looksLikeButton(node) && node.text) {
    const background = toHex(node.styles["background-color"]);
    return {
      id: makeId(),
      elType: "widget",
      widgetType: "button",
      settings: withClasses({
        text: node.text,
        link: { url: safeHref(node.href), is_external: "", nofollow: "" },
        size: "md",
        ...(background ? { background_color: background } : {}),
        ...(toHex(node.styles["color"]) ? { button_text_color: toHex(node.styles["color"]) } : {}),
        ...(px(node.styles["border-radius"]) > 0
          ? {
              border_radius: {
                unit: "px",
                top: String(px(node.styles["border-radius"])),
                right: String(px(node.styles["border-radius"])),
                bottom: String(px(node.styles["border-radius"])),
                left: String(px(node.styles["border-radius"])),
                isLinked: true,
              },
            }
          : {}),
      }, node, "widget"),
      elements: [],
    };
  }

  // Heading — real heading tags, plus text styled as one. Sites routinely put
  // headings in bare divs, and treating those as body copy loses the hierarchy
  // that makes a page readable.
  const headingLevel = inferHeadingLevel(node);
  const content = innerHtmlOf(node);
  if (headingLevel && content) {
    const color = toHex(node.styles["color"]);
    return {
      id: makeId(),
      elType: "widget",
      widgetType: "heading",
      settings: withClasses({
        // Elementor runs `wp_kses_post` over the title, so a phrase keeps the
        // `<em>` or `<br>` the source put in it instead of losing it.
        title: content,
        header_size: headingLevel,
        ...(color ? { title_color: color } : {}),
        ...typography(node),
      }, node, "widget"),
      elements: [],
    };
  }

  // Text. Any leaf carrying text is content, whatever its tag — sites put copy
  // in bare divs constantly, and dropping it silently loses real content. A
  // node whose children are nothing but inline markup is the same case: one
  // phrase that happens to be marked up, and `node.text` holds only the parts
  // of it that are not.
  const isTextLeaf = Boolean(node.text) && node.children.length === 0;
  const isPhrase =
    node.richText !== undefined &&
    (node.text !== undefined || TEXT_TAGS.has(node.tag) || node.tag === "a");
  if ((TEXT_TAGS.has(node.tag) || node.tag === "a" || isTextLeaf || isPhrase) && content) {
    // The element is reproduced as itself — its own tag, its own classes —
    // rather than as a <p> with the classes moved onto Elementor's wrapper.
    // That is what keeps a source rule written as `.mk-kicker > span`
    // matching, and it means the stylesheet paints this widget exactly as it
    // painted the source, so there is no approximation left to state. Hence no
    // colour and no typography here, unlike the heading above: Elementor has
    // no competing rule of its own for text-editor content.
    return {
      id: makeId(),
      elType: "widget",
      widgetType: "text-editor",
      settings: { editor: elementHtmlOf(node) ?? `<p>${content}</p>` },
      elements: [],
    };
  }

  return null;
}

/**
 * Does this node lay its children out side by side?
 *
 * CSS grid counts, and used not to. A grid was reported as `display: grid` with
 * no `flex-direction`, so the old code defaulted it to a column and every
 * three-across card row on the test page became three full-width rows stacked —
 * the single biggest reason a cloned page came out three times too tall.
 * Elementor containers have no grid mode on the free tier, so a grid is
 * reproduced as a wrapping flex row and the column widths carry the shape.
 */
function isRowLayout(node: SimpleNode): boolean {
  const display = node.styles["display"] ?? "";
  if (display.includes("grid")) {
    const template = node.styles["grid-template-columns"] ?? "";
    // A single-column grid really is a stack.
    return template.trim().split(/\s+/).filter(Boolean).length > 1;
  }
  if (display.includes("flex")) {
    return (node.styles["flex-direction"] ?? "row").startsWith("row");
  }
  return false;
}

/**
 * A child's share of its parent's width, as a percentage.
 *
 * This used to be written as a literal `size: 0`, which told Elementor every
 * column was 0% wide. Elementor clamps that to its minimum, so side-by-side
 * columns came out as slivers.
 */
function widthShare(node: SimpleNode, parentWidth: number): number | null {
  if (parentWidth <= 0 || node.rect.width <= 0) return null;
  const share = (node.rect.width / parentWidth) * 100;
  if (!Number.isFinite(share) || share <= 0) return null;
  return Math.min(100, Math.round(share * 10) / 10);
}

function containerFor(
  node: SimpleNode,
  isInner: boolean,
  parentWidth: number,
  parentIsRow: boolean,
  unmapped: MapResult["unmapped"],
): ElementorNode {
  const isRow = isRowLayout(node);
  const gap = px(node.styles["gap"]) || px(node.styles["column-gap"]);
  const rowGap = px(node.styles["row-gap"]) || gap;
  const background = toHex(node.styles["background-color"]);
  const backgroundImage = node.styles["background-image"];

  const settings: Record<string, unknown> = {
    content_width: isInner ? "full" : node.boxedWidth ? "boxed" : "full",
    flex_direction: isRow ? "row" : "column",
    padding: spacing(node, "padding"),
    margin: spacing(node, "margin"),
  };

  if (node.boxedWidth && !isInner) {
    settings.boxed_width = { unit: "px", size: node.boxedWidth, sizes: [] };
  }
  // Stated for every container, including the overwhelmingly common zero.
  // Leaving it out does not mean "no gap", it means Elementor's 20px.
  settings.flex_gap = {
    unit: "px",
    size: gap,
    column: String(gap),
    row: String(rowGap),
    isLinked: gap === rowGap,
  };
  if (isRow || (node.styles["display"] ?? "").includes("flex")) {
    const justify = node.styles["justify-content"];
    const align = node.styles["align-items"];
    if (justify && justify !== "normal") settings.flex_justify_content = justify;
    if (align && align !== "normal") settings.flex_align_items = align;
    // A grid wraps by definition; a flex row only when it says so. Without this
    // a four-across row is forced onto one line and every card is squeezed.
    if (isRow && ((node.styles["flex-wrap"] ?? "").includes("wrap") ||
      (node.styles["display"] ?? "").includes("grid"))) {
      settings.flex_wrap = "wrap";
    }
  }
  if (background) {
    settings.background_background = "classic";
    settings.background_color = background;
  }
  // Both, not either: a background image over a background colour is how
  // overlays and tinted heroes are built, and dropping the image whenever a
  // colour was present lost every hero background on the test page.
  if (backgroundImage && backgroundImage !== "none") {
    const match = /url\(["']?(.*?)["']?\)/.exec(backgroundImage);
    if (match?.[1] && !match[1].startsWith("data:")) {
      settings.background_background = "classic";
      settings.background_image = { url: match[1], id: "" };
      settings.background_size = "cover";
      settings.background_position = "center center";
      settings.background_repeat = "no-repeat";
    } else if (/gradient\(/i.test(backgroundImage)) {
      // Elementor's free background control *is* a two-stop gradient, so most
      // real gradients map. Only what reduction would misrepresent is lost —
      // and a lost gradient pushes the section onto the markup path, where it
      // survives intact at the cost of being editable.
      const gradient = toElementorGradient(backgroundImage);
      if (gradient) {
        Object.assign(settings, gradient);
        // A gradient replaces the classic background, so a colour set above
        // would otherwise sit in the settings contradicting it.
        delete settings.background_image;
      } else {
        unmapped.push({
          tag: node.tag,
          reason: "css gradient background",
          decorative: !carriesContent(node),
        });
      }
    }
  }
  // A background video outranks a colour or gradient, the same way the source's
  // absolutely positioned <video> covers whatever is painted beneath it. The
  // colour stays in the settings as Elementor's own fallback.
  if (node.backgroundVideo) {
    settings.background_background = "video";
    settings.background_video_link = node.backgroundVideo;
    settings.background_play_on_mobile = "yes";
    if (node.backgroundVideoPoster) {
      settings.background_video_fallback = { url: node.backgroundVideoPoster, id: "" };
    }
  }
  if (px(node.styles["border-radius"]) > 0) {
    const radius = String(px(node.styles["border-radius"]));
    settings.border_radius = {
      unit: "px", top: radius, right: radius, bottom: radius, left: radius, isLinked: true,
    };
  }
  const minHeight = px(node.styles["min-height"]);
  if (minHeight > 0) {
    settings.min_height = { unit: "px", size: minHeight, sizes: [] };
  }
  // A row child's share of the width, so columns keep their proportions.
  if (isInner && parentIsRow) {
    const share = widthShare(node, parentWidth);
    if (share !== null) settings.width = { unit: "%", size: share, sizes: [] };
  }

  return {
    id: makeId(),
    elType: "container",
    ...(isInner ? { isInner: true } : {}),
    settings: withClasses(settings, node, "container"),
    elements: [],
  };
}

export type MapOptions = {
  /** Stop descending past this depth; deeper nesting is rarely meaningful. */
  maxDepth?: number;
};

/** Convert one simplified section into an Elementor container tree. */
export function mapSection(node: SimpleNode, options: MapOptions = {}): MapResult {
  const unmapped: MapResult["unmapped"] = [];
  const images: string[] = [];
  const backgroundVideos: string[] = [];
  const maxDepth = options.maxDepth ?? 12;

  const convert = (
    current: SimpleNode,
    depth: number,
    isInner: boolean,
    parentWidth: number,
    parentIsRow: boolean,
  ): ElementorNode | null => {
    // A node that is itself content becomes a widget, regardless of children.
    const widget = widgetFor(current);
    if (widget) {
      // Off the widget rather than the node: a linked logo is an <a> carrying
      // no src of its own, and reading the node left that image out of the
      // media import — so the one image the header has 404'd.
      const image = widget.settings.image as { url?: string } | undefined;
      if (image?.url) images.push(image.url);
      return widget;
    }

    if (depth >= maxDepth) {
      if (current.text) {
        unmapped.push({ tag: current.tag, reason: "max depth", text: current.text.slice(0, 60) });
      }
      return null;
    }

    const container = containerFor(current, isInner, parentWidth, parentIsRow, unmapped);
    if (current.backgroundVideo) backgroundVideos.push(current.backgroundVideo);
    const isRow = container.settings.flex_direction === "row";

    for (const child of current.children) {
      const mapped = convert(child as SimpleNode, depth + 1, true, current.rect.width, isRow);
      if (mapped) container.elements.push(mapped);
    }

    // Text sitting directly on a container that also has element children
    // would be lost, so give it its own widget. The rich text and the classes
    // are dropped: the first describes the whole element, which the container
    // and its children have already expressed, and the second is on the
    // container already — emitting it twice applies its padding twice.
    if (current.text && current.children.length > 0) {
      const inline = widgetFor({
        ...current,
        children: [],
        richText: undefined,
        classes: undefined,
        tag: "p",
      } as SimpleNode);
      if (inline) container.elements.unshift(inline);
    }

    if (container.elements.length === 0) {
      const paints = container.settings.background_background !== undefined;
      if (!paints) {
        if (current.text) {
          unmapped.push({ tag: current.tag, reason: "empty container", text: current.text.slice(0, 60) });
        }
        return null;
      }
    }

    return container;
  };

  const root = convert(node, 0, false, node.rect.width, false);
  return { elements: root ? [root] : [], unmapped, images, backgroundVideos };
}

/** Count the widgets in a mapped tree, for the fidelity report. */
export function countWidgets(elements: ElementorNode[]): number {
  let total = 0;
  const walk = (node: ElementorNode): void => {
    if (node.elType === "widget") total += 1;
    for (const child of node.elements) walk(child);
  };
  for (const node of elements) walk(node);
  return total;
}
