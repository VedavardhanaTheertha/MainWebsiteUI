// ─────────────────────────────────────────────────────────────────────────────
// Content build step.
//
// Scans UI labels, library Markdown and environment-specific settings,
// merges every language over the default language, optionally replaces all real
// text with placeholders, and emits generated website content under src/gen/.
//
// Languages and canonical library content are discovered from authored sources.
//
// Runs through the shared content pipeline before development and export builds.
// Never edit src/gen/content.ts directly — edit the canonical authored sources.
//
// See docs/ARCHITECTURE.md, Languages and editorial content / Environments.
// ─────────────────────────────────────────────────────────────────────────────
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import yaml from "js-yaml";
import { renderMarkdown } from "../build/markdown.mjs";
import { describeContentMode } from "../build/environment-utils.mjs";
import { loadUiElements, loadUiSettings } from "../build/ui-settings.mjs";
import { loadActionSettings, resolveActionSettings, validateActionCopy } from "../build/action-settings.mjs";
import { resolveFooterLinks } from "../build/footer-links.mjs";
import { resolveImageUrl } from "../build/image-resolution.mjs";
import { discoverParampara as discoverMarkdownParampara, loadParamparaIntro } from "../build/parampara-content.mjs";
import { loadAuthoredLanguage } from "../build/authored-content.mjs";
import { applyNavigation, loadNavigation } from "../build/navigation-content.mjs";
import { isMachineContentValue as isMachineValue, isPreservedContentField } from "../build/content-values.mjs";
import { parseMarkdownFrontmatter } from "../build/content-utils.mjs";
import { resolveHeroTitles } from "../build/hero-content.mjs";
import { holdWorkspaceLock } from "../build/workspace-lock.mjs";
import { createLanguageDescriptor } from "../build/language-content.mjs";
import { appendDeveloperNavigation, developerOptionsForEnvironment, uiSettingsStorageKey } from "../build/developer-options.mjs";
import { uiFieldDefinitions } from "../build/ui-settings-schema.mjs";

holdWorkspaceLock("website content generation");
const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const { heroSettings } = loadUiSettings();

// Words appended to a placeholder so it roughly matches the length of the real
// text it stands in for — short placeholders would hide genuine layout bugs.
const FILLER = ["sample", "placeholder", "copy", "for", "layout", "preview", "only", "text"];

/** Reads and parses config/site.yml, the single source of environment settings. */
function loadConfig() {
  const file = path.join(rootDir, "config", "site.yml");
  if (!existsSync(file)) {
    throw new Error("config/site.yml is missing — it defines the environments this build needs.");
  }
  return yaml.load(readFileSync(file, "utf8"));
}

/**
 * Resolves the active environment from SITE_ENV, defaulting to "dev".
 * Defaulting to dev is deliberate: showing real content must be an explicit
 * opt-in, so a misconfigured build can never leak production content.
 */
function resolveEnvironment(config) {
  const name = process.env.SITE_ENV || "dev";
  const env = config.environments?.[name];
  if (!env) {
    const known = Object.keys(config.environments ?? {}).join(", ");
    throw new Error(`SITE_ENV="${name}" is not defined in config/site.yml (known: ${known})`);
  }
  return { name, ...env };
}

/**
 * Discovers available languages by scanning the languages directory.
 * The returned codes drive both the generated content map and the language
 * switcher, so adding a file here is all that is needed to add a language.
 */
function discoverLanguages(config) {
  const dir = path.join(rootDir, config.content.languages_dir);
  if (!existsSync(dir)) {
    throw new Error(`${config.content.languages_dir} does not exist — no language files to build.`);
  }
  const codes = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => path.basename(f, ".json"))
    .sort();

  if (!codes.length) {
    throw new Error(`No .json language files found in ${config.content.languages_dir}`);
  }
  const fallback = config.site.default_language;
  if (!codes.includes(fallback)) {
    throw new Error(
      `Default language "${fallback}" has no file. Expected ${config.content.languages_dir}/${fallback}.json`
    );
  }
  // Default language first — it is the base every other language merges over.
  return [fallback, ...codes.filter((c) => c !== fallback)];
}

/** Loads one language's canonical labels, editorial copy and settings overlays. */
function loadLanguage(config, code) {
  return loadAuthoredLanguage(rootDir, code, config.content.languages_dir, { navigation: false });
}

/** Loads the image lookup map if images.json is present, or returns an empty lookup. */
function loadImageConfig(environmentName) {
  const configName = environmentName === "local" ? "dev" : environmentName;
  const file = path.join(rootDir, "settings", configName, "images.json");
  if (!existsSync(file)) {
    return new Map();
  }
  const config = JSON.parse(readFileSync(file, "utf8"));
  const baseUrl = config.baseUrl ?? "";
  const paths = config.paths ?? {};
  const resolve = (imagePath) => resolveImageUrl(imagePath, baseUrl);
  const lookup = new Map(Object.entries(paths).map(([key, imagePath]) => [`@image.${key}`, resolve(imagePath)]));
  for (const [key, imagePath] of Object.entries(paths)) lookup.set(`@${key}`, resolve(imagePath));
  for (const imagePath of Object.values(paths)) lookup.set(imagePath, resolve(imagePath));
  for (const [alias, key] of Object.entries(config.aliases ?? {})) {
    if (paths[key]) lookup.set(alias, resolve(paths[key]));
  }
  return lookup;
}

/** Replaces legacy content paths with the paths currently selected in settings. */
function resolveImagePaths(value, imageLookup) {
  if (typeof value === "string") return imageLookup.get(value) ?? value;
  if (Array.isArray(value)) return value.map((item) => resolveImagePaths(item, imageLookup));
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolveImagePaths(item, imageLookup)])
    );
  }
  return value;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Deep-merges `override` onto `base`, recording the dotted path of every key
 * that was absent from `override` and therefore inherited from the default
 * language. Arrays are replaced wholesale rather than merged element-by-element:
 * a partially translated list would interleave languages unpredictably.
 */
function mergeOverDefault(base, override, fallbacks, prefix = "") {
  const result = {};
  for (const [key, baseValue] of Object.entries(base)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    const hasOverride = isPlainObject(override) && key in override;

    if (!hasOverride) {
      result[key] = baseValue;
      fallbacks.push(keyPath);
      continue;
    }
    const overrideValue = override[key];
    result[key] = isPlainObject(baseValue) && isPlainObject(overrideValue)
      ? mergeOverDefault(baseValue, overrideValue, fallbacks, keyPath)
      : overrideValue;
  }
  // Keys a translation adds that the default language does not have are kept,
  // so a language can carry extra material without the build discarding it.
  if (isPlainObject(override)) {
    for (const [key, value] of Object.entries(override)) {
      if (!(key in base)) result[key] = value;
    }
  }
  return result;
}

/** Turns a dotted key path into readable words, dropping array indices. */
function humanize(keyPath) {
  return keyPath
    .split(".")
    .filter((segment) => !/^\d+$/.test(segment))
    .join(" ")
    .replace(/_/g, " ")
    .trim();
}

/** Shortens text to a length limit without cutting a word in half. */
function truncateWords(text, maxLength) {
  if (text.length <= maxLength) return text;
  const words = text.split(" ");
  let out = words[0];
  for (let i = 1; i < words.length; i++) {
    if (`${out} ${words[i]}`.length > maxLength) break;
    out += ` ${words[i]}`;
  }
  return out.length > maxLength ? out.slice(0, maxLength) : out;
}

/**
 * Builds the stand-in text shown in non-production environments. The result
 * names the key it replaces, so anyone looking at the dev site can tell which
 * content file to edit, and is padded to approximately the length of the real
 * text so the layout stays representative for design review.
 *
 * The language code is included so that switching language visibly changes the
 * text — otherwise every language would render identically and the switcher
 * could not be tested outside production.
 */
function makePlaceholder(keyPath, original, langCode) {
  const target = original.length;
  const label = humanize(keyPath);

  // Items within a list get their position appended. Several components use a
  // content string as a React key, so identical placeholders across a list would
  // produce duplicate keys — and an unnumbered list of stand-ins is impossible
  // to match back to the entry it came from.
  const indices = keyPath.split(".").filter((s) => /^\d+$/.test(s));
  const suffix = indices.length ? ` ${Number(indices[indices.length - 1]) + 1}` : "";

  // Short strings (nav labels, buttons) get a short stand-in — a long sentence
  // in a button would misrepresent the layout as badly as an empty one. Allow a
  // little overflow so the text stays meaningful rather than a stub.
  if (target < 24) {
    const segments = keyPath.split(".").filter((s) => !/^\d+$/.test(s));
    const lastSegment = humanize(segments[segments.length - 1] ?? label);
    const base = truncateWords(`${langCode}·${lastSegment}`, Math.max(target + 6, 8));
    return `${base}${suffix}`;
  }

  let text = `${langCode}·${label}${suffix} — content goes here`;
  for (let i = 0; text.length < target; i++) {
    text += ` ${FILLER[i % FILLER.length]}`;
  }
  return text;
}

