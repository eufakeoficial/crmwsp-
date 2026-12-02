import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// VEN-01: the link that quotes.controller.ts sends by WhatsApp has to resolve to a page of the web
// app. Its path is read from the controller source, so the two cannot drift apart silently.
const QUOTES_CONTROLLER = fileURLToPath(new URL("../sales/quotes.controller.ts", import.meta.url));
const WEB_APP_DIR = fileURLToPath(new URL("../../../web/src/app", import.meta.url));
/** Folder of a dynamic route segment: `[token]`, `[...slug]`... */
const DYNAMIC_SEGMENT = /^\[.+\]$/;

/** Static path the controller puts before the token: `${webBase()}/q/${token}` gives "/q/". */
function customerLinkPath(): string {
  const source = readFileSync(QUOTES_CONTROLLER, "utf8");
  const paths = [...source.matchAll(/\$\{webBase\(\)\}(\/[a-z0-9/-]*)\$\{token\}/g)].map((match) => match[1] ?? "");
  const shapes = new Set(paths).size;
  if (shapes !== 1) throw new Error("quotes.controller.ts no longer builds the customer link as <webBase>/<path>/<token>: update this test");
  return paths[0]!;
}

/** Dynamic segment folders under the link's static path that render a page. */
function tokenPages(linkPath: string): string[] {
  const dir = linkPath
    .replace(/^\/|\/$/g, "")
    .split("/")
    .reduce((acc, segment) => join(acc, segment), WEB_APP_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && DYNAMIC_SEGMENT.test(entry.name) && existsSync(join(dir, entry.name, "page.tsx")))
    .map((entry) => entry.name);
}

describe("customer quote link (VEN-01)", () => {
  it("points to a page route of apps/web", () => {
    const pages = tokenPages(customerLinkPath());
    expect(pages, `${customerLinkPath()}<token> has no page under ${WEB_APP_DIR}`).not.toStrictEqual([]);
  });

  it("detects a link path without a page", () => {
    expect(tokenPages("/no-such-route/")).toStrictEqual([]);
    expect(tokenPages("/login/")).toStrictEqual([]);
  });
});
