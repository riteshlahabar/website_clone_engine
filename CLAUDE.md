# WP Site Builder

A browser-driven tool that builds WordPress sites with Elementor pages, a theme, and plugins
from a structured brief. Target environment is local XAMPP. **There is no terminal UI** — the
user double-clicks `start.bat`, a Fastify server boots, and the browser opens.

## Sibling project

`../Mediator` publishes Elementor pages to an **existing, live** WordPress site over the
REST API, instead of provisioning a new one locally. It reuses this project's block library and
compose engine unchanged — if you add or change a block here, consider porting it there.
Runs on port 5180; this one uses 5174.

## Two pipelines

**Build** — invent a site from a brief:

```
Brief (UI form → briefs/<slug>.yaml)
  ├─ validate    zod schema (server/shared/brief.ts)
  ├─ provision   WP core + database + theme + plugins + permalinks
  ├─ media       import images and the logo into the media library
  ├─ compose     block templates + content → Elementor JSON per page
  ├─ apply       pages, _elementor_data, kit colours/fonts, front page, menu
  └─ verify      HTTP 200, PHP-notice scan, widget count per page
```

**Clone** — reproduce an existing site (`server/clone/`, spec in `server/shared/clone.ts`):

```
CloneSpec (UI form)
  ├─ checks      target folder + empty database, before anything expensive
  ├─ discover    which pages exist                     discover.ts
  ├─ provision   WordPress, reusing the Build pipeline
  ├─ capture     one Chromium, one visit per page      capture.ts + extract.ts
  │                computed styles, bands, markup, stylesheets, shell
  ├─ assets      fonts/video/CSS → theme assets, images → media library
  ├─ theme       child theme: chrome + shell + scoped CSS   theme.ts + css.ts
  ├─ pages       bands → Elementor document             hybrid.ts + map.ts
  └─ compare     screenshot the clone, diff it against the source   compare.ts
```

Long operations run as background **jobs**; the browser follows them over **SSE**
(`/api/jobs/:id/stream`). The job log is replayed on connect, so a reload never loses history.

## The three rules that keep this working

1. **Never write `_elementor_data` with `wp post meta update`.** WordPress runs `wp_unslash()`
   on meta writes and corrupts the JSON. Write it only through `php/set-elementor-data.php`
   via `wp eval-file`, which applies `wp_slash()`. Then run `wp elementor flush-css --regenerate`
   or pages render unstyled.
2. **Never generate Elementor JSON freehand.** The schema is large and version-sensitive;
   invented JSON produces blank or broken pages. Layouts come from the hand-verified,
   parameterized block library in `server/elementor/blocks/`. Code (or a model) may only
   *choose blocks and fill their text*, never author schema. `server/clone/map.ts` is the one
   scoped exception — see the note at the top of that file.
3. **Never call a clone correct without looking at it.** Structural checks — HTTP 200, a
   widget count, valid JSON — all passed on a clone that rendered three times too tall with
   its logo blown up to 1254px. `clone/compare.ts` screenshots the clone and diffs it against
   the source; that number is the only check that would have caught it.

## Decisions

| Area | Choice | Why |
|---|---|---|
| Control layer | WP-CLI, plus PHP `eval-file` for Elementor meta | Only reliable way to write Elementor data |
| Environment | XAMPP at `C:\xampp`. **No Docker** | User requirement; XAMPP already installed |
| Interface | Browser only. **No terminal/CLI** | User requirement; `start.bat` is the entry point |
| Server | Fastify + SSE | Serves UI and streams build logs |
| UI | React 19 + Vite 8 + Tailwind 4 | Dynamic form: pages, drag-reorder sections, color pickers |
| Runtime | Node 24 native TypeScript | No build step for the server; `node server/index.ts` runs `.ts` directly |
| Brief format | YAML, validated with zod | Diffable and re-runnable; the form round-trips to it |
| Elementor layout | Flexbox **containers**, not legacy sections | Elementor 3.16+ default; block library targets one mode only |
| AI | **None.** No Anthropic SDK | User requirement — the builder is fully deterministic |

## Environment facts (verified on this machine)

- **PHP for WP-CLI:** `C:\php83\php.exe` (8.3.31) — preferred over XAMPP's PHP because it adds
  `gd` and `sodium`. Resolution order is in `server/lib/env.ts`.
- **PHP for Apache:** `C:\xampp\php\php.exe` (**8.0.30, end-of-life**) — this is what the built
  site actually runs on. The Doctor reports it as a warning; it works but XAMPP should be upgraded.
- **WP-CLI:** `tools/wp-cli.phar` (2.12.0), downloaded by the Doctor panel. Gitignored.
- **MariaDB:** 10.4.32, `root` with an empty password — XAMPP defaults.
- `C:\xampp\mysql\bin` is **not on PATH**, so `server/lib/wpcli.ts` injects it into every WP-CLI
  call. Without it every `wp db` command fails. (WP-CLI's `--info` still prints an empty
  "MySQL binary" line on Windows — cosmetic, the binaries do resolve.)
- Sites are provisioned to `C:\xampp\htdocs\<slug>`, database `wp_<slug>`,
  served at `http://localhost/<slug>`.
- **The server listens on 127.0.0.1:5174, and only one instance can.** A second launch dies
  with `EADDRINUSE`. `start.bat` now checks the port first and `stop.bat` frees it.
- **`admin` / `12345678` is not a project default, and every new site has its own password.**
  The six installs that existed on 2026-10-13 were set to it by hand, at the user's request —
  that is the whole scope of it. A blank Admin password in the clone or build form means
  *generate one*, so every site created since has a random password of its own. This has
  already cost one round trip ("the password doesn't work" on a new clone); it is a blank
  field behaving correctly, not a bug. Fill the field in to choose the password.
  Convenience for localhost-only development — never carry `12345678` to a real host. Note
  XAMPP's Apache binds to all interfaces, so these sites are reachable from the local network.
- **Generated admin passwords are written to `out/jobs/*.log` in plain text**, because the
  provisioner echoes the whole `wp core install` command. That is how a lost password is
  recovered — `grep "admin_password" out/jobs/*.log` — and it is also why `out/` must stay
  gitignored and off shared storage.
  Confirm a recovered password against the database rather than the log, since the log records
  what was *attempted*: `wp eval` with `wp_check_password($candidate, $user->user_pass,
  $user->ID)`. WP-CLI's exit code is not evidence either; an earlier session was misled by it.

## Conventions

- **Node strip-only TypeScript**: no `enum`, no namespaces, and **no constructor parameter
  properties** — declare and assign fields explicitly. `erasableSyntaxOnly` in `tsconfig.json`
  catches violations; `npx tsc --noEmit` before committing.
