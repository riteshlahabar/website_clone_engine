/**
 * Works out which pages a site has, before anything is captured.
 *
 * Discovery runs on plain `fetch` + cheerio rather than the browser: finding
 * links does not need a render, and launching Chromium per candidate would
 * make a twenty-page crawl take minutes. The capture phase pays for the
 * browser once it knows what is worth loading.
 *
 * Two sources are combined — `sitemap.xml`, which is authoritative when a site
 * publishes one, and a breadth-first walk of same-site links, which is the
 * fallback. Results are capped, because "clone this site" on a shop with
 * 4,000 product pages is never what anyone means.
 */
import * as cheerio from "cheerio";
import { DESKTOP_UA } from "./extract.ts";
import type { JobLogger } from "../lib/jobs.ts";
import type { DiscoveredPage } from "../shared/clone.ts";

/** Query parameters that identify a campaign, not a distinct page. */
const TRACKING_PARAMS = [
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
  "fbclid", "gclid", "mc_cid", "mc_eid", "ref", "_ga",
];

/** Paths that are never a content page on a WordPress-shaped site. */
const SKIP_PATH = /\/(wp-admin|wp-login|wp-json|xmlrpc\.php|feed|cart|checkout|my-account)(\/|$)/i;

/** Extensions that are assets or downloads rather than pages. */
const SKIP_EXTENSION =
  /\.(jpe?g|png|gif|webp|avif|svg|ico|css|js|mjs|json|xml|txt|pdf|zip|gz|rar|mp4|webm|mp3|wav|woff2?|ttf|eot|docx?|xlsx?|pptx?)$/i;

/**
 * Canonical form of a URL, so the same page found by three routes counts once.
 * Drops the fragment and tracking parameters, lowercases the host, and removes
 * a trailing slash from everything but the root.
 */
export function normalizeUrl(input: string, base?: string): string | null {
  let parsed: URL;
  try {
    parsed = base ? new URL(input, base) : new URL(input);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

  parsed.hash = "";
  for (const param of TRACKING_PARAMS) parsed.searchParams.delete(param);
  parsed.hostname = parsed.hostname.toLowerCase();
  // `/vertex/index.html` and `/vertex/` are one page. Folding the directory
  // index away before the trailing slash goes means both reach the same key.
  parsed.pathname = parsed.pathname.replace(/\/index\.(html?|php)$/i, "/");
  if (parsed.pathname !== "/" && parsed.pathname.endsWith("/")) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  }
  // Sort the remaining query so ?a=1&b=2 and ?b=2&a=1 are one page.
  parsed.searchParams.sort();
  return parsed.toString();
}

/** `www.example.com` and `example.com` are the same site for our purposes. */
function sameSite(a: URL, b: URL): boolean {
  const strip = (host: string) => host.replace(/^www\./i, "").toLowerCase();
  return strip(a.hostname) === strip(b.hostname);
}

/** Is this URL worth fetching as a page at all? */
export function isCrawlable(url: string, origin: URL): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!sameSite(parsed, origin)) return false;
  if (SKIP_PATH.test(parsed.pathname)) return false;
  if (SKIP_EXTENSION.test(parsed.pathname)) return false;
  return true;
}

/**
 * A WordPress page slug derived from the URL path.
 *
 * The whole path becomes the slug (`/services/pricing` → `services-pricing`)
 * rather than just the last segment, because last segments collide constantly
 * on real sites and a collision would silently overwrite a page. Internal
 * links are rewritten from an explicit URL map, so slug shape costs nothing.
 */
export function slugForUrl(url: string, stripPrefix = "/"): string {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url;
  }
  // A clone of `/vertex/` should yield `about`, not `vertex-about`: the folder
  // the clone started in is not part of any page's identity within it.
  if (stripPrefix !== "/" && pathname.startsWith(stripPrefix)) {
    pathname = pathname.slice(stripPrefix.length);
  }
  const slug = pathname
    .toLowerCase()
    .replace(/\.(html?|php|aspx?)$/i, "")
    .split("/")
    .filter(Boolean)
    .join("-")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "home";
}

type RobotsRules = {
  disallow: string[];
  allow: string[];
  sitemaps: string[];
};

/**
 * A deliberately small robots.txt reader: the `*` group plus any group naming
 * us, with `*` and `$` wildcards. Enough to honour a site's stated wishes
 * without pulling in a parser dependency.
 */
