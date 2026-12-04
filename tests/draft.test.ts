import { describe, expect, it } from "vitest";
import {
  emptyBrief,
  emptyCloneDraft,
  normalizeCloneDraft,
  normalizeDraft,
  resolveExtraPages,
  toClonePayload,
  toPayload,
  type CloneDraft,
} from "../ui/src/types.ts";

describe("normalizeDraft", () => {
  it("repairs a draft saved before premium plugins existed", () => {
    // This exact shape crashed the Build button: toPayload called
    // draft.plugins.premium.map() on undefined.
    const legacy = {
      site: { name: "Old", slug: "old", adminEmail: "a@b.com" },
      plugins: { free: ["elementor"] },
      pages: [{ uid: "p1", title: "Home", slug: "home", isFrontPage: true, sections: [] }],
    };
    const draft = normalizeDraft(legacy);

    expect(draft.plugins.premium).toEqual([]);
    expect(() => toPayload(draft)).not.toThrow();
  });

  it("fills in fields added after the draft was saved", () => {
    const draft = normalizeDraft({ site: { name: "X" } });
    expect(draft.site.logoUrl).toBe("");
    expect(draft.site.adminUser).toBe("admin");
    expect(draft.brand.colors.primary).toMatch(/^#[0-9A-Fa-f]{6}$/);
    expect(draft.menu.location).toBe("menu-1");
  });

  it("keeps the values a stored draft does have", () => {
    const draft = normalizeDraft({
      site: { name: "Kept", slug: "kept", adminEmail: "me@example.com" },
      brand: { colors: { primary: "#ABCDEF" } },
      theme: "astra",
    });
    expect(draft.site.name).toBe("Kept");
    expect(draft.site.adminEmail).toBe("me@example.com");
    expect(draft.brand.colors.primary).toBe("#ABCDEF");
    expect(draft.theme).toBe("astra");
  });

  it("guarantees exactly one front page", () => {
    const draft = normalizeDraft({
      pages: [
        { title: "A", slug: "a", isFrontPage: false, sections: [] },
        { title: "B", slug: "b", isFrontPage: false, sections: [] },
      ],
    });
    expect(draft.pages.filter((page) => page.isFrontPage)).toHaveLength(1);
    expect(draft.pages[0]!.isFrontPage).toBe(true);
  });

  it("survives junk without throwing", () => {
    for (const junk of [null, undefined, 42, "nope", [], {}]) {
      expect(() => normalizeDraft(junk)).not.toThrow();
      expect(normalizeDraft(junk).pages.length).toBeGreaterThan(0);
    }
  });

  it("gives sections a uid so drag-reordering has stable keys", () => {
    const draft = normalizeDraft({
      pages: [
        {
          title: "Home", slug: "home", isFrontPage: true,
          sections: [{ block: "hero-centered", content: {} }],
        },
      ],
    });
    expect(draft.pages[0]!.sections[0]!.uid).toBeTruthy();
  });
});

describe("toPayload", () => {
  it("converts premium zip names into the shape the server expects", () => {
    const draft = emptyBrief();
    draft.plugins.premium = ["elementor-pro.zip"];
    expect(toPayload(draft).plugins.premium).toEqual([{ zip: "elementor-pro.zip" }]);
  });

  it("omits an empty admin password so the server generates one", () => {
    expect(toPayload(emptyBrief()).site.adminPassword).toBeUndefined();
  });
});

/**
 * The extra-pages rows on the clone form.
 *
 * `toClonePayload` hardcoded `urls: []`, so the clone spec's page list had
 * never once been reachable from the UI — the field existed on both sides and
 * nothing joined them.
 */
describe("clone draft: extra pages", () => {
  const base = (): CloneDraft => ({
    ...emptyCloneDraft(),
    sourceUrl: "https://example.com/",
    targetPath: String.raw`C:\xampp\htdocs\x`,
    dbName: "wp_x",
  });

  it("defaults to no extra pages", () => {
    expect(emptyCloneDraft().extraPages).toEqual([]);
  });

  it("repairs a draft saved before the field existed", () => {
    // The brief form's equivalent bug killed the Build button silently.
    const draft = normalizeCloneDraft({ sourceUrl: "https://example.com/" });
    expect(draft.extraPages).toEqual([]);
    expect(() => toClonePayload(draft)).not.toThrow();
  });

  it("drops junk entries from a stored draft", () => {
    const draft = normalizeCloneDraft({
      sourceUrl: "https://example.com/",
      extraPages: ["/services", 42, null, "/about"],
    });
    expect(draft.extraPages).toEqual(["/services", "/about"]);
  });

  it("resolves paths against the source URL", () => {
    const urls = resolveExtraPages({ ...base(), extraPages: ["/services", "about"] });
    expect(urls).toEqual([
      "https://example.com/services",
      "https://example.com/about",
    ]);
  });

  it("keeps a full URL as given, and sends each page once", () => {
    const urls = resolveExtraPages({
      ...base(),
      extraPages: ["https://example.com/services", "/services"],
    });
    expect(urls).toEqual(["https://example.com/services"]);
  });

  it("ignores a blank row instead of failing the submit", () => {
    // An empty row is what a fresh click of "+ Add page" leaves behind, and it
    // must not make the whole spec invalid.
    const urls = resolveExtraPages({ ...base(), extraPages: ["", "   ", "/ok"] });
    expect(urls).toEqual(["https://example.com/ok"]);
  });

  it("sends an unrecognisable row as a page rather than silently judging it", () => {
    // Deliberate: almost any string is a valid *relative* path, so "half-typed"
    // and "a real path with odd characters" cannot be told apart here. Such a
    // row is resolved and sent; capture renders it and skips it if nothing is
    // there, which is a visible warning in the job log rather than a row that
    // vanished from the form for reasons the user cannot see.
    const urls = resolveExtraPages({ ...base(), extraPages: ["htt"] });
    expect(urls).toEqual(["https://example.com/htt"]);
  });

  it("sends nothing when the source URL is still empty", () => {
    const urls = resolveExtraPages({ ...base(), sourceUrl: "", extraPages: ["/services"] });
    expect(urls).toEqual([]);
  });

  it("puts them in the payload the server reads", () => {
    const payload = toClonePayload({ ...base(), extraPages: ["/services"] });
    const crawl = payload.crawl as { urls: string[] };
    expect(crawl.urls).toEqual(["https://example.com/services"]);
  });
});