- Relative imports carry explicit extensions (`./env.ts`, `./App.tsx`) — required by
  `moduleResolution: nodenext`, and Vite handles them fine.
- Every WP-CLI invocation goes through `wp()` in `server/lib/wpcli.ts`. Never spawn `wp` elsewhere;
  that wrapper is the single place handling Windows quoting, PATH, and timeouts.
- Element ids in Elementor JSON are unique 7-character lowercase hex strings.
- Each block is a `<name>.json` template paired with a `<name>.meta.json` parameter spec.

## Commands

| Task | Command |
|---|---|
| Normal use | double-click `start.bat` |
| Stop a server whose window was lost | double-click `stop.bat` |
| Run server only | `npm start` (set `NO_OPEN=1` to suppress the browser) |
| Rebuild UI | `npm run ui:build` |
| UI dev with HMR | `npm run ui:dev` (port 5175, proxies `/api` to 5174) |
| Typecheck | `npx tsc --noEmit` |
| Tests | `npm test` |

## Layout

```
server/
  index.ts              Fastify bootstrap, static UI, SPA fallback
  lib/env.ts            all filesystem paths + PHP resolution
  lib/services.ts       start/detect Apache + MariaDB
  lib/wpcli.ts          the only WP-CLI entry point
  lib/wpcore.ts         WordPress download + bsdtar unpack
  lib/doctor.ts         preflight checks
  lib/jobs.ts           job registry + SSE event bus
  lib/provision.ts      core, db, theme, plugins, permalinks
  lib/apply.ts          pages, Elementor data, front page, menu
  lib/pipeline.ts       orchestrates provision → apply
  elementor/blocks/     the block library (*.json + *.meta.json)
  elementor/registry.ts loads and caches blocks
  elementor/compose.ts  token fill, id assignment, validation
  clone/discover.ts     crawl the source for pages
  clone/extract.ts      in-page computed-style walk; motion freezing
  clone/simplify.ts     DOM tree → bands (landmarks kept, nothing dropped)
  clone/capture.ts      one visit: styles, bands, markup, stylesheets, shell
  clone/css.ts          @layer flattening, scoping, url() rewriting
  clone/map.ts          bands → Elementor widgets (the `editable` path)
  clone/richtext.ts     inline markup and lists, for the widgets that hold them
  clone/hybrid.ts       picks markup vs widgets per band; markup sanitising
  clone/theme.ts        child theme: chrome, shell, menu, fidelity mu-plugin
  clone/assets.ts       localise images, fonts, video
  clone/compare.ts      screenshot the clone and diff it against the source
  clone/pipeline.ts     orchestrates the whole clone
  shared/brief.ts       zod Brief schema
  shared/clone.ts       zod CloneSpec schema
  routes/               doctor.ts, jobs.ts, build.ts, blocks.ts, clone.ts
ui/src/                 React app (App.tsx, api.ts, types.ts, components/)
php/                    eval-file scripts run inside WordPress
tools/                  capture-fixture, map-report, run-clone (mapper iteration)
briefs/                 saved YAML briefs, one per site
tests/                  vitest suite over the compose and clone engines
vendor-plugins/         premium .zip uploads (gitignored)
```

## How the clone engine reaches fidelity

The hard-won part. A clone of a modern site is not a translation problem, it is a
**preservation** problem — and the engine was originally built the other way round.

### Fidelity modes (`fidelity.mode` in the spec)

| Mode | What a band becomes | Measured on the test page |
|---|---|---|
| `exact` (default) | one HTML widget holding the source's markup | **4.5%** pixels differ, 1.00× height, 0 editable widgets |
| `auto` | widgets where translation is clean, markup where it is not | **2.1–48.7%**, 24.6% mean over 5 pages, 1 HTML widget site-wide |
| `editable` | native Elementor widgets, always | measured before the 2026-10-14 work; re-measure before quoting |

Against a 0.0% noise floor, and on two different sites — the numbers above are
`legal-iota-cyan.vercel.app` (Tailwind, React SPA), the ones below
`turnkeyinfotech.live/vertex` (hand-written CSS, 11 static pages), measured the same day in
both modes:

| Mode | mean | per page | editable widgets |
|---|---|---|---|
| `exact` | **15.5%** | 6.1% – 26.5%, height 0.93–1.03× | 0 |
| `auto` | **22.0%** | 7.7% – 41.8%, height 0.95–1.08× (home 0.69×) | **479**, 43 of 49 bands native |

Two things that table is saying. First, `exact` is not 4.5% on every site — this one's floor
is 15.5%, mostly large re-encoded product photography, and that floor is shared by both
modes. The honest cost of going native here is the **6.5-point gap**, not the 22%. Second,
the gap is not evenly spread: `about`, `contact` and the three blog posts land within 2–4
points of `exact`, and `about` is actually *better* native (18.3% against 21.4%). The two
product pages and the home page carry almost all of it.

`exact` reproduces the page; `auto` gives you a canvas you can edit. The remaining gap is not
a bug queue — see "What native widgets cannot do" below.

`exact` is the default because **the translation table cannot express a CSS framework.**
`map.ts` reads ~35 computed properties; Tailwind expresses a page with hundreds, plus
pseudo-elements, hover states and media queries that have no computed-style equivalent at
all. Translating a Tailwind page produces an approximation; keeping its markup produces the
page. Editability is worth nothing if the result is wrong. A hand-written site like the
Vertex one is the easier case, which is why `auto` gets as close as it does there.

### Native widgets wear the source's classes

What closes most of the gap in `auto` and `editable`: every generated widget and container is
given the source element's own `class` attribute, so the bundled stylesheet paints it. A real
Heading widget you click and retype, still wearing `text-5xl md:text-7xl font-bold`.

Seven things have to be right at once, and each was wrong first:

1. **The setting key differs by element type.** A widget reads `_css_classes`
   (`includes/widgets/common-base.php`); a container reads `css_classes`, no underscore
   (`includes/elements/container.php`). The wrong key is stored without complaint and simply
   never reaches the markup — no error anywhere. Verified against Elementor 4.3.4.
2. **The computed-style settings have to be dropped when classes are carried.** Elementor
   writes per-element CSS at `.elementor-<post> .elementor-element.elementor-element-<id>`,
   specificity (0,3,0), against the cloned sheet's `.wpc-clone .thing` at (0,2,0). Emitting
   both means Elementor's approximation beats the real stylesheet: measured, a page 0.80× the
   right height with every band full-bleed, because `content_width: full` plus an explicit
   padding overrode `max-w-7xl mx-auto px-6`. `PRESENTATION_KEYS` in `map.ts` is that list.
   The precedence is also the feature — touch a style control and Elementor writes the key
   back and wins again. The source's design until you change it, then yours.
