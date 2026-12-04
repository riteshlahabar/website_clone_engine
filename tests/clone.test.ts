/**
 * Regression tests for the clone engine.
 *
 * Every case here is a defect that shipped — a clone of a real page came out
 * three times too tall, with its logo at 1254px, a whole section missing and
 * the hero split into three. The engine had no tests at all, which is how all
 * four survived to a live run. Each test names the symptom it prevents.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { findSections, simplify, type SimpleNode } from "../server/clone/simplify.ts";
import { prepareCss, scopeSelector, SCOPE_CLASS } from "../server/clone/css.ts";
import { carriesContent, mapSection, toElementorGradient, toHex } from "../server/clone/map.ts";
import { extractMenu } from "../server/clone/theme.ts";
import { sanitizeHtml, mapSectionsHybrid, scoreSection } from "../server/clone/hybrid.ts";
import { applyLinkMap, applyMediaMap } from "../server/clone/assets.ts";
import type { CapturedSection } from "../server/clone/capture.ts";
import { describeComparison } from "../server/clone/compare.ts";
import { discoverPages, titleFromUrl } from "../server/clone/discover.ts";
import type { StyleNode } from "../server/clone/extract.ts";
import type { JobLogger } from "../server/lib/jobs.ts";

let nextRef = 1;

/** Build a style node without repeating the whole shape every time. */
function node(
  tag: string,
  rect: { x?: number; y?: number; width: number; height: number },
  styles: Record<string, string> = {},
  children: StyleNode[] = [],
  extra: Partial<StyleNode> = {},
): StyleNode {
  return {
    tag,
    ref: nextRef++,
    rect: { x: rect.x ?? 0, y: rect.y ?? 0, width: rect.width, height: rect.height },
    styles,
    children,
    ...extra,
  };
}

describe("simplify", () => {
  it("keeps a <section> that wraps a single child", () => {
    // The symptom: the test page's hero was `<section>` around one `<div>`, so
    // it was folded away, and band detection then emitted its <h1> and <p> as
    // two separate full-width bands.
    const tree = node("body", { width: 1440, height: 800 }, {}, [
      node("section", { width: 1440, height: 800 }, { display: "block" }, [
        node("div", { width: 1200, height: 800 }, {}, [
          node("h1", { width: 1200, height: 100 }, {}, [], { text: "Hero" }),
        ]),
      ]),
    ]);

    // `body` and the inner `div` are scaffolding and fold away; the `<section>`
    // must not, so it ends up as the root here.
    expect(simplify(tree)!.tag).toBe("section");
  });

  it("keeps a sticky or fixed wrapper, which is doing layout work", () => {
    const tree = node("body", { width: 1440, height: 400 }, {}, [
      node("div", { width: 1440, height: 83 }, { position: "fixed" }, [
        node("div", { width: 1200, height: 83 }, {}, [], { text: "Nav" }),
      ]),
    ]);

    // `body` is scaffolding and folds away, so the fixed wrapper becomes the
    // root. What matters is that it survived rather than being folded into the
    // div inside it.
    const simplified = simplify(tree)!;
    expect(simplified.styles["position"]).toBe("fixed");
    expect(simplified.children).toHaveLength(1);
  });

  it("still folds a wrapper that is pure scaffolding", () => {
    const tree = node("div", { width: 1440, height: 400 }, { "padding-top": "20px" }, [
      node("p", { width: 1440, height: 400 }, { "padding-top": "10px" }, [], { text: "Copy" }),
    ]);

    const simplified = simplify(tree)!;
    expect(simplified.tag).toBe("p");
    // The wrapper's padding is added to the child's, because the browser
    // applied both.
    expect(simplified.styles["padding-top"]).toBe("30px");
  });

  it("carries a folded wrapper's classes onto the child", () => {
    // The wrapper routinely held the centring or spacing that puts the child
    // where it is; folding it away without its classes loses that.
    const tree = node("div", { width: 1440, height: 400 }, {}, [
      node("p", { width: 1440, height: 400 }, {}, [], { text: "Copy", classes: "text-lg" }),
    ], { classes: "max-w-7xl mx-auto" });

    expect(simplify(tree)!.classes).toBe("max-w-7xl mx-auto text-lg");
  });
});

describe("findSections", () => {
  /** A page shaped like the test site: nav, four stacked sections, footer. */
  function page(sectionHeights: number[]): SimpleNode {
    let y = 83;
    const sections = sectionHeights.map((height) => {
      const current = y;
      y += height;
      return node("section", { y: current, width: 1440, height }, { display: "block" }, [
        node("div", { y: current, width: 1200, height }, {}, [], { text: "Content" }),
      ]);
    });
    return simplify(
      node("body", { width: 1440, height: y + 500 }, {}, [
        node("div", { width: 1440, height: y + 500 }, { display: "flex", "flex-direction": "column" }, [
          node("nav", { y: 0, width: 1440, height: 83 }, {}, [], { text: "Nav" }),
          node("main", { y: 83, width: 1440, height: y - 83 }, {}, [
            node("div", { y: 83, width: 1440, height: y - 83 }, {}, sections),
          ]),
          node("footer", { y, width: 1440, height: 500 }, {}, [], { text: "Footer" }),
        ]),
      ]),
    )!;
  }

  it("finds one band per section, plus the nav and the footer", () => {
    const bands = findSections(page([700, 240, 900, 930]));
    expect(bands.map((band) => band.tag)).toEqual([
      "nav", "section", "section", "section", "section", "footer",
    ]);
  });

  it("gives the nav and footer their chrome roles", () => {
    const bands = findSections(page([700, 240]));
    expect(bands[0]!.role).toBe("header");
    expect(bands.at(-1)!.role).toBe("footer");
  });

  it("treats a row of cards as one band, not one band per card", () => {
    // The symptom: a four-card grid was descended into, and each card was then
    // dropped for being narrower than 40% of the page — deleting the section.
    const cards = [0, 1, 2, 3].map((index) =>
      node("div", { x: index * 320, y: 750, width: 300, height: 238 }, {}, [], { text: `Card ${index}` }),
    );
    const tree = simplify(
      node("body", { width: 1440, height: 1000 }, {}, [
        node("section", { y: 750, width: 1440, height: 238 }, { display: "block" }, [
          node(
            "div",
            { y: 750, width: 1280, height: 238 },
            { display: "grid", "grid-template-columns": "300px 300px 300px 300px" },
            cards,
          ),
        ]),
      ]),
    )!;

    const bands = findSections(tree);
    expect(bands).toHaveLength(1);
    expect(bands[0]!.tag).toBe("section");
  });

  it("still treats bands that overlap by a negative margin as stacked", () => {
    // `-mt-16` pulling one band up over the hero is a common device and must
    // not be read as "these are layered, so the parent is the band".
    const tree = simplify(
      node("body", { width: 1440, height: 1200 }, {}, [
        node("div", { width: 1440, height: 1200 }, {}, [
          node("section", { y: 0, width: 1440, height: 800 }, { display: "block" }, [
            node("div", { y: 0, width: 1200, height: 800 }, {}, [], { text: "Hero" }),
          ]),
          node("section", { y: 736, width: 1440, height: 400 }, { display: "block" }, [
            node("div", { y: 736, width: 1200, height: 400 }, {}, [], { text: "Cards" }),
          ]),
        ]),
      ]),
    )!;

    expect(findSections(tree)).toHaveLength(2);
  });

  it("never drops a band for being narrow", () => {
    const tree = simplify(
      node("body", { width: 1440, height: 300 }, {}, [
        node("div", { x: 570, width: 300, height: 300 }, { "background-color": "rgb(0, 0, 0)" }, [], {
          text: "Narrow but real",
        }),
      ]),
    )!;

    expect(findSections(tree).length).toBeGreaterThan(0);
  });
});