/**
 * Recursively replaces prose with placeholders while leaving structure, paths,
 * ids and dates intact. Keys beginning with "_" (such as the `_language`
 * descriptor) are metadata and are never transformed — the language switcher
 * must stay readable in order to be testable.
 */
function toPlaceholders(node, langCode, prefix = "") {
  if (typeof node === "string") {
    if (isMachineValue(node)) return node;
    return makePlaceholder(prefix, node, langCode);
  }
  if (Array.isArray(node)) {
    return node.map((item, index) => toPlaceholders(item, langCode, `${prefix}.${index}`));
  }
  if (isPlainObject(node)) {
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      const keyPath = prefix ? `${prefix}.${key}` : key;
      out[key] = isPreservedContentField(key, prefix)
        ? value
        : toPlaceholders(value, langCode, keyPath);
    }
    return out;
  }
  return node;
}

function discoverParampara(languageCodes, defaultLang) {
  return discoverMarkdownParampara(rootDir, languageCodes, defaultLang);
}

function placeholderParampara(parampara) {
  return Object.fromEntries(Object.entries(parampara).map(([code, items]) => [
    code,
    items.map((item, index) => ({
      ...item,
      name: makePlaceholder(`parampara.items.${index}.name`, item.name, code),
      timePeriod: item.timePeriod
        ? makePlaceholder(`parampara.items.${index}.time_period`, item.timePeriod, code)
        : "",
      summary: makePlaceholder(`parampara.items.${index}.summary`, item.summary, code),
      detailsMarkdown: item.detailsMarkdown
        ? makePlaceholder(`parampara.items.${index}.details`, item.detailsMarkdown, code)
        : "",
      thumbnailImage: "",
      fullImage: "",
      ...Object.fromEntries(["references", "relatedPlaces", "relatedWorks"]
        .filter((field) => item[field])
        .map((field) => [field, item[field].map((link, linkIndex) => ({
          ...link,
          label: makePlaceholder(`parampara.items.${index}.${field}.${linkIndex}.label`, link.label, code),
        }))])),
    })),
  ]));
}

function placeholderParamparaIntro(intro) {
  if (!intro) return null;
  const placeholderLocalized = (value, key) => Object.fromEntries(
    Object.entries(value).map(([code, text]) => [code, makePlaceholder(`${key}.${code}`, text, code)])
  );
  return {
    title: placeholderLocalized(intro.title, "parampara.intro.title"),
    detailsMarkdown: placeholderLocalized(intro.detailsMarkdown, "parampara.intro.details"),
  };
}

function writeParamparaArtifacts(parampara, alternateParampara, content, defaultLang, paramparaIntro, alternateParamparaIntro) {
  const dir = path.join(rootDir, "src", "gen", "parampara");
  mkdirSync(dir, { recursive: true });

  const renderIntro = (intro) => intro ? {
    title: intro.title,
    detailsHtml: {
      en: renderMarkdown(intro.detailsMarkdown.en),
      kn: renderMarkdown(intro.detailsMarkdown.kn),
    },
  } : null;
  const renderedIntro = renderIntro(paramparaIntro);
  const renderedAlternateIntro = alternateParamparaIntro ? renderIntro(alternateParamparaIntro) : null;

  const renderParampara = (itemsByLanguage) => Object.fromEntries(Object.entries(itemsByLanguage).map(([code, items]) => [
    code,
    items.map(({ detailsMarkdown, ...item }) => ({
      ...item,
      detailsHtml: detailsMarkdown ? renderMarkdown(detailsMarkdown) : "",
    })),
  ]));
  const rendered = renderParampara(parampara);
  const renderedAlternate = alternateParampara ? renderParampara(alternateParampara) : null;
  const generated = `// AUTO-GENERATED by scripts/generate-content.mjs — do not edit directly.\n` +
    `export interface ParamparaGuru {\n` +
    `  id: string; name: string; position: number; officialPosition: number | null;\n` +
    `  timePeriod: string; summary: string; thumbnailImage: string; fullImage: string; detailsHtml: string;\n` +
    `  nameEn?: string; nameKn?: string;\n` +
    `  summaryEn?: string; summaryKn?: string;\n` +
    `  timePeriodEn?: string; timePeriodKn?: string;\n` +
    `  shaka?: string; shakaKn?: string;\n` +
    `  samvatsaraEn?: string; samvatsaraKn?: string;\n` +
    `  aradhanaEn?: string; aradhanaKn?: string;\n` +
    `  vrindavanaKshetraEn?: string; vrindavanaKshetraKn?: string;\n` +
    `  references?: Array<{ label: string; href: string }>;\n` +
    `  relatedPlaces?: Array<{ label: string; href: string }>;\n` +
    `  relatedWorks?: Array<{ label: string; href: string }>;\n` +
    `}\n` +
    `export interface ParamparaIntroRecord {\n` +
    `  title: { en: string; kn: string; [language: string]: string };\n` +
    `  detailsHtml: { en: string; kn: string; [language: string]: string };\n` +
    `}\n\n` +
    `export const paramparaByLanguage = ${JSON.stringify(rendered, null, 2)} as unknown as Record<string, ParamparaGuru[]>;\n` +
    `export const alternateParamparaByLanguage = ${JSON.stringify(renderedAlternate, null, 2)} as unknown as Record<string, ParamparaGuru[]> | null;\n` +
    `export const paramparaIntro = ${JSON.stringify(renderedIntro, null, 2)} as unknown as ParamparaIntroRecord | null;\n` +
    `export const alternateParamparaIntro = ${JSON.stringify(renderedAlternateIntro, null, 2)} as unknown as ParamparaIntroRecord | null;\n`;
  writeFileSync(path.join(dir, "data.ts"), generated, "utf8");

  const labels = content[defaultLang].pages.parampara;
  const gurus = rendered[defaultLang];
  const cards = gurus.map((guru) => `
      <button class="guru" data-id="${escapeHtml(guru.id)}">
        ${guru.officialPosition === null ? `<span class="position">${escapeHtml(labels.founder)}</span>` : ""}
        <strong>${escapeHtml(guru.name)}</strong>
        ${guru.timePeriod ? `<small>${escapeHtml(guru.timePeriod)}</small>` : ""}
        <span class="summary">${escapeHtml(guru.summary)}</span>
      </button>`).join("");
  const payload = JSON.stringify(rendered).replaceAll("<", "\\u003c");
  const labelPayload = JSON.stringify(Object.fromEntries(
    Object.keys(rendered).map((code) => [code, content[code].pages.parampara])
  )).replaceAll("<", "\\u003c");
  const html = `<!doctype html>
<html lang="${escapeHtml(defaultLang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(labels.title)}</title><style>
*{box-sizing:border-box}body{margin:0;background:#fbf3e7;color:#261b12;font:15px system-ui,sans-serif}.wrap{max-width:1120px;margin:auto;padding:40px 20px 64px}header{max-width:680px;margin-bottom:28px}h1{font:700 38px Georgia,serif;margin:0 0 10px}.intro{color:#5c4a38;line-height:1.65}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}.guru{min-height:190px;padding:18px;text-align:left;background:#fff;border:1px solid #e0cfb3;border-radius:8px;color:inherit;cursor:pointer}.guru:hover{border-color:#c4520a;box-shadow:0 10px 30px -12px rgba(38,27,18,.2)}.position{display:block;color:#c4520a;font-size:11px;font-weight:700;text-transform:uppercase;margin-bottom:12px}.guru strong{display:block;font:700 20px Georgia,serif}.guru small{display:block;color:#9a8a72;margin-top:5px}.summary{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden;color:#5c4a38;line-height:1.55;margin-top:14px}.modal{position:fixed;inset:0;background:rgba(26,17,8,.7);display:none;place-items:center;padding:20px}.modal.open{display:grid}.panel{width:min(620px,100%);max-height:85vh;overflow:auto;background:#fff;border-radius:8px;padding:24px}.close{float:right;border:0;background:none;font-size:24px;cursor:pointer}.details{line-height:1.7;color:#5c4a38}.action{border:0;border-radius:999px;background:#c4520a;color:#fff;padding:12px 20px;font-weight:700;cursor:pointer}@media(max-width:600px){.wrap{padding:28px 14px}h1{font-size:30px}.grid{grid-template-columns:1fr 1fr}.guru{min-height:210px;padding:14px}}
</style></head><body><main class="wrap"><header><h1>${escapeHtml(labels.title)}</h1><p class="intro">${escapeHtml(labels.intro)}</p></header><div class="grid">${cards}
</div></main><div class="modal" role="dialog" aria-modal="true"><div class="panel"><button class="close" aria-label="${escapeHtml(labels.close)}">&times;</button><p class="position modal-position"></p><h2></h2><p class="details modal-summary"></p><div class="details modal-details" hidden></div><button class="action">${escapeHtml(labels.see_more)}</button></div></div><script>
const byLanguage=${payload};const labelsByLanguage=${labelPayload};const modal=document.querySelector('.modal');const grid=document.querySelector('.grid');const title=modal.querySelector('h2');const position=modal.querySelector('.modal-position');const summary=modal.querySelector('.modal-summary');const details=modal.querySelector('.modal-details');const action=modal.querySelector('.action');let gurus;let labels;let selected;
const positionText=guru=>guru.officialPosition===null?labels.founder:'';const openGuru=guru=>{selected=guru;title.textContent=guru.name;position.textContent=positionText(guru);summary.textContent=guru.summary;summary.hidden=false;details.hidden=true;details.innerHTML=guru.detailsHtml||'<p>'+labels.details_placeholder+'</p>';action.hidden=false;action.textContent=labels.see_more;modal.classList.add('open')};const render=lang=>{if(!byLanguage[lang])lang='${escapeHtml(defaultLang)}';gurus=byLanguage[lang];labels=labelsByLanguage[lang];document.documentElement.lang=lang;document.title=labels.title;document.querySelector('h1').textContent=labels.title;document.querySelector('.intro').textContent=labels.intro;modal.querySelector('.close').setAttribute('aria-label',labels.close);grid.replaceChildren(...gurus.map(guru=>{const card=document.createElement('button');card.className='guru';card.dataset.id=guru.id;const pos=document.createElement('span');pos.className='position';pos.textContent=positionText(guru);const name=document.createElement('strong');name.textContent=guru.name;card.append(pos,name);if(guru.timePeriod){const time=document.createElement('small');time.textContent=guru.timePeriod;card.append(time)}const text=document.createElement('span');text.className='summary';text.textContent=guru.summary;card.append(text);card.addEventListener('click',()=>openGuru(guru));return card}))};
render(localStorage.getItem('shiroor-lang')||'${escapeHtml(defaultLang)}');addEventListener('storage',event=>{if(event.key==='shiroor-lang')render(event.newValue)});addEventListener('site-language-change',()=>render(localStorage.getItem('shiroor-lang')));action.addEventListener('click',()=>{summary.hidden=true;details.hidden=false;action.hidden=true});const close=()=>modal.classList.remove('open');modal.querySelector('.close').addEventListener('click',close);modal.addEventListener('click',event=>{if(event.target===modal)close()});addEventListener('keydown',event=>{if(event.key==='Escape')close()});
</script></body></html>\n`;
  writeFileSync(path.join(dir, "index.html"), html, "utf8");
}