3. **Containers must be `content_width: full`.** A *boxed* container wraps its children in an
   extra `.e-con-inner`, so a `grid grid-cols-4` container has one child instead of four and
   every grid on the page collapses to a stack. That key is therefore structural and exempt
   from the strip above.
4. **A native container must keep its box.** The theme flattens Elementor's wrappers with
   `display: contents` so cloned *markup* lays itself out as it did on the source (see
   "Elementor's own wrapper divs" below) — but a natively mapped container **is** the cloned
   section, wearing the source's `bg-brown-900 py-24`. Flattening it computed the right
   colour and rendered **0px tall**: no background, no padding, white hero text on a cream
   page, and pages 0.72–0.84× the source's height. Both kinds of container appear on the same
   page in `auto`, so the exemption is per element: the mapper stamps `NATIVE_CLASS`
   (`wpc-native`) on every container it generates and the theme's rule is
   `:not(.wpc-native)`. Fixing this alone took contact from 53.9% to **2.1%**.
5. **Text colour is the one property that must NOT defer to the stylesheet.** Elementor
   paints `.elementor-widget-heading .elementor-heading-title` with the kit's global colour at
   (0,2,0), while the source usually sets text colour by *inheritance* from an ancestor
   (`text-white` on the hero) — and inheritance loses to any direct rule at any specificity.
   `widget-heading.min.css` is also enqueued after the cloned stylesheet, so even an
   equal-specificity rule of the source's own loses on order. Measured: the home hero's
   heading rendered in the kit's brown on a dark video background, invisible. `title_color`
   and `text_color` are therefore deliberately **absent** from `PRESENTATION_KEYS`, so
   Elementor states the colour we measured. Home: 55.3% → 37.9%.
6. **Elementor's container defaults are declarations, not absences — so two of them must
   be stated.** The reasoning in rule 2 is that the source's class says the same thing more
   completely, so the computed value can be dropped. That holds only where Elementor writes
   nothing of its own. It writes two things: `.e-con.e-flex` sets `--flex-direction: column`
   and the widget gap to `var(--widgets-spacing-row, 20px)`, both read back at
   `.elementor-element:where(.e-con-full,.elementor-widget)`. A source that writes
   `display: flex` and lets the direction default to `row`, or that sets no gap at all, says
   nothing those can lose to. Measured on the Vertex site: every breadcrumb stacked one crumb
   per line, and 20px appeared between every pair of children on every page — the mean was
   **35.6%** with pages at 1.08–1.39× the source's height, and **22.0%** at 0.95–1.08× once
   `flex_direction` and `flex_gap` were emitted. `flex_gap` is now written for every
   container including the common zero, because leaving it out does not mean "no gap".
   The other three flex keys stay stripped: their custom properties default to `initial`.
7. **A phrase is reproduced as the element it was, not as a `<p>` with the class moved.**
   `extract.ts` records `richText` — an element's inner HTML, when everything inside it is
   inline markup — and `richtext.ts` turns it into the whole element, tag and classes
   included, inside one text widget. Three reasons, in order of how much they cost:
   - `text` held an element's *own* text nodes only, and the mapper returned a widget before
     it ever looked at the children. `<h1>Rasgulla <em>Makhana (5HP)</em></h1>` became a
     heading reading "Rasgulla". Silent, and on every marked-up phrase on the site.
   - A source rule is often a child combinator. `.mk-kicker > span` draws the gold dash in
     front of every section kicker; hand the class to Elementor's widget wrapper and the
     `<span>` is two levels deeper, so it matches nothing.
   - Reproduced whole, the widget is painted by the source's stylesheet exactly as the source
     was — there is no approximation left to state. So these widgets carry **no** colour,
     typography or `_css_classes` at all, unlike headings. Elementor has no competing rule of
     its own for text-editor content, which is the whole difference from rule 5.

   The condition is deliberately narrow: the node must have text of its own, or be a text tag
   or an `<a>`. A `<div>` holding only other elements is layout, and goes down the container
   path — `.mk-claims > div`, four painted stat cells, must stay four containers.

### What native widgets cannot do

The residual, and why `auto` exists:

- **Section background video — solved 2026-10-14, and the solution is the pattern.** The
  source paints it with an absolutely positioned `object-cover` child, which holds no text
  and was pruned as empty, taking the hero's background with it and forcing the band to
  markup. Elementor containers *do* have a free background-video field, so `extract.ts` now
  records the link on the **covered ancestor** (`StyleNode.backgroundVideo`) rather than
  keeping the video as a node — a new node would have changed band detection, which is the
  most fragile part of this engine. `map.ts` emits `background_background: "video"`.
- **Section background images** still render inline at natural size rather than behind the
  band when painted the same way. The same lift would work; it has not been written.
- **Inline SVG** is handled, but only by falling back to a one-line HTML widget — Elementor's
  `icon` widget is limited to its own libraries and an SVG upload needs the unfiltered-upload
  capability. Before this, SVG was skipped during extraction outright and every icon on the
  page vanished, leaving empty coloured circles.
- **An element the source positions absolutely is anchored to the wrong box.**
  `.elementor-widget { position: relative }` makes every widget wrapper a containing block,
  and `.e-con.e-flex { --width: 100% }` stretches every container, so a badge pinned to the
  bottom-left of a product photo renders as a full-width bar across it. Tried and reverted on
  2026-12-04: marking those elements and giving the wrapper `position: static; width: auto`
  fixed nothing measurable on the page it was aimed at and made two others markedly worse
  (contact 7.7% → 21.7%, about 18.3% → 29.3%), because for a heading or image widget the
  wrapper *is* the positioned element — the class is on it. A fix has to tell those two cases
  apart; a blanket rule cannot.
- **A JavaScript slider captures as whatever it was showing.** The Vertex home page is the
  only one of eleven that `auto` handles badly (41.8%, 0.69× height, and the section count
  varies run to run) and the only one with a carousel. Scripts are stripped from cloned
  markup, so slides hidden at capture time stay hidden, and the mapper correctly reports
  "nothing could be mapped" for a band whose visible content was one frame of an animation.

`auto` keeps a band as markup when it holds something in that list and converts the rest,
which is why it beats `editable` on fidelity *and* is the mode to reach for when the point is
to edit the page afterwards.

### Five things that each silently ruined a clone

1. **Cascade layers lose to unlayered CSS, always.** A Tailwind v4 source puts *everything*
   in `@layer theme/base/utilities`; WordPress, Hello Elementor and Elementor all ship
   unlayered CSS, which therefore outranks all of it regardless of specificity. `img { height:
   auto }` from hello-elementor beat `.wpc-clone .h-14` and rendered a 56px logo at 1254px.
   `css.ts` now **flattens every `@layer`** before scoping.