describe("css scoping", () => {
  it("confines a selector beneath the scope class", () => {
    expect(scopeSelector(".card")).toBe(`.${SCOPE_CLASS} .card`);
  });

  it("rewrites page-level selectors to the wrapper itself", () => {
    expect(scopeSelector("body .card")).toBe(`.${SCOPE_CLASS} .card`);
    expect(scopeSelector(":root")).toBe(`.${SCOPE_CLASS}`);
  });

  it("flattens @layer so cloned rules are not outranked by theme CSS", () => {
    // The symptom: a Tailwind v4 source puts everything in @layer, and an
    // unlayered `img { height: auto }` from hello-elementor beat
    // `.wpc-clone .h-14` no matter how specific it was — the cloned logo
    // rendered at 1254px instead of 56px.
    const { css } = prepareCss(`
      @layer theme, base, utilities;
      @layer theme { :root { --spacing: 0.25rem } }
      @layer utilities { .h-14 { height: calc(var(--spacing) * 14) } }
    `);

    expect(css).not.toMatch(/@layer/);
    expect(css).toContain(`.${SCOPE_CLASS} .h-14`);
    expect(css).toContain(`.${SCOPE_CLASS}`);
  });

  it("leaves @media intact while scoping the rules inside it", () => {
    const { css } = prepareCss("@media (min-width: 768px) { .card { display: flex } }");
    expect(css).toContain("@media (min-width: 768px)");
    expect(css).toContain(`.${SCOPE_CLASS} .card`);
  });

  it("does not scope the inside of @keyframes or @font-face", () => {
    const { css, fontUrls } = prepareCss(`
      @keyframes spin { from { transform: rotate(0) } to { transform: rotate(360deg) } }
      @font-face { font-family: Inter; src: url(/f/inter.woff2) format("woff2") }
    `, { baseUrl: "https://example.com/css/site.css" });

    expect(css).toContain("from {");
    expect(css).not.toContain(`.${SCOPE_CLASS} from`);
    expect(fontUrls).toEqual(["https://example.com/f/inter.woff2"]);
  });
});

