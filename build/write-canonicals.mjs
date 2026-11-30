// Normalize canonical, hreflang alternate, and Open Graph URLs after Next.js
// static export. App Router layouts do not receive the current static pathname,
// so root metadata is inherited as "/" by pages that do not override it. The
// exported file path is authoritative and lets this step cover present and
// future filesystem-discovered routes.
import { readFileSync, readdirSync, writeFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import yaml from "js-yaml";
import { canonicalForRoute, routeForHtml } from "./canonical-utils.mjs";
import { holdWorkspaceLock } from "./workspace-lock.mjs";

holdWorkspaceLock("canonical URL normalization");
const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outDir = path.join(rootDir, "out");
const config = yaml.load(readFileSync(path.join(rootDir, "config", "site.yml"), "utf8"));
const defaultLang = config.site.default_language;
const languageCodes = readdirSync(path.join(rootDir, config.content.languages_dir))
  .filter((entry) => entry.endsWith(".json"))
  .map((entry) => entry.slice(0, -".json".length))
  .sort();

function collectHtmlFiles(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    return statSync(full).isDirectory()
      ? collectHtmlFiles(full)
      : entry.endsWith(".html") ? [full] : [];
  });
}

for (const file of collectHtmlFiles(outDir)) {
  const route = routeForHtml(outDir, file);
  const html = readFileSync(file, "utf8");
  const stripped = html
    .replace(/<link rel="canonical" href="[^"]*"\s*\/?>/gi, "")
    .replace(/<link rel="alternate" hrefLang="[^"]*" href="[^"]*"\s*\/?>/gi, "")
    .replace(/<meta property="og:url" content="[^"]*"\s*\/?>/gi, "");

  if (route === null) {
    writeFileSync(file, stripped);
    continue;
  }

  const canonicalUrl = canonicalForRoute(config.site.production_url, route);
  const alternateTags = [
    ...languageCodes.map((code) => {
      const href = code === defaultLang ? canonicalUrl : `${canonicalUrl}?lang=${code}`;
      return `<link rel="alternate" hrefLang="${code}" href="${href}"/>`;
    }),
    `<link rel="alternate" hrefLang="x-default" href="${canonicalUrl}"/>`,
  ].join("");
  const seoTags =
    `<link rel="canonical" href="${canonicalUrl}"/>` +
    alternateTags +
    `<meta property="og:url" content="${canonicalUrl}"/>`;

  const updated = stripped.replace("</head>", `${seoTags}</head>`);
  if (updated === stripped) {
    throw new Error(`${path.relative(outDir, file)} has no </head> for canonical insertion.`);
  }
  writeFileSync(file, updated);
}

console.log(`[canonical] normalized ${collectHtmlFiles(outDir).length} exported HTML file(s)`);