2. **A band's markup is not enough — it needs its ancestors.** `.flex > *`, `:root` custom
   properties and the source's own `pt-[83px]` navbar offset all live above the band.
   `capture.ts` records the wrapper chain as a `CapturedShell`, and `theme.ts` reopens it in
   `header.php` and closes it in `footer.php`.
3. **Elementor's own wrapper divs break those relationships again.** Cloned markup lands
   inside `.site-main > .elementor > .e-con > .elementor-widget-html > …`. The generated theme
   sets `display: contents` on all of them, so they stop generating boxes while inherited
   values still pass through.
4. **WordPress edits cloned content.** Elementor's kit enqueues Google Fonts (a 7%-wider Inter
   that reflowed a paragraph and moved every band below it 23px down); WordPress swaps emoji
   for `<img>`; it re-encodes JPEGs at 82% and shrinks anything over 2560px; Hello Elementor
   prints a duplicate page title. All four are turned off — fonts via
   `elementor_google_font=0`, images via a **must-use plugin** (the import happens before the
   theme exists, so theme filters would be too late), the rest in the theme's `functions.php`.
5. **Segmentation dropped content without saying so.** See below.

### Band detection (`simplify.ts`)

Two rules, both learned from the same bad clone:

- **Landmarks are never folded away.** `simplify` collapses single-child wrappers, and it used
  to collapse `<section>` too — so the hero vanished and its `<h1>` and `<p>` were emitted as
  two separate full-width bands.
- **Children must be *stacked* before they count as bands.** A row of four cards is one band,
  not four. The old code descended into the cards and then discarded each for being narrower
  than 40% of the page, deleting a whole section. Nothing is dropped for being narrow now: a
  node too narrow to be a band means the *parent* was the band. Bands may still overlap by up
  to half their height, because pulling one up with a negative margin is a common device.

### Measuring it

`compare.ts` reports two numbers per page, and they answer different questions:

- **`heightRatio`** catches collapsed layout — the characteristic clone failure, visible long
  before any pixel is examined.
- **`difference`** catches wrong colours, fonts and missing images.

Both screenshots are taken with motion frozen (`extract.ts` pauses video and disables CSS
animation), without which the test page's two background videos alone reported 18% difference
between two screenshots of the *same* page. With freezing, source-vs-itself is **0.0%**, which
makes the number worth acting on.

**Measured on `https://legal-iota-cyan.vercel.app/`:** 4.5% of pixels differ, height within
0.2% — against 0.0% noise. The residue is text antialiasing and one re-encoded JPEG.

## Adding a starter template

Templates live in `server/templates/*.json` and are a whole brief minus the `site`
block — pages, sections, copy, palette and fonts. The filename must match the `id`.
Applying one never overwrites business name, slug, email, logo or password.

Tests enforce that every template references real blocks, sets only content keys the
block declares (a typo would otherwise be silently dropped), has exactly one front page,
and composes to a valid document.

## Adding a block

1. Build the section by hand in Elementor, export the template, and strip it
   down to the element tree (`elType` / `widgetType` / `settings` / `elements`).
   Do not hand-write schema you have not seen Elementor produce.
2. Save it as `server/elementor/blocks/<id>.json`, replacing text and colours
   with `{{token}}` placeholders. Remove all `id` fields — compose regenerates them.
3. Add `<id>.meta.json` declaring every token as a param with a sensible default.
   Set `brand` on colour params that should follow the palette.
4. `npm test` — the suite composes every block and fails on malformed output.

## Elementor free vs Pro

Elementor registers **upgrade stubs** for Pro widgets even when Pro is absent, so
`widgets_manager->get_widget_types()` listing a widget does **not** mean it is usable.
A block referencing one renders an "Upgrade Now" prompt instead of content.

Confirmed Pro-only (never use in a block): `price-table`, `form`, `slides`, `flip-box`,
`call-to-action`, `nav-menu`, `posts`, `portfolio`, `testimonial-carousel`,
`animated-headline`, `countdown`, `share-buttons`, `lottie`. A test enforces this list.

Confirmed free and in use: `heading`, `text-editor`, `button`, `icon-box`, `image`,
`icon-list`, `testimonial`, `accordion`, `counter`, `google_maps`.

To re-check on another install, inspect the class behind each widget — a stub is
`Elementor\Modules\Promotions\Widgets\Pro_Widget_Promotion`.

## Known constraints

- **Elementor Pro and premium themes cannot be downloaded.** They are not on wordpress.org, so
  WP-CLI cannot fetch them. The user uploads a `.zip` through the UI into `vendor-plugins/` and
  supplies a license key; the builder then installs from the zip and runs `wp elementor license activate`.
- Free Elementor + Hello Elementor install automatically, so the default stack needs no uploads.
- Apache and MariaDB must be running. The Doctor panel starts them without a terminal.
- **Discovery is blind to a single-page app.** `discover.ts` uses `fetch` + cheerio on purpose —
  launching Chromium per candidate would make a twenty-page crawl take minutes — but a React,
  Vue or Next SPA serves an empty shell, so there are no links to find. Measured on the test
  site: 455 bytes of HTML, `<div id="root"></div>`, **zero** `<a href>`. Every such site clones
  as one page regardless of how many routes it has.
  **Fixed 2026-10-14.** When the static crawl ends with one page and nothing left to follow,
  `discover.ts` renders the entry page once (`renderedLinks` in `extract.ts`) and takes its
  routes from the DOM. Measured on the test site: 33 links in the DOM, 4 same-site routes,
  5 pages discovered from one URL.