describe("map", () => {
  it("lays a CSS grid out as a row, not a stack", () => {
    // The symptom: `display: grid` carried no `flex-direction`, so every grid
    // became a column and the cloned page came out three times too tall.
    const grid = node(
      "div",
      { width: 1200, height: 240 },
      { display: "grid", "grid-template-columns": "1fr 1fr 1fr" },
      [0, 1, 2].map((index) =>
        node("div", { x: index * 400, width: 380, height: 240 }, {}, [], { text: `Card ${index}` }),
      ),
    );

    const { elements } = mapSection(grid as SimpleNode);
    expect(elements[0]!.settings.flex_direction).toBe("row");
    expect(elements[0]!.settings.flex_wrap).toBe("wrap");
  });

  it("gives a row's children their real width share, never zero", () => {
    // The symptom: the width was written as a literal `size: 0`, so every
    // column claimed 0% and Elementor rendered slivers.
    const row = node(
      "div",
      { width: 1200, height: 240 },
      { display: "flex", "flex-direction": "row" },
      [
        // Containers, not leaves: a leaf carrying text becomes a widget, and
        // only containers take a width.
        node("div", { width: 800, height: 240 }, {}, [
          node("p", { width: 800, height: 40 }, {}, [], { text: "Wide" }),
        ]),
        node("div", { width: 400, height: 240 }, {}, [
          node("p", { width: 400, height: 40 }, {}, [], { text: "Narrow" }),
        ]),
      ],
    );

    const container = mapSection(row as SimpleNode).elements[0]!;
    const widths = container.elements.map(
      (child) => (child.settings.width as { size: number } | undefined)?.size,
    );
    expect(widths).toEqual([66.7, 33.3]);
  });

  it("keeps a background image that sits over a background colour", () => {
    const hero = node(
      "section",
      { width: 1440, height: 800 },
      {
        "background-color": "rgb(18, 12, 6)",
        "background-image": 'url("https://example.com/hero.jpg")',
      },
      [node("h1", { width: 600, height: 80 }, {}, [], { text: "Title" })],
    );

    const settings = mapSection(hero as SimpleNode).elements[0]!.settings;
    expect(settings.background_color).toBe("#120C06");
    expect(settings.background_image).toEqual({ url: "https://example.com/hero.jpg", id: "" });
  });

  it("expresses a two-stop gradient as Elementor's own gradient background", () => {
    // Elementor's free background control *is* a two-stop gradient. Reporting
    // this as unmapped — which it used to — pushed the band onto the markup
    // path and out of the editor for no reason.
    const band = node(
      "section",
      { width: 1440, height: 400 },
      { "background-image": "linear-gradient(to right, rgb(0,0,0), rgb(255,255,255))" },
      [node("p", { width: 600, height: 40 }, {}, [], { text: "Copy" })],
    );

    const result = mapSection(band as SimpleNode);
    const settings = result.elements[0]!.settings;
    expect(settings.background_background).toBe("gradient");
    expect(settings.background_color).toBe("rgb(0,0,0)");
    expect(settings.background_color_b).toBe("rgb(255,255,255)");
    expect(settings.background_gradient_angle).toEqual({ unit: "deg", size: 90, sizes: [] });
    expect(result.unmapped).toEqual([]);
  });

  it("still reports a gradient that two stops would misrepresent", () => {
    // A dot-pattern texture: stops in px, not percentages. Reducing it to two
    // colours would paint a flat wash where the source has dots.
    const band = node(
      "section",
      { width: 1440, height: 400 },
      { "background-image": "radial-gradient(rgb(255, 255, 255) 2px, rgba(0, 0, 0, 0) 2px)" },
      [node("p", { width: 600, height: 40 }, {}, [], { text: "Copy" })],
    );

    expect(mapSection(band as SimpleNode).unmapped).toContainEqual({
      tag: "section",
      reason: "css gradient background",
      decorative: false,
    });
  });

  it("marks a gradient on a node with no text or image as decorative", () => {
    // The overlay that cost four heroes their editability: no content of its
    // own, so losing it costs appearance only.
    const overlay = node("div", { width: 1440, height: 400 }, {
      "background-image": "repeating-linear-gradient(45deg, #fff 0px, #fff 2px)",
    });

    expect(mapSection(overlay as SimpleNode).unmapped).toContainEqual({
      tag: "div",
      reason: "css gradient background",
      decorative: true,
    });
  });

  it("hands a widget its source classes under the widget key", () => {
    const heading = node("h1", { width: 600, height: 80 }, {}, [], {
      text: "Trusted Legal Experts",
      classes: "text-5xl md:text-7xl font-bold tracking-tight",
    });

    const widget = mapSection(heading as SimpleNode).elements[0]!;
    expect(widget.widgetType).toBe("heading");
    expect(widget.settings._css_classes).toBe("text-5xl md:text-7xl font-bold tracking-tight");
  });

  it("hands a container its source classes under the *container* key", () => {
    // Elementor registers `_css_classes` on widgets but `css_classes` on
    // containers. Writing the widget key on a container is stored without
    // complaint and silently never reaches the markup, so this is the one
    // assertion that catches it.
    const row = node(
      "div",
      { width: 1200, height: 240 },
      { display: "grid", "grid-template-columns": "1fr 1fr" },
      [
        node("div", { width: 600, height: 240 }, {}, [
          node("p", { width: 600, height: 40 }, {}, [], { text: "One" }),
        ]),
        node("div", { x: 600, width: 600, height: 240 }, {}, [
          node("p", { width: 600, height: 40 }, {}, [], { text: "Two" }),
        ]),
      ],
      { classes: "max-w-7xl mx-auto grid md:grid-cols-2 gap-6" },
    );

    const container = mapSection(row as SimpleNode).elements[0]!;
    expect(container.elType).toBe("container");
    // The marker comes first and the source's classes follow, so the source's
    // own cascade order is unchanged. See NATIVE_CLASS in css.ts.
    expect(container.settings.css_classes).toBe(
      "wpc-native max-w-7xl mx-auto grid md:grid-cols-2 gap-6",
    );
    expect(container.settings._css_classes).toBeUndefined();
  });

  it("drops competing style settings once classes carry the look", () => {
    // Elementor writes per-element CSS at (0,3,0) and the cloned sheet is
    // scoped at (0,2,0), so leaving both in means the approximation wins.
    const band = node(
      "section",
      { width: 1440, height: 400 },
      { "padding-top": "96px", display: "flex", "flex-direction": "row" },
      [node("p", { width: 600, height: 40 }, {}, [], { text: "Copy" })],
      { classes: "py-24 flex items-center" },
    );

    const settings = mapSection(band as SimpleNode).elements[0]!.settings;
    expect(settings.padding).toBeUndefined();
    expect(settings.background_color).toBeUndefined();
    expect(settings.typography_font_size).toBeUndefined();
    // Structural, not cosmetic: a boxed container adds an `.e-con-inner`
    // wrapper that would break every grid the classes set up.
    expect(settings.content_width).toBe("full");
  });

  it("states flex direction and gap even when classes carry the rest", () => {
    // The two exceptions to the rule above, and for the same reason the text
    // colours are exceptions: Elementor's default is a declaration, not an
    // absence. `.e-con.e-flex` sets `--flex-direction: column` and a 20px
    // widget gap, so a source that writes `display: flex` and lets the
    // direction default — or sets no gap at all — loses to them. Measured: the
    // breadcrumb stacked one crumb per line, and 20px landed between every
    // pair of children on every page.
    const row = node(
      "div",
      { width: 1200, height: 40 },
      { display: "flex", "flex-direction": "row" },
      [node("a", { width: 80, height: 20 }, {}, [], { text: "Home" })],
      { classes: "crumbs" },
    );

    const settings = mapSection(row as SimpleNode).elements[0]!.settings;
    expect(settings.flex_direction).toBe("row");
    expect(settings.flex_gap).toEqual({
      unit: "px",
      size: 0,
      column: "0",
      row: "0",
      isLinked: true,
    });
  });

  it("keeps computed styling when a node has no classes to carry", () => {
    const band = node(
      "section",
      { width: 1440, height: 400 },
      { "padding-top": "96px", display: "flex", "flex-direction": "row" },
      [node("p", { width: 600, height: 40 }, {}, [], { text: "Copy" })],
    );

    const settings = mapSection(band as SimpleNode).elements[0]!.settings;
    expect(settings.flex_direction).toBe("row");
    expect((settings.padding as { top: string }).top).toBe("96");
  });

  it("renders an inline SVG rather than dropping the icon", () => {
    // SVG used to be skipped during extraction, so every icon vanished and the
    // test page's cards rendered as empty coloured circles.
    const icon = node("svg", { width: 20, height: 20 }, {}, [], {
      svg: '<svg viewBox="0 0 24 24"><path d="M3 10"/></svg>',
      classes: "lucide lucide-house",
    });

    const widget = mapSection(icon as SimpleNode).elements[0]!;
    expect(widget.widgetType).toBe("html");
    expect(widget.settings.html).toContain("<path");
    expect(widget.settings._css_classes).toBe("lucide lucide-house");
  });

  it("never hands Elementor its own structural classes back", () => {
    // A text widget now reproduces its element rather than moving the classes
    // onto Elementor's wrapper, so the blocklist has to hold in the markup too
    // — re-emitting `e-con` inside a widget makes Elementor's own layout rules
    // apply to content that is not a container.
    const band = node("div", { width: 1200, height: 100 }, {}, [], {
      text: "Hi",
      classes: "elementor-widget e-con swiper-slide text-lg",
    });
    const widget = mapSection(band as SimpleNode).elements[0]!;
    expect(widget.settings.editor).toBe('<div class="text-lg">Hi</div>');
  });

  it("keeps the markup inside a heading, instead of only its loose words", () => {
    // The symptom: `<h1>Rasgulla <em>Makhana (5HP)</em></h1>` became a heading
    // reading "Rasgulla". `text` holds an element's own text nodes only, and
    // the mapper returned a widget before it ever looked at the children.
    const heading = node("h1", { width: 800, height: 80 }, {}, [
      node("em", { width: 300, height: 80 }, {}, [], { text: "Makhana (5HP)" }),
    ], { text: "Rasgulla", richText: "Rasgulla <em>Makhana (5HP)</em>" });

    const widget = mapSection(heading as SimpleNode).elements[0]!;
    expect(widget.widgetType).toBe("heading");
    expect(widget.settings.title).toBe("Rasgulla <em>Makhana (5HP)</em>");
  });

  it("reproduces a marked-up phrase as the element it was", () => {
    // `.mk-kicker > span` is a child combinator: move the class onto
    // Elementor's widget wrapper and it matches nothing, which cost the test
    // site the gold dash in front of every section kicker.
    const kicker = node("div", { width: 400, height: 20 }, {}, [
      node("span", { width: 30, height: 2 }, {}),
    ], { text: "Packaging", classes: "mk-kicker", richText: "<span></span> Packaging" });

    const widget = mapSection(kicker as SimpleNode).elements[0]!;
    expect(widget.widgetType).toBe("text-editor");
    expect(widget.settings.editor).toBe('<div class="mk-kicker"><span></span> Packaging</div>');
    // The class is in the markup, so repeating it on the wrapper would apply
    // the rule's padding and gap twice.
    expect(widget.settings._css_classes).toBeUndefined();
  });

  it("strips an inline event handler out of captured markup", () => {
    const phrase = node("p", { width: 400, height: 20 }, {}, [
      node("span", { width: 40, height: 20 }, {}, [], { text: "x" }),
    ], { text: "Hi", richText: 'Hi <span onclick="steal()">x</span>' });

    const widget = mapSection(phrase as SimpleNode).elements[0]!;
    expect(widget.settings.editor).toBe("<p>Hi <span>x</span></p>");
  });

  it("converts rgb to the hex Elementor stores, and drops fully transparent", () => {
    expect(toHex("rgb(178, 135, 52)")).toBe("#B28734");
    expect(toHex("rgba(0, 0, 0, 0)")).toBeUndefined();
  });
});