function parseLibraryFrontmatter(file) {
  const raw = readFileSync(file, "utf8");
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/);
  if (!match) {
    throw new Error(`${path.relative(rootDir, file)} must begin with YAML front matter.`);
  }
  let metadata;
  try {
    metadata = yaml.load(match[1]);
  } catch (err) {
    throw new Error(`${path.relative(rootDir, file)} has invalid YAML front matter — ${err.message}`);
  }
  if (!isPlainObject(metadata)) {
    throw new Error(`${path.relative(rootDir, file)} front matter must be an object.`);
  }
  return { metadata, body: match[2].trim() };
}

function requireLocalized(value, field, file) {
  if (!isPlainObject(value) || typeof value.en !== "string" || typeof value.kn !== "string") {
    throw new Error(`${path.relative(rootDir, file)} needs ${field}.en and ${field}.kn.`);
  }
  return { en: value.en.trim(), kn: value.kn.trim() };
}

function discoverConnectContent(basePath = "") {
  const branchesDir = path.join(rootDir, "library", "branches");
  const connectDir = path.join(rootDir, "library", "connect");
  for (const dir of [branchesDir, connectDir]) {
    if (!existsSync(dir)) {
      throw new Error(`${path.relative(rootDir, dir)} is missing — initialize the library submodule.`);
    }
  }

  const branchFiles = readdirSync(branchesDir).filter((file) => file.endsWith(".md")).sort();
  const connectFiles = readdirSync(connectDir).filter((file) => file.endsWith(".md")).sort();
  if (!branchFiles.length || !connectFiles.length) {
    throw new Error("library/branches and library/connect must each contain Markdown files.");
  }

  const branchIds = new Set();
  const branches = branchFiles.map((filename, index) => {
    const file = path.join(branchesDir, filename);
    const { metadata, body } = parseLibraryFrontmatter(file);
    for (const field of ["id", "email", "map_link"]) {
      if (typeof metadata[field] !== "string" || !metadata[field].trim()) {
        throw new Error(`${path.relative(rootDir, file)} needs a non-empty ${field}.`);
      }
    }
    if (typeof metadata.phone !== "string") {
      throw new Error(`${path.relative(rootDir, file)} phone must be a string.`);
    }
    const latitude = Number(metadata.coordinates?.latitude);
    const longitude = Number(metadata.coordinates?.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      throw new Error(`${path.relative(rootDir, file)} needs numeric coordinates.`);
    }
    if (!metadata.map_link.startsWith("https://")) {
      throw new Error(`${path.relative(rootDir, file)} map_link must use HTTPS.`);
    }
    if (branchIds.has(metadata.id)) {
      throw new Error(`library/branches contains duplicate id: ${metadata.id}`);
    }
    branchIds.add(metadata.id);

    const detailsSection = body.split(/^##\s+Details\s*$/imu)[1]?.trim() ?? "";
    const withoutContact = detailsSection.split(/^###\s+Contact & Location Information.*$/imu)[0]?.trim() ?? "";
    const [englishDetails, kannadaDetails = englishDetails] = withoutContact.split(/^\s*---\s*$/mu, 2);
    if (!englishDetails?.trim() || !kannadaDetails?.trim()) {
      throw new Error(`${path.relative(rootDir, file)} needs English and Kannada details.`);
    }

    return {
      id: metadata.id,
      order: index + 1,
      title: requireLocalized(metadata.title, "title", file),
      name: requireLocalized(metadata.name, "name", file),
      branchType: requireLocalized(metadata.branch_type, "branch_type", file),
      address: requireLocalized(metadata.address, "address", file),
      timings: requireLocalized(metadata.timings, "timings", file),
      deity: requireLocalized(metadata.deity, "deity", file),
      description: requireLocalized(metadata.description, "description", file),
      phone: metadata.phone,
      email: metadata.email,
      pincode: String(metadata.pincode ?? ""),
      mapLink: metadata.map_link,
      embedMapUrl: `https://www.google.com/maps?q=${latitude},${longitude}&output=embed`,
      directionsUrl: `https://www.google.com/maps/dir/?api=1&destination=${latitude},${longitude}`,
      coordinates: { latitude, longitude },
      detailsMarkdown: {
        en: englishDetails.trim(),
        kn: kannadaDetails.trim(),
      },
    };
  });

  const ids = new Set();
  const orders = new Set();
  const connectLinks = connectFiles.map((filename) => {
    const file = path.join(connectDir, filename);
    const { metadata } = parseLibraryFrontmatter(file);
    for (const field of ["id", "platform", "handle", "url", "brand_color", "icon"]) {
      if (typeof metadata[field] !== "string" || !metadata[field].trim()) {
        throw new Error(`${path.relative(rootDir, file)} needs a non-empty ${field}.`);
      }
    }
    if (ids.has(metadata.id)) {
      throw new Error(`library/connect contains duplicate id: ${metadata.id}`);
    }
    const iconRelativePath = metadata.icon.slice(1);
    if (
      (!metadata.url.startsWith("https://") && !metadata.url.startsWith("mailto:")) ||
      !/^#[\da-f]{6}$/iu.test(metadata.brand_color) ||
      !metadata.icon.startsWith("/") ||
      metadata.icon.includes("..") ||
      !existsSync(path.join(rootDir, "public", iconRelativePath))
    ) {
      throw new Error(
        `${path.relative(rootDir, file)} needs an HTTPS or mailto URL, a local icon, and six-digit brand_color.`
      );
    }
    const order = Number(metadata.order);
    if (!Number.isInteger(order) || order < 1 || orders.has(order)) {
      throw new Error(`${path.relative(rootDir, file)} needs a unique positive integer order.`);
    }
    ids.add(metadata.id);
    orders.add(order);
    return {
      id: metadata.id,
      order,
      platform: { en: metadata.platform, kn: metadata.platform },
      handle: { en: metadata.handle, kn: metadata.handle },
      audience: typeof metadata.audience === "string" ? metadata.audience : "",
      url: metadata.url,
      brandColor: metadata.brand_color,
      icon: metadata.icon.startsWith("/") && basePath ? `${basePath}${metadata.icon}` : metadata.icon,
    };
  }).sort((a, b) => a.order - b.order);

  return { branches, connectLinks };
}

function placeholderConnectContent(connectContent) {
  const placeholderLocalized = (value, key) => Object.fromEntries(
    Object.entries(value).map(([code, text]) => [code, makePlaceholder(`${key}.${code}`, text, code)])
  );
  return {
    branches: connectContent.branches.map((branch, index) => ({
      ...branch,
      title: placeholderLocalized(branch.title, `connect.branches.${index}.title`),
      name: placeholderLocalized(branch.name, `connect.branches.${index}.name`),
      branchType: placeholderLocalized(branch.branchType, `connect.branches.${index}.branch_type`),
      address: placeholderLocalized(branch.address, `connect.branches.${index}.address`),
      timings: placeholderLocalized(branch.timings, `connect.branches.${index}.timings`),
      deity: placeholderLocalized(branch.deity, `connect.branches.${index}.deity`),
      description: placeholderLocalized(branch.description, `connect.branches.${index}.description`),
      detailsMarkdown: placeholderLocalized(branch.detailsMarkdown, `connect.branches.${index}.details`),
    })),
    connectLinks: connectContent.connectLinks.map((link, index) => ({
      ...link,
      platform: placeholderLocalized(link.platform, `connect.links.${index}.platform`),
      handle: placeholderLocalized(link.handle, `connect.links.${index}.handle`),
      audience: link.audience
        ? makePlaceholder(`connect.links.${index}.audience`, link.audience, "en")
        : "",
    })),
  };
}

function discoverStoryContent() {
  const parseIntro = (folderName) => {
    const filePath = path.join(rootDir, "library", folderName, "index.md");
    if (!existsSync(filePath)) return null;
    const { metadata, body } = parseLibraryFrontmatter(filePath);
    const [englishDetails, kannadaDetails = englishDetails] = body.split(/^\s*---\s*$/mu, 2);
    return {
      title: requireLocalized(metadata.title, "title", filePath),
      detailsMarkdown: {
        en: englishDetails?.trim() || "",
        kn: kannadaDetails?.trim() || englishDetails?.trim() || "",
      },
    };
  };

  const parseFolder = (folderName) => {
    const dir = path.join(rootDir, "library", folderName);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((file) => file.endsWith(".md") && !file.startsWith("index.") && file !== "index.md" && !file.startsWith("_index"))
      .sort()
      .map((file) => {
        const filePath = path.join(dir, file);
        const { metadata, body } = parseLibraryFrontmatter(filePath);
        const id = typeof metadata.id === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(metadata.id)
          ? metadata.id
          : (() => { throw new Error(`${filePath} needs a lowercase kebab-case id.`); })();
        const [englishDetails, kannadaDetails = englishDetails] = body.split(/^\s*---\s*$/mu, 2);
        return {
          id,
          title: requireLocalized(metadata.title, "title", filePath),
          subtitle: metadata.subtitle ? requireLocalized(metadata.subtitle, "subtitle", filePath) : undefined,
          summary: requireLocalized(metadata.summary, "summary", filePath),
          image: typeof metadata.image === "string" ? metadata.image : "",
          era: metadata.era ? requireLocalized(metadata.era, "era", filePath) : undefined,
          deity: metadata.deity ? requireLocalized(metadata.deity, "deity", filePath) : undefined,
          establishedBy: metadata.established_by ? requireLocalized(metadata.established_by, "established_by", filePath) : undefined,
          attributes: metadata.attributes ? requireLocalized(metadata.attributes, "attributes", filePath) : undefined,
          sanctum: metadata.sanctum ? requireLocalized(metadata.sanctum, "sanctum", filePath) : undefined,
          detailsMarkdown: {
            en: englishDetails?.trim() || "",
            kn: kannadaDetails?.trim() || englishDetails?.trim() || "",
          },
        };
      });
  };

  return {
    mathas: parseFolder("mathas"),
    deities: parseFolder("deities"),
    mathasIntro: parseIntro("mathas"),
    deitiesIntro: parseIntro("deities"),
  };
}

function placeholderStoryContent(storyContent) {
  const placeholderLocalized = (value, key) => Object.fromEntries(
    Object.entries(value).map(([code, text]) => [code, makePlaceholder(`${key}.${code}`, text, code)])
  );
  const transformIntro = (intro, prefix) => intro ? {
    title: placeholderLocalized(intro.title, `${prefix}.title`),
    detailsMarkdown: placeholderLocalized(intro.detailsMarkdown, `${prefix}.details`),
  } : null;
  const transformList = (list, prefix) => list.map((item, index) => ({
    ...item,
    title: placeholderLocalized(item.title, `${prefix}.${index}.title`),
    subtitle: item.subtitle ? placeholderLocalized(item.subtitle, `${prefix}.${index}.subtitle`) : undefined,
    summary: placeholderLocalized(item.summary, `${prefix}.${index}.summary`),
    era: item.era ? placeholderLocalized(item.era, `${prefix}.${index}.era`) : undefined,
    deity: item.deity ? placeholderLocalized(item.deity, `${prefix}.${index}.deity`) : undefined,
    establishedBy: item.establishedBy ? placeholderLocalized(item.establishedBy, `${prefix}.${index}.established_by`) : undefined,
    attributes: item.attributes ? placeholderLocalized(item.attributes, `${prefix}.${index}.attributes`) : undefined,
    sanctum: item.sanctum ? placeholderLocalized(item.sanctum, `${prefix}.${index}.sanctum`) : undefined,
    detailsMarkdown: placeholderLocalized(item.detailsMarkdown, `${prefix}.${index}.details`),
  }));
  return {
    mathas: transformList(storyContent.mathas, "story.mathas"),
    deities: transformList(storyContent.deities, "story.deities"),
    mathasIntro: transformIntro(storyContent.mathasIntro, "story.mathas.intro"),
    deitiesIntro: transformIntro(storyContent.deitiesIntro, "story.deities.intro"),
  };
}

function writeStoryArtifacts(storyContent, alternateStoryContent) {
  const dir = path.join(rootDir, "src", "gen", "story");
  mkdirSync(dir, { recursive: true });
  const renderIntro = (intro) => intro ? {
    title: intro.title,
    detailsHtml: {
      en: renderMarkdown(intro.detailsMarkdown.en),
      kn: renderMarkdown(intro.detailsMarkdown.kn),
    },
  } : null;
  const renderContent = (source) => ({
    mathas: source.mathas.map(({ detailsMarkdown, ...item }) => ({
      ...item,
      detailsHtml: {
        en: renderMarkdown(detailsMarkdown.en),
        kn: renderMarkdown(detailsMarkdown.kn),
      },
    })),
    deities: source.deities.map(({ detailsMarkdown, ...item }) => ({
      ...item,
      detailsHtml: {
        en: renderMarkdown(detailsMarkdown.en),
        kn: renderMarkdown(detailsMarkdown.kn),
      },
    })),
    mathasIntro: renderIntro(source.mathasIntro),
    deitiesIntro: renderIntro(source.deitiesIntro),
  });
  const rendered = renderContent(storyContent);
  const alternate = alternateStoryContent ? renderContent(alternateStoryContent) : null;
  const generated = `// AUTO-GENERATED by scripts/generate-content.mjs — do not edit directly.\n` +
    `export interface LocalizedText { en: string; kn: string; [language: string]: string; }\n` +
    `export interface StoryItemRecord {\n` +
    `  id: string; title: LocalizedText; subtitle?: LocalizedText; summary: LocalizedText;\n` +
    `  image: string; era?: LocalizedText; deity?: LocalizedText; establishedBy?: LocalizedText;\n` +
    `  attributes?: LocalizedText; sanctum?: LocalizedText; detailsHtml: LocalizedText;\n` +
    `}\n` +
    `export interface StoryIntroRecord {\n` +
    `  title: LocalizedText; detailsHtml: LocalizedText;\n` +
    `}\n\n` +
    `export const mathas = ${JSON.stringify(rendered.mathas, null, 2)} as unknown as StoryItemRecord[];\n` +
    `export const deities = ${JSON.stringify(rendered.deities, null, 2)} as unknown as StoryItemRecord[];\n` +
    `export const mathasIntro = ${JSON.stringify(rendered.mathasIntro, null, 2)} as unknown as StoryIntroRecord | null;\n` +
    `export const deitiesIntro = ${JSON.stringify(rendered.deitiesIntro, null, 2)} as unknown as StoryIntroRecord | null;\n` +
    `export const alternateMathas = ${JSON.stringify(alternate?.mathas ?? null, null, 2)} as unknown as StoryItemRecord[] | null;\n` +
    `export const alternateDeities = ${JSON.stringify(alternate?.deities ?? null, null, 2)} as unknown as StoryItemRecord[] | null;\n` +
    `export const alternateMathasIntro = ${JSON.stringify(alternate?.mathasIntro ?? null, null, 2)} as unknown as StoryIntroRecord | null;\n` +
    `export const alternateDeitiesIntro = ${JSON.stringify(alternate?.deitiesIntro ?? null, null, 2)} as unknown as StoryIntroRecord | null;\n`;
  writeFileSync(path.join(dir, "data.ts"), generated, "utf8");
}

function writeConnectArtifacts(connectContent, alternateConnectContent) {
  const dir = path.join(rootDir, "src", "gen", "connect");
  mkdirSync(dir, { recursive: true });
  const renderContent = (source) => ({
    branches: source.branches.map(({ detailsMarkdown, ...branch }) => ({
      ...branch,
      detailsHtml: {
        en: renderMarkdown(detailsMarkdown.en),
        kn: renderMarkdown(detailsMarkdown.kn),
      },
    })),
    connectLinks: source.connectLinks,
  });
  const rendered = renderContent(connectContent);
  const alternate = alternateConnectContent ? renderContent(alternateConnectContent) : null;
  const generated = `// AUTO-GENERATED by scripts/generate-content.mjs — do not edit directly.\n` +
    `export interface LocalizedText { en: string; kn: string; [language: string]: string; }\n` +
    `export interface BranchRecord {\n` +
    `  id: string; order: number; title: LocalizedText; name: LocalizedText; branchType: LocalizedText;\n` +
    `  address: LocalizedText; timings: LocalizedText; deity: LocalizedText; description: LocalizedText;\n` +
    `  phone: string; email: string; pincode: string; mapLink: string; embedMapUrl: string;\n` +
    `  directionsUrl: string; coordinates: { latitude: number; longitude: number };\n` +
    `  detailsHtml: LocalizedText;\n` +
    `}\n` +
    `export interface ConnectLinkRecord {\n` +
    `  id: string; order: number; platform: LocalizedText; handle: LocalizedText;\n` +
    `  audience: string; url: string; brandColor: string; icon: string;\n` +
    `}\n\n` +
    `export const branches = ${JSON.stringify(rendered.branches, null, 2)} as unknown as BranchRecord[];\n` +
    `export const connectLinks = ${JSON.stringify(rendered.connectLinks, null, 2)} as unknown as ConnectLinkRecord[];\n` +
    `export const alternateBranches = ${JSON.stringify(alternate?.branches ?? null, null, 2)} as unknown as BranchRecord[] | null;\n` +
    `export const alternateConnectLinks = ${JSON.stringify(alternate?.connectLinks ?? null, null, 2)} as unknown as ConnectLinkRecord[] | null;\n`;
  writeFileSync(path.join(dir, "data.ts"), generated, "utf8");
}

/**
 * Writes public/robots.txt for the active environment. Non-production
 * environments disallow all crawling so they cannot compete with the live site
 * in search results.
 */
function writeRobots(env, config) {
  const lines = env.indexable
    ? [
        "User-agent: *",
        "Allow: /",
        "Disallow: /cdn-cgi/",
        "",
        `Sitemap: ${config.site.production_url}/sitemap.xml`,
      ]
    : [
        `# ${env.name} environment — must never be indexed.`,
        "# Generated by scripts/generate-content.mjs; edit config/site.yml instead.",
        "User-agent: *",
        "Disallow: /",
      ];
  mkdirSync(path.join(rootDir, "public"), { recursive: true });
  writeFileSync(path.join(rootDir, "public", "robots.txt"), lines.join("\n") + "\n", "utf8");
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Discovers hero groups from settings/home.json (hero) or defaults from library/hero. */
function loadDefaultHero(imageLookup) {
  const relativeHeroDir = path.join("library", "hero");
  const heroDir = path.join(rootDir, relativeHeroDir);
  if (!existsSync(heroDir)) {
    throw new Error(`${relativeHeroDir} is missing — initialize the library submodule and add a hero group.`);
  }

  // Discover all enabled hero markdown files from library/hero
  const allHeroFiles = readdirSync(heroDir)
    .filter((file) => file.endsWith(".md") && !file.startsWith("_") && !file.endsWith(".hero.md"))
    .sort();

  const enabledHeroFiles = allHeroFiles.filter((file) => {
    try {
      const raw = readFileSync(path.join(heroDir, file), "utf8");
      const { metadata } = parseMarkdownFrontmatter(raw, path.join(relativeHeroDir, file));
      return metadata && metadata.enabled !== false;
    } catch {
      return false;
    }
  });

  const homeSettingsPath = path.join(rootDir, "settings", "home.json");
  let heroConfig;
  if (existsSync(homeSettingsPath)) {
    try {
      const homeConfig = JSON.parse(readFileSync(homeSettingsPath, "utf8"));
      if (homeConfig.hero) {
        heroConfig = homeConfig.hero;
      }
    } catch (err) {
      throw new Error(`settings/home.json is not valid JSON — ${err.message}`);
    }
  }

  // Strip $comment / comment tags recursively if heroConfig is present
  if (heroConfig && typeof heroConfig === "object") {
    function strip(val) {
      if (!val || typeof val !== "object") return val;
      if (Array.isArray(val)) return val.map(strip);
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (k === "$comment" || k === "comment" || k.startsWith("//")) continue;
        out[k] = strip(v);
      }
      return out;
    }
    heroConfig = strip(heroConfig);
  }

  const today = new Date().toISOString().slice(0, 10);
  let references = [];

  if (heroConfig && typeof heroConfig === "object") {
    // 1. Calendar overrides
    let matchedOverride = null;
    if (Array.isArray(heroConfig.overrides)) {
      for (const override of heroConfig.overrides) {
        if (!override || typeof override !== "object") continue;
        const { startsOn, endsOn, date, slides } = override;
        if (date && date === today && Array.isArray(slides)) {
          matchedOverride = override;
          break;
        }
        if (startsOn && endsOn && today >= startsOn && today <= endsOn && Array.isArray(slides)) {
          matchedOverride = override;
          break;
        }
        if (startsOn && !endsOn && today >= startsOn && Array.isArray(slides)) {
          matchedOverride = override;
          break;
        }
      }
    }

    if (matchedOverride && Array.isArray(matchedOverride.slides)) {
      references = matchedOverride.slides;
    } else if (Array.isArray(heroConfig.default) && heroConfig.default.length > 0) {
      references = heroConfig.default;
    } else {
      // Dynamic slot resolution: count, pinned, and auto-pool from enabledHeroFiles
      const targetCount = Number.isSafeInteger(heroConfig.count) ? heroConfig.count : enabledHeroFiles.length;
      const slots = new Array(targetCount).fill(null);
      const pinnedList = [];
      if (matchedOverride && Array.isArray(matchedOverride.pinned)) {
        pinnedList.push(...matchedOverride.pinned);
      }
      if (Array.isArray(heroConfig.pinned)) {
        pinnedList.push(...heroConfig.pinned);
      }

      const seen = new Set();
      for (const entry of pinnedList) {
        let item;
        let targetIndex = null;
        if (typeof entry === "string") {
          item = entry;
        } else if (entry && typeof entry === "object") {
          item = entry.item || entry.slide || entry.file;
          if (Number.isSafeInteger(entry.index) && entry.index >= 0 && entry.index < targetCount) {
            targetIndex = entry.index;
          }
        }
        if (typeof item !== "string") continue;
        const norm = item.endsWith(".md") ? item : `${item}.md`;
        if (!enabledHeroFiles.includes(norm) || seen.has(norm)) continue;
        if (targetIndex !== null && slots[targetIndex] === null) {
          slots[targetIndex] = norm;
          seen.add(norm);
        } else if (targetIndex === null) {
          const freeIdx = slots.indexOf(null);
          if (freeIdx !== -1) {
            slots[freeIdx] = norm;
            seen.add(norm);
          }
        }
      }

      // Backfill empty slots from enabledHeroFiles pool
      const pool = enabledHeroFiles.filter((f) => !seen.has(f));
      let poolIdx = 0;
      for (let i = 0; i < targetCount; i++) {
        if (slots[i] === null && poolIdx < pool.length) {
          slots[i] = pool[poolIdx++];
        }
      }
      references = slots.filter(Boolean);
    }
  } else {
    references = enabledHeroFiles;
  }

  if (!references.length) {
    references = enabledHeroFiles;
  }

  if (!Array.isArray(references) || !references.length) {
    throw new Error(`library/hero contains no enabled hero markdown slides.`);
  }

  const slides = references.map((ref, index) => {
    if (typeof ref !== "string" || !ref.trim()) {
      throw new Error(`Hero carousel configuration entry [${index}] must be a non-empty string.`);
    }
    const filename = path.basename(ref).endsWith(".md") ? path.basename(ref) : `${path.basename(ref)}.md`;
    const filePath = path.join(heroDir, filename);
    if (!existsSync(filePath)) {
      throw new Error(`Hero carousel entry [${index}] references "${ref}", but ${path.join(relativeHeroDir, filename)} does not exist.`);
    }
    const raw = readFileSync(filePath, "utf8");
    const parsed = parseMarkdownFrontmatter(raw, path.join(relativeHeroDir, filename));
    const hero = parsed.metadata;

    const titles = resolveHeroTitles(hero, languageCodes, defaultLang, path.join(relativeHeroDir, filename));
    if (typeof hero.href !== "string" || !hero.href.trim()) {
      throw new Error(`${path.join(relativeHeroDir, filename)} needs a non-empty "href" string.`);
    }

    let imageObj;
    if (typeof hero.image === "string") {
      imageObj = { landscape: hero.image, portrait: hero.image };
    } else if (hero.image && typeof hero.image === "object") {
      const landscape = hero.image.landscape ?? hero.image.portrait;
      const portrait = hero.image.portrait ?? hero.image.landscape;
      imageObj = { landscape, portrait };
    } else if (Array.isArray(hero.images) && hero.images.length) {
      imageObj = { landscape: hero.images[0], portrait: hero.images[0] };
    }

    for (const variant of ["landscape", "portrait"]) {
      const img = imageObj?.[variant];
      if (typeof img !== "string" || (!img.startsWith("http://") && !img.startsWith("https://") && !img.startsWith("@image."))) {
        throw new Error(`${path.join(relativeHeroDir, filename)} image.${variant} must be an HTTP URL or @image reference.`);
      }
      if (img.startsWith("@image.") && !imageLookup.has(img)) {
        throw new Error(`${path.join(relativeHeroDir, filename)} image.${variant} references unknown image "${img}".`);
      }
    }

    return {
      titles,
      title_en: titles.en ?? titles[defaultLang],
      title_kn: titles.kn ?? titles[defaultLang],
      href: hero.href,
      image: imageObj,
      images: [imageObj.landscape],
      enabled: hero.enabled ?? false,
    };
  });

  console.log(`[content] hero slides=${slides.length} configured in settings/home.json (hero)`);
  const firstSlide = slides[0];
  return {
    slides,
    images: slides.map((s) => s.image.landscape),
    href: firstSlide.href,
    titles: firstSlide.titles,
    title_en: firstSlide.title_en,
    title_kn: firstSlide.title_kn,
  };
}

function resolveHeroHref(href, basePath) {
  if (!href.startsWith("/") || !basePath || href === basePath || href.startsWith(`${basePath}/`)) return href;
  return `${basePath}${href}`;
}

/** Writes a standalone HTML rendering of the home page's hero carousel. */
function writeHeroImages(hero, content, lang, basePath) {
  const uiDefaults = loadUiElements();
  const uiSchema = readFileSync(path.join(rootDir, "build", "ui-settings-schema.mjs"), "utf8").replace(/^export /gm, "");
  const titleEn = escapeHtml(hero.title_en);
  const titleKn = escapeHtml(hero.title_kn);
  const activeTitle = lang === "kn" ? titleKn : titleEn;
  const ctaEn = escapeHtml(hero.cta_label_en ?? hero.cta_label ?? "");
  const ctaKn = escapeHtml(hero.cta_label_kn ?? ctaEn);
  const activeCta = lang === "kn" ? ctaKn : ctaEn;
  const slides = hero.images.map((src, index) => {
    const slide = hero.slides?.[index];
    const sTitleEn = slide ? escapeHtml(slide.title_en) : titleEn;
    const sTitleKn = slide ? escapeHtml(slide.title_kn) : titleKn;
    const sHref = slide ? escapeHtml(resolveHeroHref(slide.href, basePath)) : escapeHtml(resolveHeroHref(hero.href, basePath));
    const rawImg = slide?.image;
    const landscapeSrc = typeof rawImg === "string" ? rawImg : (rawImg?.landscape ?? src);
    const portraitSrc = typeof rawImg === "string" ? rawImg : (rawImg?.portrait ?? src);
    return `
      <div class="hero-image${index === 0 ? " is-active" : ""}" aria-hidden="${index === 0 ? "false" : "true"}" data-title-en="${sTitleEn}" data-title-kn="${sTitleKn}" data-href="${sHref}" data-landscape="${escapeHtml(landscapeSrc)}" data-portrait="${escapeHtml(portraitSrc)}">
        <img class="hero-backdrop" src="${escapeHtml(landscapeSrc)}" alt="" aria-hidden="true" loading="lazy">
        <img class="hero-foreground" src="${escapeHtml(landscapeSrc)}" alt=""${index === 0 ? ' fetchpriority="high"' : ' loading="lazy"'}>
      </div>`;
  }).join("");

  const html = `<!doctype html>
<html lang="${escapeHtml(lang)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${activeTitle}</title>
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; }
    .hero { position: relative; width: 100%; overflow: hidden; border-radius: 0 0 var(--tile-corner-radius, 22px) var(--tile-corner-radius, 22px); background: #fffaf0; }
    .hero-images { position: relative; height: 462px; overflow: hidden; background: #140c04; }
    :root[data-adaptive-hero="on"] .hero-images { height: clamp(20rem, 65svh, 28.875rem); }
    .hero-image { position: absolute; inset: 0; opacity: 0; transition: opacity var(--hero-fade-duration, ${heroSettings.fadeDurationMs}ms) ease; }
    .hero-image img { position: absolute; inset: 0; width: 100%; height: 100%; }
    .hero-backdrop { display: block; object-fit: cover; filter: blur(14px) brightness(.65); transform: scale(1.12); pointer-events: none; }
    .hero-foreground { object-fit: contain; padding: 8px; }
    .hero-image.is-active { opacity: 1; }
    .hero-content { position: absolute; inset: auto 0 0; padding: 48px 24px 24px; text-align: center; }
    .hero-title { margin: 0 0 20px; color: #fff8ed; text-shadow: 0 1px 4px rgb(0 0 0 / 70%); font-family: Georgia, serif; font-size: 26px; font-weight: 400; line-height: 1.25; white-space: pre-line; }
    .hero-cta { display: inline-block; padding: 14px 30px; border-radius: 999px; background: #85400f; color: #fff; font-family: sans-serif; font-size: 15px; font-weight: 600; text-decoration: none; box-shadow: 0 8px 22px -8px rgba(0,0,0,.55); transition: background-color 150ms ease; }
    .hero-cta:hover { background: #73330f; }
    .hero-cta:active { background: #62290c; }
    @media (min-width: 1024px) {
      .hero-images { height: 600px; }
      :root[data-adaptive-hero="on"] .hero-images { height: clamp(22.5rem, 70svh, 37.5rem); }
      .hero-title { font-size: 36px; }
    }
    @media (prefers-reduced-motion: reduce) {
      .hero-image, .hero-image img { transition: none; }
    }
  </style>
</head>
<body>
  <section class="hero" data-title-en="${titleEn}" data-title-kn="${titleKn}" data-cta-en="${ctaEn}" data-cta-kn="${ctaKn}">
    <div class="hero-images">${slides}
    </div>
    <div class="hero-content">
      <h1 class="hero-title">${activeTitle}</h1>
      <a class="hero-cta" href="${escapeHtml(resolveHeroHref(hero.href, basePath))}">${activeCta}</a>
    </div>
  </section>
  <script>
    (() => {
      ${uiSchema}
      const hero = document.querySelector(".hero");
      const slides = [...document.querySelectorAll(".hero-image")];
      let active = 0;
      let timer = null;
      let settings = parseUiSettings(${JSON.stringify(uiDefaults)});
      let warnedAboutStorage = false;
      const readPreference = (key) => {
        try { return localStorage.getItem(key); }
        catch (error) {
          if (!warnedAboutStorage) {
            warnedAboutStorage = true;
            console.warn("[preferences] localStorage unavailable; using default preferences.", error);
          }
          return null;
        }
      };
      const applyPresentationPreferences = () => {
        const stored = readPreference(${JSON.stringify(uiSettingsStorageKey)});
        try {
          settings = parseUiSettings(validateUiPreferences(stored === null ? ${JSON.stringify(uiDefaults)} : JSON.parse(stored), ${JSON.stringify(uiDefaults)}));
        } catch (error) {
          if (!(error instanceof SyntaxError) && !(error instanceof UiSettingsError)) throw error;
          console.warn("[preferences] Invalid saved UI settings; using configured defaults.", error);
          settings = parseUiSettings(${JSON.stringify(uiDefaults)});
        }
        document.documentElement.style.setProperty("--tile-corner-radius", settings.presentationSettings.tileCornerRadius + "px");
        document.documentElement.style.setProperty("--hero-fade-duration", settings.heroSettings.fadeDurationMs + "ms");
      };
      applyPresentationPreferences();
      const applyLanguage = (lang) => {
        if (lang !== "en" && lang !== "kn") return;
        document.documentElement.lang = lang;
        const curSlide = slides[active];
        const slideTitle = curSlide?.dataset?.[lang === "kn" ? "titleKn" : "titleEn"] || hero.dataset[lang === "kn" ? "titleKn" : "titleEn"];
        document.title = slideTitle;
        const titleEl = document.querySelector(".hero-title");
        if (titleEl) titleEl.textContent = slideTitle;
        const ctaEl = document.querySelector(".hero-cta");
        if (ctaEl) {
          ctaEl.textContent = hero.dataset[lang === "kn" ? "ctaKn" : "ctaEn"];
          const curHref = curSlide?.dataset?.href;
          if (curHref) ctaEl.setAttribute("href", curHref);
        }
      };
      applyLanguage(new URLSearchParams(location.search).get("lang") || readPreference("shiroor-lang") || "${escapeHtml(lang)}");
      window.addEventListener("storage", (event) => {
        if (event.key === null || event.key === ${JSON.stringify(uiSettingsStorageKey)}) {
          applyPresentationPreferences();
          startHero();
        }
        if (event.key === "shiroor-lang") applyLanguage(event.newValue);
      });
      window.addEventListener("site-language-change", () => applyLanguage(readPreference("shiroor-lang")));
      function startHero() {
        if (timer !== null) window.clearInterval(timer);
        timer = null;
        if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches || !settings.heroSettings.autoplay || slides.length <= 1) return;
        timer = window.setInterval(() => {
          slides[active].classList.remove("is-active");
          slides[active].setAttribute("aria-hidden", "true");
          active = (active + 1) % slides.length;
          slides[active].classList.add("is-active");
          slides[active].setAttribute("aria-hidden", "false");
          const curLang = document.documentElement.lang || "en";
          const nextTitle = slides[active]?.dataset?.[curLang === "kn" ? "titleKn" : "titleEn"];
          if (nextTitle) {
            document.title = nextTitle;
            const titleEl = document.querySelector(".hero-title");
            if (titleEl) titleEl.textContent = nextTitle;
          }
          const nextHref = slides[active]?.dataset?.href;
          if (nextHref) {
            const ctaEl = document.querySelector(".hero-cta");
            if (ctaEl) ctaEl.setAttribute("href", nextHref);
          }
        }, settings.heroSettings.intervalMs);
      }
      startHero();
    })();
  </script>
</body>
</html>
`;

  const heroDir = path.join(rootDir, "src", "gen", "hero-images");
  mkdirSync(heroDir, { recursive: true });
  writeFileSync(path.join(heroDir, "index.html"), html, "utf8");
}

// ── Build ────────────────────────────────────────────────────────────────────

const config = loadConfig();
const navigation = loadNavigation(rootDir);
const env = resolveEnvironment(config);
const developerOptions = developerOptionsForEnvironment(env.name);
const imageLookup = loadImageConfig(env.name);
const mode = describeContentMode(env.content_mode, env.default_variant);
const languageCodes = discoverLanguages(config);
const defaultLang = config.site.default_language;
const defaultHero = loadDefaultHero(imageLookup);

const defaultContent = resolveImagePaths(loadLanguage(config, defaultLang), imageLookup);

const discoveredConnectContent = discoverConnectContent(env.base_path ?? "");
const realContent = {};
const placeholderContent = {};
const descriptors = [];
const fallbackReport = {};

for (const code of languageCodes) {
  const raw = code === defaultLang
    ? defaultContent
    : resolveImagePaths(loadLanguage(config, code), imageLookup);
  const fallbacks = [];
  const translated = code === defaultLang
    ? raw
    : mergeOverDefault(defaultContent, raw, fallbacks);
  const merged = resolveFooterLinks(applyNavigation(translated, navigation), discoveredConnectContent.connectLinks, `${code}.json`);
  validateActionCopy(merged.public_actions, `${config.content.languages_dir}/${code}.json`);
  for (const field of uiFieldDefinitions) {
    const copy = merged.developer_options;
    if (!copy?.groups?.[field.group] || !copy.fields?.[`${field.group}.${field.key}`]?.label ||
        field.kind === "choice" && field.options.some((option) => !copy.choices?.[option])) {
      throw new Error(`${code}.json: developer_options needs labels for ${field.group}.${field.key}.`);
    }
  }

  if (fallbacks.length) fallbackReport[code] = fallbacks;

  descriptors.push(createLanguageDescriptor(
    code, raw._language, merged._language, defaultLang, `${config.content.languages_dir}/${code}.json`,
  ));

  if (mode.includesReal) realContent[code] = appendDeveloperNavigation(merged, developerOptions);
  if (mode.includesPlaceholder) placeholderContent[code] = appendDeveloperNavigation(toPlaceholders(merged, code), developerOptions);
}

const content = mode.defaultVariant === "real" ? realContent : placeholderContent;
const alternateContent = mode.switchable
  ? mode.defaultVariant === "real" ? placeholderContent : realContent
  : null;
const discoveredParampara = discoverParampara(languageCodes, defaultLang);
const placeholderParamparaContent = placeholderParampara(discoveredParampara);
const parampara = mode.defaultVariant === "real" ? discoveredParampara : placeholderParamparaContent;
const alternateParampara = mode.switchable
  ? mode.defaultVariant === "real" ? placeholderParamparaContent : discoveredParampara
  : null;
const actionDestinations = resolveActionSettings(loadActionSettings(), discoveredConnectContent.connectLinks);
const { generatePaymentQr } = await import("../build/payment-qr.mjs");
const paymentQrDataUrl = await generatePaymentQr(actionDestinations.payment);
const placeholderConnect = placeholderConnectContent(discoveredConnectContent);
const connectContent = mode.defaultVariant === "real" ? discoveredConnectContent : placeholderConnect;
const alternateConnectContent = mode.switchable
  ? mode.defaultVariant === "real" ? placeholderConnect : discoveredConnectContent
  : null;
const realHeroTitles = resolveHeroTitles(defaultHero, languageCodes, defaultLang);
const placeholderHeroTitles = Object.fromEntries(languageCodes.map((code) => [
  code, makePlaceholder("hero.default.title", realHeroTitles[code], code),
]));
const placeholderSlides = (defaultHero.slides ?? []).map((slide, index) => {
  const slideTitles = Object.fromEntries(languageCodes.map((code) => [
    code, makePlaceholder(`hero.${index}.title`, slide.titles[code] ?? slide.title_en, code),
  ]));
  return {
    ...slide,
    titles: slideTitles,
    title_en: slideTitles.en ?? slideTitles[defaultLang],
    title_kn: slideTitles.kn ?? slideTitles[defaultLang],
  };
});
const placeholderHero = {
  ...defaultHero,
  slides: placeholderSlides,
  title_en: makePlaceholder("hero.default.title", defaultHero.title_en, "en"),
  title_kn: makePlaceholder("hero.default.title", defaultHero.title_kn, "kn"),
};
const hero = mode.defaultVariant === "real" ? defaultHero : placeholderHero;
const alternateHero = mode.switchable
  ? mode.defaultVariant === "real" ? placeholderHero : defaultHero
  : null;
const toHomeHero = (heroData) => {
  const slides = (heroData.slides ?? []).map((slide) => {
    const rawImg = slide.image;
    const imgObj = typeof rawImg === "string"
      ? { landscape: imageLookup.get(rawImg) ?? rawImg, portrait: imageLookup.get(rawImg) ?? rawImg }
      : {
          landscape: imageLookup.get(rawImg.landscape) ?? rawImg.landscape,
          portrait: imageLookup.get(rawImg.portrait) ?? rawImg.portrait,
        };
    return {
      titles: slide.titles,
      title_en: slide.title_en,
      title_kn: slide.title_kn,
      href: slide.href,
      image: imgObj,
      enabled: slide.enabled ?? false,
    };
  });
  return {
    slides,
    titles: heroData === placeholderHero ? placeholderHeroTitles : realHeroTitles,
    href: heroData.href,
    images: (heroData.images ?? slides.map((s) => s.image.landscape)).map((image) => imageLookup.get(image) ?? image),
  };
};
const homeHero = toHomeHero(hero);
const alternateHomeHero = alternateHero ? toHomeHero(alternateHero) : null;

writeRobots(env, config);

const outDir = path.join(rootDir, "src", "gen");
mkdirSync(outDir, { recursive: true });
mkdirSync(path.join(outDir, "settings"), { recursive: true });
writeFileSync(
  path.join(outDir, "settings", "actions.ts"),
  `// Generated by scripts/generate-content.mjs — do not edit\n` +
    `export const actionDestinations = ${JSON.stringify(actionDestinations)} as const;\n` +
    `export const paymentQrDataUrl = ${JSON.stringify(paymentQrDataUrl)};\n`,
  "utf8",
);
const discoveredParamparaIntro = loadParamparaIntro(rootDir);
const placeholderParamparaIntroContent = placeholderParamparaIntro(discoveredParamparaIntro);
const paramparaIntro = mode.defaultVariant === "real" ? discoveredParamparaIntro : placeholderParamparaIntroContent;
const alternateParamparaIntro = mode.switchable
  ? mode.defaultVariant === "real" ? placeholderParamparaIntroContent : discoveredParamparaIntro
  : null;

writeHeroImages(hero, content, defaultLang, env.base_path ?? "");
writeParamparaArtifacts(parampara, alternateParampara, content, defaultLang, paramparaIntro, alternateParamparaIntro);
writeConnectArtifacts(connectContent, alternateConnectContent);

const discoveredStoryContent = discoverStoryContent();
const placeholderStory = placeholderStoryContent(discoveredStoryContent);
const storyContent = mode.defaultVariant === "real" ? discoveredStoryContent : placeholderStory;
const alternateStoryContent = mode.switchable
  ? mode.defaultVariant === "real" ? placeholderStory : discoveredStoryContent
  : null;
writeStoryArtifacts(storyContent, alternateStoryContent);

function discoverStaticRoutes(dir, prefix = "") {
  const routes = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (!entry.startsWith("[") && !entry.startsWith("_")) {
        routes.push(...discoverStaticRoutes(full, `${prefix}/${entry}`));
      }
    } else if (entry === "page.tsx") {
      routes.push(prefix || "/");
    }
  }
  return routes;
}