- **An HTTP 404 is not evidence a page does not exist.** A client-side router serves its
  routes from JavaScript; whether the *server* knows those paths is a deploy-config question,
  not a question about the site's content. On `legal-iota-cyan.vercel.app` (React SPA on
  Vercel, no SPA rewrite rule) `GET /services` returns Vercel's own 404 — 79 bytes, title
  `404: NOT_FOUND` — while **clicking** the navbar link renders a real page. Verified in
  Chrome, all five routes: `/` (h1 "Trusted Legal Experts…", 2083 chars), `/services` ("Our
  Legal Services", 1275), `/articles` ("Legal Insights & Articles", 1798), `/about` ("About
  10K Legal Solutions", 1421), `/contact` ("Contact Our Legal Experts", 1013). Only `/`
  returns HTTP 200, and that is the empty 455-byte React shell.
  **Handled 2026-10-14.** `capture.ts` checks the HTTP status and, on a 4xx, reaches the route
  the way a visitor does: load `baseUrl`, click the anchor whose pathname matches, wait for
  the route to become current, capture. `extract.ts` gained `gotoSettled` (which returns the
  status `withPage` used to discard) and `newExtractContext`, because this needs one context
  held open across two navigations.
  Two traps, both of which silently produced a "successful" clone of nothing:
  - **A click the router does not intercept is a real page load**, landing on the host's 404.
    Detected with a marker set on `window` before the click: a full document load wipes it.
  - **Pushing a route no route claims "succeeds".** `history.pushState` + `popstate` makes any
    path current, and for an unmatched one the app simply renders nothing — measured on the
    test site, **0 characters of text and 10 elements** against a real route's **1275
    characters and 237 elements**. Without a content check that empty render is captured,
    becomes a blank WordPress page, and passes every structural check. `reachByClientNav`
    therefore requires rendered text or at least one image/svg/video before accepting a route.
  Earlier sessions recorded the opposite conclusion — "the site is one page because the source
  is one page." That was wrong. It was reached by probing the paths over HTTP and never
  clicking a link.
- **Links to pages that were not cloned are left pointing at the source.** `rewriteLink` only
  remaps URLs in the clone's own `linkMap`, so a menu item for a page that does not exist sends
  visitors off the clone to the original host — a Vercel 404, in the test site's case. Adding
  pages to an existing clone later means re-running the clone or editing Appearance → Menus;
  cross-page links only wire themselves up for pages cloned in the same run.

---

# Decision & History log

Newest first. One entry per working session: what changed, why, and what broke.
When this passes ~150 lines, move older entries to `docs/HISTORY.md` and keep the last ~10 here.

## 2026-12-04 — "It shows HTML code": the native path was losing content, not just fidelity

The user opened `new_clone_vertex` post 14 in Elementor and got **Edit HTML** with a box of
markup. That clone was built in `exact` mode, which is exactly what `exact` does — but the
alternative was not usable either, and the reasons were content loss rather than the
fidelity trade the docs described. Four bugs, all silent:

1. **Every marked-up phrase lost whatever was marked up.** `text` holds an element's own
   text nodes only, and `widgetFor` returned a widget before it ever looked at the children,
   so `<h1>Rasgulla <em>Makhana (5HP)</em></h1>` became a heading reading "Rasgulla".
   `extract.ts` now records `richText`; `richtext.ts` (new) turns it back into the element it
   was. See rule 7 above — the *why it is the whole element, not a `<p>`* is the part worth
   knowing.
2. **A `<ul>` was emitted as one loose text widget per `<li>`**, with the `<ul>`, the `<li>`
   tags and every marker dropped, so the source's own `ul`/`li` rules matched nothing. A
   tick list now becomes an **Icon List** — a real Elementor repeater, items added and
   reordered from the panel — with the glyph mapped to Font Awesome (Elementor ships FA Free
   **5.15.3**, so `fa-times`, not FA6's `fa-xmark`, and it renders as inline SVG so no
   webfont is pulled). A list the repeater cannot hold becomes one text widget holding the
   whole `<ul>`, which the WYSIWYG edits fine. Verified in the rendered page: the source's
   23px round badge still paints `.elementor-icon-list-icon`.
3. **Nothing rewrote links on the native path.** `sanitizeHtml` does it for markup widgets;
   natively mapped pages kept the source's absolute URLs, so every nav item, breadcrumb and
   CTA sent the visitor back to the site being cloned. New `applyLinkMap` in `assets.ts`,
   called from the pipeline beside `applyImageMap`: 57 links across 11 pages.
4. **Elementor's two non-neutral container defaults.** Rule 6 above. This was most of the
   number: mean **35.6% → 22.0%**, heights from 1.08–1.39× down to 0.95–1.08×.

**Measured on `turnkeyinfotech.live/vertex`, 11 pages, both modes the same day** — the floor
on this site is 15.5% even in `exact` (big re-encoded product photos), so the real cost of
going native is 6.5 points, not 22. Full table under Fidelity modes. `about` came out
*better* native than `exact`; `contact` and the blog posts within 2–4 points; the two
product pages and the slider-driven home page carry the rest.

**A fix I tried and reverted, because the measurement said no:** marking absolutely
positioned elements so their Elementor wrapper stops being a containing block. It is a real
bug (written up under "What native widgets cannot do") but the blanket rule broke more than
it fixed — contact 7.7% → 21.7% — because for a heading or image widget the wrapper *is* the
positioned element. Reverted in the same session and re-measured to confirm the numbers came
back.

**Two tools, because the mapper was the slowest thing here to iterate on** — every change
otherwise meant a full clone against a live site:

- `tools/capture-fixture.ts <url> <slug> <dir>` writes one page's captured sections to JSON.
- `tools/map-report.ts <fixture> [mode] [--tree]` replays them through the mapper and prints
  the decisions and the widget tree. Milliseconds instead of minutes.
- `tools/run-clone.ts <spec.json>` runs the real pipeline from a spec, for the measurement
  pass. The UI is still the product's only interface; this is for rule 3.

Tests 103 → 109. `exact` is **still the default** — switching it is a product decision, not
a measurement one — but `auto` is now the mode to choose when the point is to edit the page,
and on a hand-written site it is close.

**Still open:** the home page (41.8%, 0.69× height) is the one page `auto` handles badly,
and it is the one page with a carousel. The absolute-positioning bug above. And the Vertex
clone's `exact`-mode floor of 15.5% has not been explained beyond "photography" — worth half
an hour with the diff image before anyone quotes 4.5% as this engine's number.

## 2026-10-14 — "The password doesn't work": a blank field, read as a default

A clone built through the UI would not accept `admin` / `12345678`. Nothing was broken. The
form's Admin password field was left blank, which means *generate one*, and that site got
`1YzjGjciqOKBDW8j` — recovered from `out/jobs/<id>.log` and confirmed with `wp_check_password`
against the database, which also showed `12345678` was never valid there.

The misreading is the part worth keeping: CLAUDE.md said "**Every** local site uses `admin` /
`12345678`", which describes six installs set by hand on 2026-10-13 but reads as a standing
project default covering sites created afterwards. Corrected under Environment facts, together
with the recovery command and the note that the log records what was *attempted* — so a
recovered password is confirmed against the database, not the log.

No code changed.

## 2026-10-14 — Every hero was an HTML block in `auto`; now the only markup left is the form

The user opened a cloned page in Elementor and got boxes of code. `auto` was the right mode
for that, but it was barely better than `exact`: **every page's hero fell back to markup**, and
the hero is the one band anyone wants to edit. Four separate causes, found by printing the
per-section decisions rather than reading the code.

| | before | after |
|---|---|---|
| home | 41.0%, hero as HTML | **37.9%**, all native |
| services | 29.2%, hero as HTML | **22.7%** |
| articles | 39.2%, hero as HTML | 48.7% |
| about | 34.6%, hero as HTML | **11.0%** |
| contact | 23.6%, 2 bands as HTML | **2.1%** |

Mean 33.5% → 24.6%, and HTML widgets across the whole site went from one per page to **one
in total** — the contact `<form>`, which is correct, because Elementor's form widget is Pro.

1. **Two-stop gradients are expressible and were being thrown away.** `map.ts` reported every
   gradient as unmapped on the grounds that "Elementor's free tier has no field for an
   arbitrary gradient". It has a two-stop one. `toElementorGradient` reduces first-and-last
   stop, which for Tailwind's `from-x via-x to-transparent` loses nothing because the middle
   stop repeats the first colour. A px-stop or repeating gradient is still reported — a dot
   texture reduced to two stops would be a flat wash.
2. **A decorative loss counted as much as a lost paragraph.** The sub-page heroes are a
   heading, a paragraph and one `absolute inset-0 opacity-10` dot overlay: 1 lost of 3 scores
   0.33, over the 0.25 threshold. So a texture nobody can see cost four heroes their
   editability. `unmapped` entries now carry `decorative` (no text, no image) and score at
   `DECORATIVE_WEIGHT` 0.25.
3. **Background video**, and **4. the `display: contents` and text-colour traps** — written up
   under "Native widgets wear the source's classes" and "What native widgets cannot do",
   because each is a rule worth knowing before touching `map.ts` again.

**A regression I introduced and caught by measuring:** lifting the gradient onto the container
left `background_background` out of `PRESENTATION_KEYS`, so Elementor's (0,3,0) rule beat the
cloned sheet's (0,2,0) and a near-transparent overlay replaced the hero's dark background.
Every background key now defers to the stylesheet — except a background *video*, which no
stylesheet can reinstate, since the element it came from is gone.

**Also fixed:** `applyMediaMap` first pointed the hero video at `rewriteAsset`'s output, which
is a path relative to the *stylesheet*. Correct in CSS, 404 in an Elementor setting, where the
browser resolves against the page URL. It now writes the absolute theme URL.

Tests 80 → 100. Verified in the Elementor editor, not just by diff: clicking the home hero
headline opens **Edit Heading** with a Title field, where it opened **Edit HTML** before.

**Still open:** `articles` went 39.2% → 48.7%, the one page that got worse. Its content is all
present; the diff is cumulative vertical drift down a 9-card grid, so every pixel below the
first row counts as different. Not diagnosed.

**`exact` is still the default.** `auto` is now the mode to choose when the point is to edit
the page, and it is no longer a big fidelity sacrifice — but changing the default is a product
decision, not a measurement one.

## 2026-10-14 — The test site has five pages, not one: SPA discovery and client-side capture

The user said the navbar links open real pages when clicked. They were right, and two earlier
entries here said the opposite. Checked in Chrome rather than argued: `GET /services` is
Vercel's 404 (79 bytes, `404: NOT_FOUND`), but clicking Services renders "Our Legal Services"
with 1275 characters of content. All five routes verified real; details under Known
constraints. A React SPA on Vercel with no rewrite rule — the routes live in the router, and
the server knows only `/`.

**Why this matters more than a miscount:** the obvious feature request — a field for naming
sub-pages — would have produced four WordPress pages each containing Vercel's 404, and every
existing check would have passed them. `withPage` opens a fresh browser context per URL and
`goto`s it, so an explicitly named route fails exactly as discovery does.

**Built, and verified against the live site.** One URL in, five pages out:

```
Rendered the entry page: 33 link(s) in the DOM, 4 same-site page route(s).
Found 5 page(s).
 ✓ Reached /services as a client-side route.   h1 "Our Legal Services"
 ✓ Reached /articles as a client-side route.   h1 "Legal Insights & Articles"
 ✓ Reached /about    as a client-side route.   h1 "About 10K Legal Solutions"
 ✓ Reached /contact  as a client-side route.   h1 "Contact Our Legal Experts"
```

1. **Discovery renders the entry page** when the static crawl ends with one page and an empty
   queue, and takes the routes from the DOM. Playwright is imported lazily so the normal path
   does not pay for it. Skipped when the user named pages — they have answered the question.
2. **Capture reaches a route the server will not serve**, with the two guards above.
3. **Explicitly named pages survive a 404 in discovery**, and only those: a page the *crawl*
   proposed is still dropped on an HTTP error. The permission comes from the user naming it.
4. **UI** — repeatable "Additional pages" rows with `+` / `−` under Website URL, kept in the
   draft. Rows are keyed by position, not value, or the input remounts on every keystroke and
   the caret jumps to the end.
5. Tests 66 → 80.

**The correction to the previous entry's plan:** it claimed `crawl.urls` "has always been
honoured". It has not — the field existed in `shared/clone.ts`, was hardcoded to `[]` in
`ui/src/types.ts`, and was read by **no server code at all**; the page list actually travels
as `selectedPages` on the clone request. `crawl.urls` is now genuinely wired, into
`discoverPages` from both `routes/clone.ts` and `pipeline.ts`. Worth the habit: grep for a
field's readers before calling it supported.

**Known limits, both deliberate:**
- Routes are reached by **one hop from the entry page**. A page linked only from some other
  page needs a path through the click graph, which this does not walk. Covers this site.
- A row the user types is resolved and sent even if it looks like nonsense, because almost any
  string is a valid relative path and "half-typed" cannot be distinguished from "odd but
  real". Capture rejects what is not there, with a warning in the job log — a visible failure
  rather than a row that silently vanishes from the form.

**Still unverified, and unchanged from 2026-10-13:** `runClone()` end to end. This session
drove `discoverPages` and `openCaptureSession` directly against the live source; provisioning,
assets, theme, pages and compare were not exercised. A clean clone into a fresh slug and empty
database remains the thing that would close it — and it is now worth doing, because there are
five pages to clone rather than one.

## 2026-10-13 — Editable clones: native widgets that wear the source's classes

Opening a cloned page in Elementor showed four HTML widgets full of code, because `exact` mode
makes each band one markup widget. Asked for block-wise editing instead. Rather than just
switching the default to `editable` — which looked far worse — the native mapper was changed
so its widgets are painted by the source's own stylesheet.

- **`extract.ts` keeps the `class` attribute**, and `simplify.ts` carries a folded wrapper's
  classes onto the child that replaces it.
- **`map.ts` hands them to Elementor**, under `_css_classes` for widgets and `css_classes` for
  containers — a distinction that costs an afternoon to find because the wrong key fails
  silently. Competing computed-style settings are stripped (`PRESENTATION_KEYS`) so the real
  stylesheet outranks the approximation, and containers are forced to `content_width: full`
  so Elementor's `.e-con-inner` stops breaking every grid.
- **Inline SVG is no longer skipped during extraction.** It was in `SKIP_TAGS`, so every icon
  on the page was silently deleted — the test page's feature lists and service cards rendered
  as empty coloured circles. SVG is now captured whole (never descended into, 12KB cap) and
  emitted as a small HTML widget, which keeps everything around it natively editable.
- Tests 59 → 66, covering both setting keys, the strip, the no-classes fallback, the icon
  widget, and the blocklist that stops Elementor being handed its own classes back.
- UI: the fidelity dropdown now describes what each mode means for editing, not just looks.

**Measured, three ways** (0.0% noise floor): `exact` 4.5% / 1.00× / 0 editable widgets;
`auto` 41% / 1.02× / 65; `editable` 50% / 0.91× / 69. Progress within the session on the
native path: 65% → 55% → 50%, and 41% for `auto`.

**The honest conclusion, recorded because it will come up again:** there is no mode that is
both pixel-faithful and fully editable, and the remainder is not a bug queue. Section
background images and video have no free-tier widget — the source paints them with an
absolutely positioned `object-cover` child and Elementor's wrapper sits in between. `auto` is
the right default for anyone who means to edit the page; `exact` for anyone who means to
reproduce it.

## 2026-10-13 — Launcher, credentials, and what "only one page" meant

Follow-up session. No engine code changed; two launcher scripts and three findings.

- **`start.bat` failed silently and looked like a dead app.** An instance left running from
  earlier held port 5174, so every double-click died instantly on `EADDRINUSE` — and that path
  ended in `goto end` with no `pause`, so the window closed before the error could be read.
  `start.bat` now checks the port first and offers to open the running instance instead,
  `pause`s on *any* failure, and says that closing the window stops the server (which is how
  the orphan got created). New `stop.bat` frees the port when the original window is gone.
- **All six local installs set to `admin` / `12345678`** at the user's request, verified against
  `wp_check_password` rather than trusting WP-CLI's exit code. Recorded under Environment facts
  along with the plain-text passwords in `out/jobs/`, which is where the previous random
  password was recovered from. **This applied to those six installs only** — it was later read
  as a project-wide default, which it is not; see Environment facts.
- **"It only cloned the home page" was diagnosed as not-a-bug. That diagnosis was wrong** —
  see 2026-10-14 below. The four navbar routes do return HTTP 404, but they render fine when
  clicked; "all four return HTTP 404 when rendered" conflated a path probe with a render.
  Two real limitations surfaced while establishing it, both still under Known constraints:
  discovery cannot see links in an SPA, and links to uncloned pages stay pointed at the source.

**Still unverified:** `runClone()` has not been run end to end since the fidelity work — the
clone was regenerated by driving its stages against the existing install, because resetting the
database and site folder was blocked. Provisioning, discovery, the menu build, the brand kit and
the image-quality path (the mu-plugin now installs before import, but the images were reused
from the previous run) have not been exercised. A clean clone into a fresh slug and empty
database would close that gap.

## 2026-10-13 — Clone fidelity: from unusable to 4.5%

A clone of `legal-iota-cyan.vercel.app` came out **8606px tall against the source's 3340**,
with the logo rendered at 1254px, the navbar stacked vertically, one whole section missing
and the hero split into three bands. Every existing check passed on it. Rebuilt the parts of
the engine that caused each of those, and added the check that would have caught them.

**Result: 4.5% of pixels differ, height within 0.2%, against a 0.0% noise floor.**

- **`exact` is the new default fidelity mode.** Bands keep their source markup and are styled
  by the source's own stylesheet. `editable` (all native widgets) and `auto` (the old
  behaviour) remain, chosen from a dropdown in the clone form. The translation table cannot
  express a CSS framework and pretending otherwise was the root of most of this.