export function parseRobots(text: string): RobotsRules {
  const rules: RobotsRules = { disallow: [], allow: [], sitemaps: [] };
  let applies = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const [rawKey, ...rest] = line.split(":");
    const key = (rawKey ?? "").trim().toLowerCase();
    const value = rest.join(":").trim();
    if (!value && key !== "disallow") continue;

    if (key === "user-agent") {
      applies = value === "*" || /claude|wp-site-builder/i.test(value);
      continue;
    }
    if (key === "sitemap") {
      rules.sitemaps.push(value);
      continue;
    }
    if (!applies) continue;
    if (key === "disallow" && value) rules.disallow.push(value);
    if (key === "allow" && value) rules.allow.push(value);
  }
  return rules;
}

/** Does a robots pattern match this path? Supports `*` and a trailing `$`. */
function matchesPattern(pattern: string, pathname: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const escaped = body
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}${anchored ? "$" : ""}`).test(pathname);
}

/** robots.txt allows the longest matching rule to win, Allow breaking ties. */
export function robotsAllows(rules: RobotsRules, url: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return true;
  }
  const longest = (patterns: string[]) =>
    patterns
      .filter((pattern) => matchesPattern(pattern, pathname))
      .reduce((best, pattern) => Math.max(best, pattern.length), -1);

  const disallowed = longest(rules.disallow);
  if (disallowed < 0) return true;
  return longest(rules.allow) >= disallowed;
}

/** A fetched document, plus the URL the response actually came from. */
type Fetched = { text: string; finalUrl: string };

/**
 * Fetch a URL as text, reporting where the response came from.
 *
 * The final URL is what relative links must resolve against. A bare directory
 * path redirects — `/vertex` to `/vertex/` — and resolving `about.html`
 * against the pre-redirect form gives `/about.html`: one directory too high,
 * and a 404 for every link on the page.
 */
async function fetchText(url: string, timeoutMs = 20_000): Promise<Fetched | null> {
  try {
    const response = await fetch(url, {
      headers: { "user-agent": DESKTOP_UA, accept: "*/*" },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "follow",
    });
    if (!response.ok) return null;
    // A hand-built Response carries no `url`, so fall back to the request's.
    return { text: await response.text(), finalUrl: response.url || url };
  } catch {
    return null;
  }
}

/** The directory a URL lives in: `/vertex/about.html` → `/vertex/`. */
function directoryOf(url: string): string {
  const { pathname } = new URL(url);
  return pathname.endsWith("/") ? pathname : pathname.replace(/[^/]*$/, "");
}

/** Follow a sitemap, including a sitemap index pointing at more sitemaps. */
async function collectSitemap(
  url: string,
  depth: number,
  seen: Set<string>,
): Promise<string[]> {
  if (depth > 2 || seen.has(url)) return [];
  seen.add(url);

  const fetched = await fetchText(url);
  if (!fetched) return [];

  const $ = cheerio.load(fetched.text, { xmlMode: true });
  const nested = $("sitemap > loc").map((_, el) => $(el).text().trim()).get();
  const pages = $("url > loc").map((_, el) => $(el).text().trim()).get();

  const results = [...pages];
  for (const child of nested) {
    results.push(...(await collectSitemap(child, depth + 1, seen)));
  }
  return results;
}

/** Extract same-site page links from a fetched HTML document. */
function linksFrom(html: string, pageUrl: string, origin: URL): string[] {
  const $ = cheerio.load(html);
  const found: string[] = [];
  $("a[href]").each((_, element) => {
    const href = $(element).attr("href");
    if (!href) return;
    const normalized = normalizeUrl(href, pageUrl);
    if (normalized && isCrawlable(normalized, origin)) found.push(normalized);
  });
  return [...new Set(found)];
}

export type DiscoverOptions = {
  maxPages: number;
  respectRobots: boolean;
  /**
   * Pages named explicitly by the user, absolute or relative to the source.
   *
   * These are kept even when fetching them fails. A client-side router's
   * routes are frequently unknown to the server — the user clicked the link
   * and saw the page, and a 404 from a path probe does not outrank that. The
   * capture phase renders them and is the thing that decides whether a page is
   * really there.
   */
  extraUrls?: string[];
};

/**
 * A readable title for a page whose HTML we could not fetch.
 * `/about-us` → "About Us".
 */
export function titleFromUrl(url: string): string {
  const slug = slugForUrl(url);
  if (slug === "home") return "Home";
  return slug
    .split("-")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * Same-site page links from a rendered copy of the entry page.
 *
 * Only called when the static crawl found nothing to follow, because it costs
 * a Chromium launch. Playwright is imported lazily for the same reason: the
 * common path should not pay for it.
 */
async function renderedSeeds(
  startUrl: string,
  origin: URL,
  logger: JobLogger,
): Promise<string[]> {
  const { launchBrowser, renderedLinks } = await import("./extract.ts");
  let browser;
  try {
    browser = await launchBrowser();
  } catch (error) {
    logger.warn(
      `Could not start a browser to look for client-side routes: ` +
        `${error instanceof Error ? error.message : error}`,
    );
    return [];
  }
  try {
    const hrefs = await renderedLinks(browser, startUrl);
    const seeds = [...new Set(hrefs)]
      .map((href) => normalizeUrl(href))
      .filter((href): href is string => href !== null && isCrawlable(href, origin))
      .filter((href) => href !== startUrl);
    logger.log(
      `Rendered the entry page: ${hrefs.length} link(s) in the DOM, ` +
        `${seeds.length} of them same-site page route(s).`,
    );
    return seeds;
  } catch (error) {
    logger.warn(
      `Rendering the entry page failed: ${error instanceof Error ? error.message : error}`,
    );
    return [];
  } finally {
    await browser.close();
  }
}

/**
 * Find the pages to clone, starting from one URL.
 *
 * The starting URL is always first and always the front page, whatever
 * discovery turns up afterwards.
 */
export async function discoverPages(
  sourceUrl: string,
  options: DiscoverOptions,
  logger: JobLogger,
): Promise<DiscoveredPage[]> {
  const start = normalizeUrl(sourceUrl);
  if (!start) throw new Error(`"${sourceUrl}" is not a usable URL.`);
  const origin = new URL(start);

  logger.step(`Discovering pages on ${origin.hostname}…`);

  let rules: RobotsRules = { disallow: [], allow: [], sitemaps: [] };
  const robots = await fetchText(new URL("/robots.txt", origin).toString());
  if (robots) {
    rules = parseRobots(robots.text);
    logger.log(
      `robots.txt: ${rules.disallow.length} disallow rule(s), ` +
        `${rules.sitemaps.length} sitemap reference(s).`,
    );
  } else {
    logger.log("No robots.txt — treating the whole site as crawlable.");
  }

  const allowed = (url: string): boolean =>
    !options.respectRobots || robotsAllows(rules, url);
  if (!options.respectRobots) {
    logger.warn("robots.txt is being ignored at your request.");
  }

  // Sitemaps first: a site that publishes one is telling us its page list.
  const sitemapCandidates = [
    ...rules.sitemaps,
    new URL("/sitemap.xml", origin).toString(),
    new URL("/sitemap_index.xml", origin).toString(),
    new URL("/wp-sitemap.xml", origin).toString(),
  ];
  const fromSitemap: string[] = [];
  const seenSitemaps = new Set<string>();
  for (const candidate of sitemapCandidates) {
    if (fromSitemap.length >= options.maxPages * 3) break;
    const urls = await collectSitemap(candidate, 0, seenSitemaps);
    if (urls.length > 0) {
      logger.log(`Sitemap ${candidate} listed ${urls.length} URL(s).`);
      fromSitemap.push(...urls);
    }
  }

  const queue: Array<{ url: string; depth: number; explicit?: boolean }> = [
    { url: start, depth: 0 },
  ];
  const enqueued = new Set<string>([start]);

  // The user's own list goes in before the sitemap's, at depth 0, so it keeps
  // its place if the page cap cuts the crawl short. Resolved against the
  // source URL, so "/services" and a full URL both work.
  const explicit: string[] = [];
  for (const raw of options.extraUrls ?? []) {
    const normalized = normalizeUrl(raw.trim(), start);
    if (!normalized || enqueued.has(normalized)) continue;
    if (!isCrawlable(normalized, origin)) {
      logger.warn(`Ignoring "${raw}" — it is not a page on ${origin.hostname}.`);
      continue;
    }
    enqueued.add(normalized);
    explicit.push(normalized);
    queue.push({ url: normalized, depth: 0, explicit: true });
  }
  if (explicit.length > 0) {
    logger.log(`${explicit.length} page(s) named explicitly: ${explicit.join(", ")}`);
  }

  for (const raw of fromSitemap) {
    const normalized = normalizeUrl(raw);
    if (!normalized || enqueued.has(normalized)) continue;
    if (!isCrawlable(normalized, origin) || !allowed(normalized)) continue;
    enqueued.add(normalized);
    queue.push({ url: normalized, depth: 1 });
  }

  const pages: DiscoveredPage[] = [];
  const usedSlugs = new Set<string>();

  /**
   * The folder the clone started in, taken from the entry page's final URL.
   * The crawl is kept inside it, so cloning `/vertex/` cannot wander up into
   * `/` and drag in whatever else the host happens to serve.
   */
  let confineTo: string | null = null;

  /**
   * Record a page, assigning the front-page role and a collision-free slug.
   *
   * `url` is the canonical key; `documentUrl` is what gets loaded, and what
   * relative links and assets resolve against. They differ whenever the server
   * redirects, and it is the loadable form the rest of the clone needs.
   */
  const addPage = (url: string, documentUrl: string, depth: number, title: string): void => {
    const isFront = pages.length === 0;
    let slug = isFront ? "home" : slugForUrl(url, confineTo ?? "/");
    if (usedSlugs.has(slug)) slug = `${slug}-${pages.length + 1}`;
    usedSlugs.add(slug);
    pages.push({
      url: documentUrl,
      slug,
      title: title.slice(0, 180),
      depth,
      isFrontPage: isFront,
    });
  };

  // Fetched in batches rather than one at a time: measured against a real
  // eight-page site, sequential fetching took 27s because each request waits
  // out the last one's latency. The batch size is the concurrency bound, and
  // results are consumed in queue order so the page list stays deterministic.
  const BATCH_SIZE = 6;

  while (queue.length > 0 && pages.length < options.maxPages) {
    const remaining = options.maxPages - pages.length;
    const batch = queue
      .splice(0, Math.min(BATCH_SIZE, Math.max(remaining, 1)))
      .filter((entry) => allowed(entry.url));
    if (batch.length === 0) continue;

    const fetched = await Promise.all(
      batch.map(async (entry) => ({ entry, got: await fetchText(entry.url) })),
    );

    for (const { entry, got } of fetched) {
      if (pages.length >= options.maxPages) break;
      const { url, depth } = entry;
      const html = got?.text ?? null;
      // Where the response really came from, so relative links resolve from
      // the right directory even when the request was redirected.
      const documentUrl = got?.finalUrl ?? url;

      if (confineTo === null) {
        confineTo = directoryOf(documentUrl);
      } else if (!new URL(documentUrl).pathname.startsWith(confineTo)) {
        logger.warn(`Skipped ${url} — outside ${confineTo}, where the clone started.`);
        continue;
      }

      const unusable = html === null
        ? "could not be fetched"
        // A page that is really a file (served as PDF, say) has no markup to map.
        : !/<html|<body|<!doctype/i.test(html)
          ? "not an HTML page"
          : null;

      if (unusable !== null) {
        if (!entry.explicit) {
          logger.warn(`Skipped ${url} — ${unusable}.`);
          continue;
        }
        // Kept on the user's word. The server not serving the path says
        // nothing about whether a client-side router serves it.
        logger.log(
          `${url} — ${unusable}; keeping it, and capture will try in-page navigation.`,
        );
        addPage(url, documentUrl, depth, titleFromUrl(url));
        continue;
      }

      const $ = cheerio.load(html!);
      const title = ($("title").first().text() || "").trim() ||
        ($("h1").first().text() || "").trim() ||
        url;

      addPage(url, documentUrl, depth, title);

      for (const link of linksFrom(html!, documentUrl, origin)) {
        if (enqueued.has(link)) continue;
        enqueued.add(link);
        queue.push({ url: link, depth: depth + 1 });
      }
    }
  }

  // One page and nothing left to follow is the signature of a single-page app:
  // the server sent a shell, so there were no links in it to crawl. Render the
  // entry page once and ask the DOM instead. Skipped when the user supplied a
  // list, since they have already answered the question.
  if (pages.length === 1 && queue.length === 0 && explicit.length === 0) {
    logger.log(
      "Only the entry page was found and it links nowhere — looking for " +
        "client-side routes in the rendered page.",
    );
    const seeds = await renderedSeeds(start, origin, logger);
    for (const seed of seeds) {
      if (pages.length >= options.maxPages) break;
      if (enqueued.has(seed) || !allowed(seed)) continue;
      if (confineTo !== null && !new URL(seed).pathname.startsWith(confineTo)) continue;
      enqueued.add(seed);
      // Not fetched: these are the routes a static fetch cannot see, so a
      // fetch would only report the 404 that hid them in the first place.
      // Capture renders each one and skips whatever turns out not to exist.
      addPage(seed, seed, 1, titleFromUrl(seed));
    }
    if (seeds.length > 0) {
      logger.log(
        `Added ${pages.length - 1} client-side route(s); capture will confirm each one.`,
      );
    }
  }

  if (pages.length === 0) {
    throw new Error(
      `Found no crawlable pages at ${sourceUrl}. ` +
        `Check the URL loads in a browser, and that robots.txt does not block it.`,
    );
  }

  logger.success(
    `Found ${pages.length} page(s)` +
      (queue.length > 0 ? ` (stopped at the ${options.maxPages}-page cap).` : "."),
  );
  return pages;
}