const routes = [
  ...discoverStaticRoutes(path.join(rootDir, "src", "app")),
  ...content[defaultLang].learn.flatMap((item) => item.id ? [`/learn/${item.id}`] : []),
  ...discoveredParampara[defaultLang].map((guru) => `/history/parampara/${guru.id}`),
].filter((route, index, all) => all.indexOf(route) === index).sort();

const langUnion = languageCodes.map((c) => `"${c}"`).join(" | ");
const generated = `// AUTO-GENERATED by scripts/generate-content.mjs — do not edit directly.
// Edit canonical files in content/, library/ and settings/, then rerun \`npm run content:build\`.
//
// Built for SITE_ENV="${env.name}" (content_mode: ${env.content_mode}).
import type { ContentShape, LanguageDescriptor } from "@/lib/content-types";

export type Lang = ${langUnion};

/** Language every other language falls back to, from config/site.yml. */
export const defaultLang: Lang = "${defaultLang}";

/** Environment this bundle was built for. */
export const siteEnv = "${env.name}";

/** Whether the server-rendered copy uses generated placeholders. */
export const isPlaceholderContent = ${mode.defaultVariant === "placeholder"};

/** Initial copy mode for server rendering and first-time visitors. */
export const defaultContentMode = "${mode.defaultVariant}" as const;

/** Whether this build enables the local runtime content selector. */
export const isContentSwitchable = ${mode.switchable};

/** Developer page availability and browser-local image preference defaults. */
export const developerOptions = ${JSON.stringify(developerOptions, null, 2)} as const;

/**
 * Environment settings resolved from config/site.yml at build time, so pages can
 * apply them without reading configuration at runtime (there is no server).
 */
export const siteConfig = ${JSON.stringify(
  {
    env: env.name,
    productionUrl: config.site.production_url,
    basePath: env.base_path ?? "",
    indexable: Boolean(env.indexable),
  },
  null,
  2
)} as const;

/** Public app routes, including active learning and lineage detail pages. */
export const routes = ${JSON.stringify(routes, null, 2)} as const;

/** Utility destinations owned by settings/navigation.json. */
export const navigationRoutes = ${JSON.stringify(navigation.routes, null, 2)} as const;

/** Discovered languages, in switcher order. Add a file to content/languages/ to extend. */
export const languages: LanguageDescriptor[] = ${JSON.stringify(descriptors, null, 2)};

/** Home hero selected from the configured default copy mode. */
export interface HeroSlideImage {
  landscape: string;
  portrait: string;
}

export interface HomeHeroSlide {
  titles: Record<Lang, string>;
  title_en: string;
  title_kn: string;
  href: string;
  image: HeroSlideImage;
  enabled?: boolean;
}

export interface HomeHeroData {
  slides: HomeHeroSlide[];
  titles: Record<Lang, string>;
  href: string;
  images: string[];
}
export const homeHero: HomeHeroData = ${JSON.stringify(homeHero, null, 2)};
export const alternateHomeHero: HomeHeroData | null = ${JSON.stringify(alternateHomeHero, null, 2)};

export const content = ${JSON.stringify(content, null, 2)} as unknown as Record<Lang, ContentShape>;

/** Alternate copy variant for switchable environments; null otherwise. */
export const alternateContent = ${JSON.stringify(alternateContent, null, 2)} as unknown as Record<Lang, ContentShape> | null;

export type { ContentShape } from "@/lib/content-types";
`;

writeFileSync(path.join(outDir, "content.ts"), generated, "utf8");

// ── Report ───────────────────────────────────────────────────────────────────

console.log(
  `[content] env=${env.name} mode=${env.content_mode} ` +
    `languages=[${languageCodes.join(", ")}]`
);

for (const [code, fallbacks] of Object.entries(fallbackReport)) {
  const preview = fallbacks.slice(0, 8).join(", ");
  const more = fallbacks.length > 8 ? `, …and ${fallbacks.length - 8} more` : "";
  console.warn(
    `[content] ${code}.json is missing ${fallbacks.length} key(s); showing ${defaultLang} for: ${preview}${more}`
  );
}

if (mode.contentMode === "placeholder") {
  console.log(`[content] placeholder mode — real text is not included in this build.`);
} else if (mode.switchable) {
  console.log(
    `[content] switchable mode — real and placeholder text are included; ` +
      `${mode.defaultVariant} is the default.`
  );
}