- **`css.ts` flattens `@layer`.** Cascade layers lose to unlayered rules unconditionally, and
  WordPress/Elementor ship unlayered CSS — so a Tailwind v4 source was outranked wholesale.
  This one bug alone accounted for the giant logo and most of the broken chrome.
- **`CapturedShell`**: the wrapper chain around the bands is captured and reopened in
  `header.php`/`footer.php`, and Elementor's own wrapper divs are set to `display: contents`,
  so ancestor-dependent CSS keeps matching.
- **`simplify.ts` rewritten twice over.** Landmarks (`section`, `nav`, `main`, …) are no longer
  folded away, and bands must be *stacked* — a row of cards is one band, not four discarded
  slivers. Band detection on the test page now reproduces its structure exactly: nav, four
  sections, footer.
- **`map.ts`**: `display: grid` is laid out as a row (it was defaulting to a column, which is
  why the page tripled in height), inner containers get their real width share (the code wrote
  a literal `size: 0`), background images survive a background colour, and gradients are
  reported rather than dropped.
- **`compare.ts`** is new: screenshots the clone, diffs it against the source with pixelmatch,
  and reports `heightRatio` and `difference` per page in the result panel.
- **`extract.ts` freezes motion** before every screenshot. Without it the page's two background
  videos reported 18% difference between two shots of the same page, making the metric useless.