describe("lists", () => {
  /** A `<ul>` of `<li><span>glyph</span> label` items, as a hand-written site writes one. */
  function tickList(marker: string, labels: string[]): StyleNode {
    return node(
      "ul",
      { width: 520, height: 140 },
      { display: "grid", gap: "13px" },
      labels.map((label, index) =>
        node("li", { y: index * 35, width: 520, height: 23 }, { display: "flex" }, [
          node("span", { width: 23, height: 23 }, { "font-size": "12px" }, [], { text: marker }),
        ], { text: label, richText: `<span>${marker}</span> ${label}` }),
      ),
    );
  }

  it("maps a tick list to an Icon List repeater, not four loose text widgets", () => {
    // The symptom: every <li> became its own text widget, the <ul> and <li>
    // tags were dropped, and the marker vanished with the <span>. The source's
    // `ul`/`li` rules then matched nothing, so the list lost its spacing too.
    const widget = mapSection(tickList("✓", ["Branded pouch", "5HP variant"]) as SimpleNode)
      .elements[0]!;

    expect(widget.widgetType).toBe("icon-list");
    const items = widget.settings.icon_list as Array<Record<string, unknown>>;
    expect(items.map((item) => item.text)).toEqual(["Branded pouch", "5HP variant"]);
    // Elementor ships Font Awesome Free 5.15.3, so these are FA5 names.
    expect(items[0]!.selected_icon).toEqual({ value: "fas fa-check", library: "fa-solid" });
    // Elementor needs a unique id per repeater row or the editor merges them.
    expect(new Set(items.map((item) => item._id)).size).toBe(items.length);
    // The source drew its marker at 12px; the glyph has to land in that badge.
    expect(widget.settings.icon_size).toEqual({ unit: "px", size: 12, sizes: [] });
  });

  it("keeps an unrecognised marker in the item text rather than inventing an icon", () => {
    const widget = mapSection(tickList("✧", ["One", "Two"]) as SimpleNode).elements[0]!;

    expect(widget.widgetType).toBe("icon-list");
    const items = widget.settings.icon_list as Array<Record<string, unknown>>;
    expect(items[0]!.text).toBe("<span>✧</span> One");
    expect(items[0]!.selected_icon).toBeUndefined();
  });

  it("falls back to one text widget holding the whole list, never to loose items", () => {
    // A single item is a sentence, not a repeater — but it must still come out
    // as a list, because `.thing ul` and `.thing li` are what style it.
    const single = node("ul", { width: 520, height: 35 }, {}, [
      node("li", { width: 520, height: 23 }, {}, [], { text: "Only one" }),
    ], { classes: "mk-notes" });

    const widget = mapSection(single as SimpleNode).elements[0]!;
    expect(widget.widgetType).toBe("text-editor");
    expect(widget.settings.editor).toBe('<ul class="mk-notes"><li>Only one</li></ul>');
  });

  it("lays a horizontal nav out sideways, not as a column of links", () => {
    // The symptom: the cloned header's nav came out stacked. The source's own
    // `flex` class lands on the widget wrapper, not on the <ul> Elementor
    // renders inside it, so the rule that made the nav a row matched nothing.
    // Elementor's `inline` view is the only thing that lays the items out.
    const items = ["Home", "About Us", "Blog"].map((label, index) =>
      node("li", { x: index * 100, width: 80, height: 24 }, {}, [], {
        text: label,
        richText: `<a href="/${label.toLowerCase()}">${label}</a>`,
      }),
    );
    const row = node("ul", { width: 500, height: 24 },
      { display: "flex", "flex-direction": "row", gap: "32px" }, items, { classes: "nav flex" });
    const column = node("ul", { width: 200, height: 90 },
      { display: "flex", "flex-direction": "column", gap: "8px" }, items, { classes: "footer-links" });

    expect(mapSection(row as SimpleNode).elements[0]!.settings.view).toBe("inline");
    // A stacked list is still a stacked list.
    expect(mapSection(column as SimpleNode).elements[0]!.settings.view).toBe("traditional");
  });
});

