import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const LIVE_ORIGIN = "https://drawbound.onrender.com";

function read(relative: string): string {
  return readFileSync(path.join(ROOT, relative), "utf8");
}

describe("public site URL", () => {
  it("points canonical metadata, sitemap and robots at the Render host", () => {
    const layout = read("src/app/layout.tsx");
    const sitemap = read("public/sitemap.xml");
    const robots = read("public/robots.txt");

    expect(layout).toContain(`const SITE_URL = "${LIVE_ORIGIN}"`);
    expect(sitemap).toContain(`<loc>${LIVE_ORIGIN}/</loc>`);
    expect(sitemap).toContain(`<loc>${LIVE_ORIGIN}/vault</loc>`);
    expect(robots).toContain(`Sitemap: ${LIVE_ORIGIN}/sitemap.xml`);
  });

  it("does not keep a retired vercel.app origin in site links or docs", () => {
    const files = [
      "src/app/layout.tsx",
      "public/sitemap.xml",
      "public/robots.txt",
      "README.md",
      "docs/deployment.md",
      "render.yaml",
    ];
    for (const file of files) {
      expect(read(file), file).not.toMatch(/vercel\.app/i);
    }
  });
});