- Images: every `srcset`/`<picture>` candidate is localised, not just `currentSrc`; video,
  audio and `poster` too.
- Tests 29 → 59. The clone engine had none, which is how all of this shipped.

**Four things WordPress does to cloned content, all now disabled:** Elementor's kit enqueues
Google Fonts (its Inter was 7% wider than the locally-installed one the source asks for — the
footer paragraph wrapped onto a fourth line and shifted everything below it down 23px); emoji
become `<img>`; JPEGs are re-encoded at 82% and anything over 2560px is shrunk; Hello
Elementor prints a duplicate page title. The image filters live in a **must-use plugin**,
because importing happens before the generated theme exists.

**Found by driving the result, not by reading code:** the menu came out empty because
`extractMenu` only recognised `<ul>` navigation and this nav is bare `<a>` tags in a flex row.
Those are now read into a real WordPress menu — but the markup is deliberately *not* swapped
for `wp_nav_menu()`, which would replace a nav that renders perfectly with `<ul><li><a>` that
does not.

## 2026-10-12 — Phase 5: starter templates

- Five templates in `server/templates/`: dental clinic, law firm, restaurant/café,
  fitness studio, trades. Each is a complete 2–3 page brief with real copy, a palette
  and fonts. Picking one fills the form; business details are never overwritten.