describe("link targets", () => {
  it("keeps the href when a link wraps nothing but a logo", () => {
    // The symptom: the <a> became a container and the <img> a widget inside
    // it, so the cloned logo was the one thing in the header that did not go
    // home. The <a> carries no src either, so the image was never imported.
    const logo = node("a", { width: 200, height: 56 }, {}, [
      node("img", { width: 200, height: 56 }, {}, [], { src: "/logo.png", alt: "Vertex" }),
    ], { href: "/" });

    const result = mapSection(logo as SimpleNode);
    const widget = result.elements[0]!;
    expect(widget.widgetType).toBe("image");
    expect(widget.settings.link_to).toBe("custom");
    expect((widget.settings.link as { url: string }).url).toBe("/");
    expect(result.images).toEqual(["/logo.png"]);
  });

  it("refuses to publish a script href, in markup or in a button", () => {
    // A clone publishes markup written somewhere else. `sanitizeHtml` already
    // defangs a `javascript:` href in a markup widget; the native path emitted
    // `node.href` straight into an <a> and into a Button's link field.
    const link = node("a", { width: 200, height: 20 }, {}, [], {
      text: "Click",
      href: "javascript:steal()",
    });
    expect(mapSection(link as SimpleNode).elements[0]!.settings.editor).toBe(
      '<a href="#">Click</a>',
    );

    const button = node(
      "a",
      { width: 200, height: 44 },
      { "background-color": "rgb(20, 80, 50)", "padding-top": "12px", "padding-left": "20px" },
      [],
      { text: "Buy", href: "javascript:steal()" },
    );
    const widget = mapSection(button as SimpleNode).elements[0]!;
    expect(widget.widgetType).toBe("button");
    expect(widget.settings.link).toEqual({ url: "#", is_external: "", nofollow: "" });
  });

  it("leaves the schemes a real page uses alone", () => {
    for (const href of ["https://x.test/a", "mailto:a@b.test", "tel:+91", "#top", "/about/"]) {
      const link = node("a", { width: 200, height: 20 }, {}, [], { text: "Go", href });
      expect(mapSection(link as SimpleNode).elements[0]!.settings.editor).toBe(
        `<a href="${href}">Go</a>`,
      );
    }
  });
});

describe("applyLinkMap", () => {
  const rewrite = (url: string) =>
    url === "https://source.test/about.html" ? "http://localhost/clone/about/" : null;

  it("points a button, an anchor in text and an icon-list item at the clone", () => {
    // The symptom: only the markup path rewrote hrefs, so a natively mapped
    // page sent every visitor back to the site it was cloned from.
    const elements = [
      {
        id: "aaaaaaa",
        elType: "container",
        settings: {},
        elements: [
          {
            id: "bbbbbbb",
            elType: "widget",
            widgetType: "button",
            settings: { link: { url: "https://source.test/about.html" } },
            elements: [],
          },
          {
            id: "ccccccc",
            elType: "widget",
            widgetType: "text-editor",
            settings: { editor: '<a href="https://source.test/about.html">About</a>' },
            elements: [],
          },
          {
            id: "ddddddd",
            elType: "widget",
            widgetType: "icon-list",
            settings: {
              icon_list: [{ _id: "eeeeeee", text: "Us", link: { url: "https://source.test/about.html" } }],
            },
            elements: [],
          },
        ],
      },
    ];

    expect(applyLinkMap(elements, rewrite)).toBe(3);
    const [button, text, list] = elements[0]!.elements;
    expect((button!.settings.link as { url: string }).url).toBe("http://localhost/clone/about/");
    expect(text!.settings.editor).toBe('<a href="http://localhost/clone/about/">About</a>');
    expect(
      ((list!.settings.icon_list as Array<{ link: { url: string } }>)[0]!).link.url,
    ).toBe("http://localhost/clone/about/");
  });

  it("leaves a link to a page that was not cloned pointing at the source", () => {
    // Deliberate: the alternative is a dead internal link. Documented under
    // Known constraints in CLAUDE.md.
    const elements = [
      {
        id: "aaaaaaa",
        elType: "widget",
        widgetType: "button",
        settings: { link: { url: "https://source.test/careers.html" } },
        elements: [],
      },
    ];

    expect(applyLinkMap(elements, rewrite)).toBe(0);
    expect((elements[0]!.settings.link as { url: string }).url).toBe(
      "https://source.test/careers.html",
    );
  });
});

describe("sanitizeHtml", () => {
  it("strips style and link, which the bundle already carries scoped", () => {
    // Leaving them inline re-admitted the same rules unscoped, free to restyle
    // the WordPress admin bar and the theme.
    const html = sanitizeHtml(
      `<div><style>body{color:red}</style><link rel="stylesheet" href="/a.css"><p>Hi</p></div>`,
    );
    expect(html).not.toMatch(/<style|<link/i);
    expect(html).toContain("<p>Hi</p>");
  });

  it("removes scripts and inline handlers", () => {
    const html = sanitizeHtml(`<div onclick="go()"><script>go()</script><p>Hi</p></div>`);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onclick");
  });

  it("redirects assets, a video poster and internal links", () => {
    const html = sanitizeHtml(
      `<div><video poster="/p.jpg" src="/v.mp4"></video><a href="/about">About</a></div>`,
      {
        baseUrl: "https://example.com/",
        rewriteAsset: (url) => `/local/${url.split("/").pop()}`,
        rewriteLink: (url) =>
          url === "https://example.com/about" ? "http://localhost/clone/about/" : null,
      },
    );
    expect(html).toContain('poster="/local/p.jpg"');
    expect(html).toContain('src="/local/v.mp4"');
    expect(html).toContain('href="http://localhost/clone/about/"');
  });
});

describe("extractMenu", () => {
  it("swaps a <ul> nav for wp_nav_menu, keeping its classes", () => {
    const { html, items } = extractMenu(
      `<nav><ul class="menu flex"><li><a href="/a">A</a></li><li><a href="/b">B</a></li></ul></nav>`,
    );
    expect(items).toEqual([
      { title: "A", url: "/a" },
      { title: "B", url: "/b" },
    ]);
    expect(html).toContain("wp_nav_menu");
    expect(html).toContain("'menu_class' => 'menu flex'");
  });

  it("reads a nav built from bare anchors but leaves its markup alone", () => {
    // `wp_nav_menu()` emits `<ul><li><a>`. Substituting that for a flex row of
    // anchors carrying icons replaces a nav that renders perfectly with one
    // that does not, so these are read for the WordPress menu only.
    const source = `<nav class="flex gap-6"><a href="/a">A</a><a href="/b">B</a></nav>`;
    const { html, items } = extractMenu(source);
    expect(items).toHaveLength(2);
    expect(html).toBe(source);
  });

  it("returns nothing for markup with no navigation", () => {
    expect(extractMenu("<div><p>No nav here</p></div>").items).toEqual([]);
  });
});

describe("mapSectionsHybrid", () => {
  const band = {
    ...node("section", { width: 1440, height: 400 }, {}, [], { text: "Copy" }),
    role: "section" as const,
    html: "<section><p>Copy</p></section>",
  };

  it("exact mode keeps every band as markup", () => {
    const result = mapSectionsHybrid([band], { mode: "exact", threshold: 0.25 });
    expect(result.decisions.map((d) => d.mode)).toEqual(["html"]);
    expect(result.elements[0]!.widgetType).toBe("html");
    expect(result.elements[0]!.settings.html).toContain(SCOPE_CLASS);
  });

  it("editable mode never falls back to markup", () => {
    const withVideo = { ...band, html: "<section><video src='/v.mp4'></video></section>" };
    const result = mapSectionsHybrid([withVideo], { mode: "editable", threshold: 0.25 });
    expect(result.decisions.every((d) => d.mode === "native")).toBe(true);
  });

  it("auto mode keeps markup for a band holding something unmappable", () => {
    const withForm = { ...band, html: "<section><form><input></form></section>" };
    const result = mapSectionsHybrid([withForm], { mode: "auto", threshold: 0.25 });
    expect(result.decisions[0]!.mode).toBe("html");
    expect(result.decisions[0]!.reason).toContain("<form>");
  });
});

describe("describeComparison", () => {
  const base = {
    sourceUrl: "https://example.com/",
    cloneUrl: "http://localhost/clone/",
    source: { width: 1440, height: 3500 },
    clone: { width: 1440, height: 3500 },
  };

  it("calls out a collapsed layout by its height, not its pixels", () => {
    const text = describeComparison({ ...base, heightRatio: 2.45, difference: 0.3 });
    expect(text).toContain("stacked vertically");
  });

  it("distinguishes a matching layout that is painted wrong", () => {
    const text = describeComparison({ ...base, heightRatio: 1.0, difference: 0.55 });
    expect(text).toContain("stylesheet");
  });

  it("reports a close match plainly", () => {
    const text = describeComparison({ ...base, heightRatio: 1.0, difference: 0.08 });
    expect(text).toContain("8.0% of pixels differ");
    expect(text).not.toContain("stacked");
  });
});

/**
 * Pages whose route exists only in the site's own JavaScript.
 *
 * The case that produced these: a React site on Vercel with no SPA rewrite.
 * `GET /services` is the host's 404, but clicking Services in the navbar
 * renders a real page. An earlier session probed the paths over HTTP, read the
 * 404s, and recorded "the site is one page" in CLAUDE.md. It has five.
 *
 * Discovery therefore may not treat an HTTP error on a page the *user* named
 * as proof of absence — capture renders it and decides.
 */
describe("discovery of explicitly named pages", () => {
  /** A fetch stub serving a fixed path → [status, body] table. */
  function stubFetch(routes: Record<string, [number, string]>) {
    return vi.fn(async (input: string | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const { pathname } = new URL(url);
      const hit = routes[pathname];
      if (!hit) return new Response("not found", { status: 404 });
      const [status, body] = hit;
      return new Response(body, { status });
    });
  }

  /** A logger that records nothing but satisfies the type. */
  const silent: JobLogger = {
    jobId: "test",
    log: () => {},
    step: () => {},
    success: () => {},
    warn: () => {},
    command: () => {},
  };

  const SHELL = `<!doctype html><html><head><title>legal</title></head><body><div id="root"></div></body></html>`;

  const original = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = original;
  });

  it("keeps a named page the server answers with 404", async () => {
    // The whole point: /services 404s, and is cloned anyway.
    globalThis.fetch = stubFetch({ "/": [200, SHELL] }) as unknown as typeof fetch;

    const pages = await discoverPages(
      "https://example.com/",
      { maxPages: 15, respectRobots: true, extraUrls: ["/services", "/about"] },
      silent,
    );

    expect(pages.map((page) => page.url)).toEqual([
      "https://example.com/",
      "https://example.com/services",
      "https://example.com/about",
    ]);
    // No <title> to read, so the path supplies a readable one.
    expect(pages[1]!.title).toBe("Services");
    expect(pages[1]!.slug).toBe("services");
  });

  it("still skips a page that only the crawl proposed", async () => {
    // The permission is granted by the user naming the page, not by the engine
    // deciding 404s are fine in general.
    globalThis.fetch = stubFetch({
      "/": [200, `<!doctype html><html><body><a href="/real">R</a><a href="/gone">G</a></body></html>`],
      "/real": [200, `<!doctype html><html><head><title>Real</title></head><body>hi</body></html>`],
      "/gone": [404, "nope"],
    }) as unknown as typeof fetch;

    const pages = await discoverPages(
      "https://example.com/",
      { maxPages: 15, respectRobots: true },
      silent,
    );

    expect(pages.map((page) => page.url)).toEqual([
      "https://example.com/",
      "https://example.com/real",
    ]);
  });

  it("ignores a named page on another host rather than cloning it", async () => {
    // The entry page links somewhere real as well, so the crawl has a second
    // page and does not reach for the rendered-routes fallback — which would
    // launch Chromium in a unit test.
    globalThis.fetch = stubFetch({
      "/": [200, `<!doctype html><html><body><a href="/real">R</a></body></html>`],
      "/real": [200, `<!doctype html><html><head><title>Real</title></head><body>hi</body></html>`],
    }) as unknown as typeof fetch;

    const pages = await discoverPages(
      "https://example.com/",
      { maxPages: 15, respectRobots: true, extraUrls: ["https://elsewhere.test/pricing"] },
      silent,
    );

    expect(pages.map((page) => page.url)).toEqual([
      "https://example.com/",
      "https://example.com/real",
    ]);
  });

  it("resolves a named page against the source URL, absolute or relative", async () => {
    globalThis.fetch = stubFetch({ "/": [200, SHELL] }) as unknown as typeof fetch;

    const pages = await discoverPages(
      "https://example.com/",
      {
        maxPages: 15,
        respectRobots: true,
        // The same page three ways; it should appear once.
        extraUrls: ["/services", "https://example.com/services", "services"],
      },
      silent,
    );

    expect(pages.map((page) => page.url)).toEqual([
      "https://example.com/",
      "https://example.com/services",
    ]);
  });
});