- `templates/registry.ts` validates every file against the zod schema at load, so a
  broken template fails on startup rather than halfway through a build.
- Tests 21 → 29.

**Bug found by driving the UI, and it would have hit any existing user:** a draft saved
in `localStorage` under an older schema came back missing `plugins.premium`, and
`toPayload` called `.map()` on it. The Build button silently did nothing — no error in
the UI, just a console `TypeError`. Added `normalizeDraft()`, which merges any stored
draft against current defaults and guarantees one front page, plus six tests covering
the legacy shape and junk input.

Also replaced `window.confirm` in the template picker with an inline confirm: a native
modal blocks the page and reads as an error rather than a choice.

## 2026-10-12 — Phase 4: blocks, global kit, images, premium upload, verify

Closed every gap identified in the completeness audit.

- **Block library 4 → 10.** Added `testimonials-3col`, `pricing-3col`, `contact-split`,
  `faq-accordion`, `text-image-split`, `stats-row`.
- **Global kit applied** (`php/set-elementor-kit.php`, `elementor/kit.ts`): brand colours
  become Elementor global colours and the chosen fonts become global typography plus
  Theme Style body/h1–h6. Fonts previously had no effect at all. Verified live: the kit
  CSS carries `--e-global-color-*` and Google Fonts are enqueued for the chosen families.
- **Images** (`lib/media.ts`): image params are imported into the media library before
  compose, with the attachment id written alongside the URL so WordPress emits `srcset`.
  Logo support added, with custom CSS capping its height.
- **Premium plugin upload** (`routes/plugins.ts` + `PremiumPlugins.tsx`): upload, list,
  tick and delete `.zip` files; the form now actually sends them.
- **Verify phase** (`lib/verify.ts`): every page is fetched after the build and checked
  for HTTP 200, PHP notices leaking into markup, and a non-zero widget count. Results
  appear as a badge per page in the result panel.
- **Default content removed** — Sample Page, Privacy Policy and Hello world! are deleted.
- Tests 11 → 15.

**Four problems found by actually running it:**
1. `price-table` is a **Pro stub**, so the originally planned pricing block would have
   rendered an upgrade prompt. Rebuilt from free widgets, and a test now enforces the
   Pro-widget blocklist.
2. `wp media import <url>` fails for any URL without a file extension (Unsplash, most
   CDNs) — WordPress infers type from the filename, so a valid JPEG is rejected as
   "not allowed to upload this file type". Now downloaded first and named from the
   `Content-Type` header.
3. **Bug caught by a new test:** `instantiate` stripped *every* `id` key to regenerate
   element ids, which also wiped the attachment id inside image settings. It now only
   regenerates ids on nodes that declare `elType`.
4. Rebuilds duplicated media (`hero.jpg`, `hero-2.jpg`, …). Existing attachments are
   now reused; verified the attachment count is unchanged across a rebuild.

## 2026-10-12 — Phases 1–3: provisioning, Elementor engine, browser form

- **Provisioning works end to end**: WordPress 7.1.3, Hello Elementor 3.5.1,
  Elementor 4.3.4, database, pretty permalinks, menu and front page.
- **Elementor engine works**: pages are composed from the block library and written
  through `php/set-elementor-data.php`. Four blocks so far: `hero-centered`,
  `features-3col`, `cta-banner`, `page-header`.
- **Browser form built**: brief editor with brand colour pickers, page management,
  a block picker, per-section content fields, and drag-reordering via dnd-kit.
  Build progress streams into the page over SSE; the result panel hands back the
  site URL, generated admin password and per-page Elementor edit links.
- Draft is kept in `localStorage` so a reload doesn't lose a half-filled form.
- 11 vitest tests cover composition, id uniqueness, brand resolution and schema.

**Verified in the browser, not just by API:** filled the form by hand for
"Lotus Yoga Studio", clicked Build, and got a working site. Separately confirmed
the Elementor editor opens a generated page and lists Heading / Text Editor /
Button as native editable widgets — the pass/fail gate for the whole JSON approach.

**Four real bugs found and fixed along the way:**
1. `wp core download` is unusable on Windows. PHP's `PharData` truncates tar paths
   at the 100-byte ustar `name` field; WordPress ships paths past that (the
   php-ai-client provider interfaces), so extraction produced a filename ending in
   `.` which Windows refuses to create. Its `tar xz` fallback is also unreliable
   because GNU tar can shadow bsdtar on PATH. Replaced with `lib/wpcore.ts`:
   fetch `latest.zip`, unpack with `C:\Windows\System32\tar.exe` by absolute path.
   The archive is cached in `out/` so repeat builds skip the 37MB download.
2. PHP's default 128M `memory_limit` killed WP-CLI mid-extract. Every WP-CLI call
   now passes `-d memory_limit=-1`.
3. `C:\xampp\mysql\bin` is not on PATH, which would have made every `wp db`
   command fail. The wrapper injects it.
4. `wp rewrite structure --hard` re-invokes WP-CLI without quoting the phar path
   and died on the space in "C:\All Project". Two fixes: the phar now installs to
   `%LOCALAPPDATA%\wp-site-builder\` (space-free), and `.htaccess` is written
   directly rather than via the subprocess.

## 2026-10-12 — Phase 0: foundation, Doctor panel, launcher

- Scaffolded the project: Fastify server, React/Vite/Tailwind UI, `start.bat` launcher.
- Built `lib/env.ts`, `lib/services.ts`, `lib/wpcli.ts`, `lib/doctor.ts`, `lib/jobs.ts`,
  and the `/api/doctor` + `/api/jobs` routes.
- Doctor panel ships with self-healing actions: install WP-CLI, start Apache, start MariaDB.
  Verified live — WP-CLI 2.12.0 downloaded through the UI's fix action, all checks green.
- **Scope changes requested mid-session:** dropped the Anthropic SDK (builder is fully
  deterministic), and replaced the planned CLI with a browser UI. `commander`, `ora`,
  and `picocolors` were never installed as a result.
- **Broke and fixed:** a constructor parameter property in `WpCliError` crashed Node's
  strip-only TypeScript loader (`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`). Fields are now declared
  and assigned explicitly; `erasableSyntaxOnly` is on to catch recurrences.
- **Found and fixed:** `C:\xampp\mysql\bin` is absent from PATH, which would have made every
  `wp db` command fail during provisioning. The WP-CLI wrapper now injects it.
- **Discovered:** XAMPP's Apache runs PHP 8.0.30 (EOL) while the CLI uses PHP 8.3.31. Surfaced
  as a Doctor warning rather than hidden, since the served site runs on the older one.