describe("titleFromUrl", () => {
  it("makes a readable title out of a path", () => {
    expect(titleFromUrl("https://example.com/about-us")).toBe("About Us");
    expect(titleFromUrl("https://example.com/")).toBe("Home");
  });
});

/**
 * Why a hero stayed an uneditable block of HTML.
 *
 * Reported by the user: opening a cloned page in Elementor showed code, not
 * widgets. In `auto` mode every page's hero was the block — the home page's
 * because it holds a background `<video>`, the other four because a decorative
 * dot-pattern overlay counted as a whole unit of lost content and tipped the
 * 25% threshold. Both are the most important band on the page to be able to
 * edit, which made the mode close to pointless.
 */
describe("gradient translation", () => {
  it("reads a direction keyword as the angle Elementor stores", () => {
    expect(toElementorGradient("linear-gradient(to right, #000, #fff)")?.background_gradient_angle)
      .toEqual({ unit: "deg", size: 90, sizes: [] });
    expect(toElementorGradient("linear-gradient(to top, #000, #fff)")?.background_gradient_angle)
      .toEqual({ unit: "deg", size: 0, sizes: [] });
  });

  it("defaults to CSS's own direction when none is given", () => {
    // `linear-gradient(#000, #fff)` is top-to-bottom, which is 180 here.
    expect(toElementorGradient("linear-gradient(#000, #fff)")?.background_gradient_angle)
      .toEqual({ unit: "deg", size: 180, sizes: [] });
  });

  it("survives a colour function containing commas", () => {
    // The bug a naive split(",") would cause: rgba() has commas of its own, so
    // the stop list shreds into fragments and the gradient parses as nothing.
    const result = toElementorGradient(
      "linear-gradient(to right, rgba(12, 34, 56, 0.2) 0%, rgba(0, 0, 0, 0) 100%)",
    );
    expect(result?.background_color).toBe("rgba(12, 34, 56, 0.2)");
    expect(result?.background_color_b).toBe("rgba(0, 0, 0, 0)");
  });

  it("keeps the first and last stop of the real overlay from the test site", () => {
    // Tailwind's `from-x via-x to-transparent`: the middle stop repeats the
    // first colour, so reducing to two stops loses nothing at all.
    const result = toElementorGradient(
      "linear-gradient(to right, oklab(0.64 0.01 0.11 / 0.2) 0%, oklab(0.64 0.01 0.11 / 0.2) 50%, rgba(0, 0, 0, 0) 100%)",
    );
    expect(result?.background_color).toBe("oklab(0.64 0.01 0.11 / 0.2)");
    expect(result?.background_color_b_stop).toEqual({ unit: "%", size: 100, sizes: [] });
  });

  it("refuses a pattern that two stops would turn into a flat wash", () => {
    // px stops are geometry, not a fill.
    expect(toElementorGradient("radial-gradient(rgb(255,255,255) 2px, rgba(0,0,0,0) 2px)")).toBeNull();
    expect(toElementorGradient("repeating-linear-gradient(45deg, #fff 0px, #fff 2px)")).toBeNull();
    expect(toElementorGradient("none")).toBeNull();
    expect(toElementorGradient("url(hero.jpg)")).toBeNull();
  });
});

describe("content vs decoration", () => {
  it("counts text and images as content", () => {
    expect(carriesContent(node("p", { width: 10, height: 10 }, {}, [], { text: "Hi" }) as SimpleNode)).toBe(true);
    expect(carriesContent(node("div", { width: 10, height: 10 }, {}, [
      node("img", { width: 10, height: 10 }, {}, [], { src: "a.jpg" }),
    ]) as SimpleNode)).toBe(true);
  });

  it("counts a bare painted div as decoration", () => {
    expect(carriesContent(node("div", { width: 1440, height: 400 }) as SimpleNode)).toBe(false);
  });

  it("does not let a decorative loss alone force a band out of the editor", () => {
    // The exact arithmetic that cost four heroes their widgets: 2 widgets and
    // one lost overlay scored 1/3, over the 0.25 threshold. Weighted as
    // decoration it scores 1/9, and the band stays native.
    const section = { html: "<section><h1>T</h1><p>C</p></section>" } as CapturedSection;
    const asContent = scoreSection(section, 2, [{ tag: "div", reason: "css gradient background" }]);
    const asDecoration = scoreSection(section, 2, [
      { tag: "div", reason: "css gradient background", decorative: true },
    ]);

    expect(asContent.score).toBeGreaterThan(0.25);
    expect(asDecoration.score).toBeLessThan(0.25);
  });

  it("still falls back when real content would be lost", () => {
    const section = { html: "<section><h1>T</h1><p>C</p></section>" } as CapturedSection;
    const score = scoreSection(section, 2, [
      { tag: "div", reason: "max depth", text: "a paragraph nobody would see again" },
    ]);
    expect(score.score).toBeGreaterThan(0.25);
  });
});

describe("background video", () => {
  const heroHtml = `<section><video src="hero.mp4"></video><h1>Title</h1></section>`;

  it("stops disqualifying a section whose video it has just reproduced", () => {
    const section = { html: heroHtml } as CapturedSection;
    expect(scoreSection(section, 5, [], 0).blocker).toBe("contains <video>");
    expect(scoreSection(section, 5, [], 1).blocker).toBeUndefined();
  });

  it("still disqualifies a video it did not reproduce", () => {
    // Two videos, one lifted: the other is a real embed with controls, and
    // turning it into nothing would be worse than keeping the markup.
    const section = {
      html: `<section><video src="bg.mp4"></video><video src="talk.mp4" controls></video></section>`,
    } as CapturedSection;
    expect(scoreSection(section, 5, [], 1).blocker).toBe("contains <video>");
  });

  it("maps a lifted video onto the container as an Elementor background", () => {
    const hero = node("section", { width: 1440, height: 800 }, {}, [
      node("h1", { width: 600, height: 80 }, {}, [], { text: "Title" }),
    ], {
      backgroundVideo: "https://example.com/hero.mp4",
      backgroundVideoPoster: "https://example.com/hero.jpg",
    });

    const result = mapSection(hero as SimpleNode);
    const settings = result.elements[0]!.settings;
    expect(settings.background_background).toBe("video");
    expect(settings.background_video_link).toBe("https://example.com/hero.mp4");
    expect(settings.background_video_fallback).toEqual({
      url: "https://example.com/hero.jpg",
      id: "",
    });
    expect(result.backgroundVideos).toEqual(["https://example.com/hero.mp4"]);
  });

  it("points a background video at its localized copy", () => {
    const elements = [
      {
        id: "a1b2c3d", elType: "container",
        settings: { background_video_link: "https://example.com/hero.mp4" },
        elements: [],
      },
    ];
    const swapped = applyMediaMap(elements as never, (url) =>
      url === "https://example.com/hero.mp4" ? "/wp-content/themes/x/assets/hero.mp4" : null);

    expect(swapped).toBe(1);
    expect((elements[0]!.settings as Record<string, unknown>).background_video_link)
      .toBe("/wp-content/themes/x/assets/hero.mp4");
  });
});

describe("background precedence against the source stylesheet", () => {
  /** A band wearing source classes, as auto/editable mode produces. */
  const classedHero = (styles: Record<string, string>, extra: Partial<StyleNode> = {}) =>
    node("section", { width: 1440, height: 800 }, styles, [
      node("h1", { width: 600, height: 80 }, {}, [], { text: "Title" }),
    ], { classes: "bg-brand-900 min-h-[70vh]", ...extra });

  it("defers a gradient to the source stylesheet when classes are carried", () => {
    // The regression this prevents: the overlay gradient lifted onto a hero
    // was written at Elementor's (0,3,0) and beat the cloned sheet's (0,2,0),
    // replacing a dark hero background with a near-transparent wash — white
    // body text on a cream page.
    const settings = mapSection(
      classedHero({ "background-image": "linear-gradient(to right, #000, #fff)" }) as SimpleNode,
    ).elements[0]!.settings;

    expect(settings.css_classes).toContain("bg-brand-900");
    expect(settings.background_background).toBeUndefined();
    expect(settings.background_gradient_angle).toBeUndefined();
    expect(settings.background_color_b).toBeUndefined();
  });

  it("keeps a background video, which no stylesheet can reinstate", () => {
    // The asymmetry that makes this worth a test: the source paints its hero
    // video with an absolutely positioned <video> the native path drops, so
    // deferring to the stylesheet here would mean no video at all.
    const settings = mapSection(
      classedHero({}, { backgroundVideo: "https://example.com/hero.mp4" }) as SimpleNode,
    ).elements[0]!.settings;

    expect(settings.background_background).toBe("video");
    expect(settings.background_video_link).toBe("https://example.com/hero.mp4");
  });

  it("still paints a gradient when there are no classes to defer to", () => {
    const settings = mapSection(
      node("section", { width: 1440, height: 400 },
        { "background-image": "linear-gradient(to right, #000, #fff)" },
        [node("p", { width: 600, height: 40 }, {}, [], { text: "Copy" })]) as SimpleNode,
    ).elements[0]!.settings;

    expect(settings.background_background).toBe("gradient");
  });
});

describe("native containers keep their box", () => {
  it("marks every generated container, with or without source classes", () => {
    // The theme flattens Elementor's wrapper boxes so cloned markup lays itself
    // out; a natively mapped container is the section itself and must keep its
    // box. Measured when it did not: a hero wearing `bg-brown-900 py-24`
    // computed the right colour and rendered 0px tall.
    const withSource = mapSection(
      node("section", { width: 1440, height: 400 }, {}, [
        node("p", { width: 600, height: 40 }, {}, [], { text: "Copy" }),
      ], { classes: "bg-brown-900 py-24" }) as SimpleNode,
    ).elements[0]!;
    const withoutSource = mapSection(
      node("section", { width: 1440, height: 400 }, { "background-color": "rgb(18, 12, 6)" }, [
        node("p", { width: 600, height: 40 }, {}, [], { text: "Copy" }),
      ]) as SimpleNode,
    ).elements[0]!;

    expect(String(withSource.settings.css_classes).split(" ")).toContain("wpc-native");
    expect(String(withoutSource.settings.css_classes).split(" ")).toContain("wpc-native");
  });

  it("keeps the measured background when there are no source classes", () => {
    // The marker must not be mistaken for "this element has source classes to
    // defer to" — without classes, the measured styles are all there is.
    const settings = mapSection(
      node("section", { width: 1440, height: 400 }, { "background-color": "rgb(18, 12, 6)" }, [
        node("p", { width: 600, height: 40 }, {}, [], { text: "Copy" }),
      ]) as SimpleNode,
    ).elements[0]!.settings;

    expect(settings.background_color).toBe("#120C06");
    expect(settings.background_background).toBe("classic");
  });
});
