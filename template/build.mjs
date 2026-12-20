import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { assertSiteCovers } from "./cover-guard.mjs";
import { assertChoiceCounts } from "./choices-guard.mjs";
import { seoCopy, titles } from "./titles.mjs";

// IndexNow のキー。発注側が指定した文字列を入れる。空のときはキーファイルを出さない。
const INDEXNOW_KEY = "fad988025e5c01a40fc13dac65866c37";
// Amazon アソシエイトのトラッキングID。空のときは商品URLに tag を付けない。
const AMAZON_ASSOCIATE_TAG = "koiketto-22";
// 分野ページの import は上の titles の import から離してある。
import {
  buildCatalog,
  fieldNavHtml,
  gtagBlock,
  injectFieldDeepLink,
  injectFieldNav,
  publishedProjects,
  questionTotal,
  renderFieldPage,
  sharoshiSearch,
  sitemapXml,
  upsertSearchHead
} from "./field-pages.mjs";

const check = process.argv.includes("--check");
const root = new URL("../", import.meta.url);
const source = async (file) => (await readFile(new URL(file, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const [layout, engine] = await Promise.all([source("index.html"), source("engine.js")]);
const emptyDataMarker = "qual-sites-empty-v1";
const htmlText = (value) => value.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[char]));
const htmlAttr = (value) => htmlText(value).replaceAll("\"", "&quot;");
const hash = (value) => "'sha256-" + createHash("sha256").update(value).digest("base64") + "'";
let failed = false;

async function emit(file, expected, preserveData = false) {
  const destination = new URL(file, root);
  let existing;
  try {
    existing = (await readFile(destination, "utf8")).replace(/\r\n/g, "\n");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (existing === expected) return;
  if (preserveData && existing != null) {
    // 既存の data.js は空のガワでも書き換えない。問題データの正本は API 生成分。
    return;
  }
  if (check) {
    failed = true;
    console.error("Generated file is missing or outdated: " + file);
    return;
  }
  await mkdir(new URL("./", destination), { recursive: true });
  await writeFile(destination, expected, "utf8");
}

async function removeGenerated(file) {
  const destination = new URL(file, root);
  try {
    await readFile(destination);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (check) {
    failed = true;
    console.error("Generated file should be absent: " + file);
    return;
  }
  await unlink(destination);
}

function indexNowFilename() {
  if (INDEXNOW_KEY === "") return "";
  if (!/^[A-Za-z0-9-]{8,128}$/.test(INDEXNOW_KEY)) {
    throw new Error("INDEXNOW_KEY must be 8-128 characters of letters, digits, and hyphens, or empty.");
  }
  return INDEXNOW_KEY + ".txt";
}

function amazonHref(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid amazonUrl: " + url);
  }
  if (parsed.protocol !== "https:") throw new Error("amazonUrl must be https: " + url);
  const tag = AMAZON_ASSOCIATE_TAG.trim();
  if (!tag) return url;
  parsed.searchParams.set("tag", tag);
  return parsed.href;
}

function normalizeCover(url) {
  if (url.startsWith("https://")) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("Invalid bookCover: " + url);
    }
    if (parsed.username || parsed.password) throw new Error("bookCover must not include credentials: " + url);
    return parsed.href;
  }
  // サイト内の画像。data: や外部スキーム、親ディレクトリ参照は受け付けない。
  if (!/^(?:[\w.-]+\/)*[\w.-]+$/.test(url)) throw new Error("Invalid bookCover path: " + url);
  return url;
}

function siteOrigin(project) {
  if (!Number.isInteger(project) || project < 1) throw new Error("Invalid project number: " + project);
  return "https://sora-lab-" + project + ".pages.dev/";
}

function defaultDescription(examTitle) {
  return examTitle + "の書籍連動練習サイトです。書籍と同じ問題で、択一と一問一答の練習ができます。";
}

function seoHead(pageTitle, description, origin) {
  return [
    `<meta name="description" content="${htmlAttr(description)}">`,
    `<link rel="canonical" href="${htmlAttr(origin)}">`,
    `<meta property="og:title" content="${htmlAttr(pageTitle)}">`,
    `<meta property="og:description" content="${htmlAttr(description)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:url" content="${htmlAttr(origin)}">`
  ].map((line) => "  " + line).join("\n");
}

// seoCopy があるサイトだけ title と description を置き換える。
// description を置いたサイトは、public でなくても meta / canonical / OGP を出す。
function resolveSearch(slug, pageTitle, examTitle, isPublic) {
  const custom = seoCopy[slug];
  if (!custom) {
    return { title: pageTitle, description: defaultDescription(examTitle), emit: isPublic };
  }
  if (typeof custom.pageTitle !== "string" || custom.pageTitle.trim() === "") {
    throw new Error("seoCopy.pageTitle is required: " + slug);
  }
  if (typeof custom.description !== "string" || custom.description.trim() === "") {
    throw new Error("seoCopy.description is required: " + slug);
  }
  return { title: custom.pageTitle, description: custom.description, emit: true };
}

function robotsTxt(isPublic, origin) {
  if (!isPublic) return "User-agent: *\nDisallow: /\n";
  return "User-agent: *\nAllow: /\n\nSitemap: " + origin + "sitemap.xml\n";
}


// sites/<slug>/ 直下の google*.html は Search Console の確認ファイル。
// 生成では書き換えず、再生成後も同じバイト列のまま残す。
async function snapshotGoogleFiles(folder) {
  const dir = new URL(folder, root);
  let names = [];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error.code === "ENOENT") return async () => {};
    throw error;
  }
  const files = [];
  for (const name of names) {
    if (!/^google.*\.html$/.test(name)) continue;
    files.push([name, await readFile(new URL(name, dir))]);
  }
  return async () => {
    for (const [name, bytes] of files) {
      const destination = new URL(folder + name, root);
      let current;
      try {
        current = await readFile(destination);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (current && current.equals(bytes)) continue;
      if (check) {
        failed = true;
        console.error("Google verification file is missing or modified: " + folder + name);
        continue;
      }
      await mkdir(new URL("./", destination), { recursive: true });
      await writeFile(destination, bytes);
    }
  };
}

const indexNowName = indexNowFilename();
const seenProjects = new Set();
const repoRoot = fileURLToPath(root);

for (const slug of Object.keys(seoCopy)) {
  if (!titles[slug]) throw new Error("seoCopy slug is not a site: " + slug);
}

for (const [slug, settings] of Object.entries(titles)) {
  await assertSiteCovers(repoRoot, slug, settings.amazonLinks);
  await assertChoiceCounts(repoRoot, slug, settings.choiceCount);
}

for (const [slug, settings] of Object.entries(titles)) {
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(slug) || !/^#[0-9a-f]{6}$/i.test(settings.theme) || !/^#[0-9a-f]{6}$/i.test(settings.accent ?? "")) {
    throw new Error("Invalid slug or theme: " + slug);
  }
  if (typeof settings.public !== "boolean") throw new Error("public flag must be boolean: " + slug);
  if (!Number.isInteger(settings.project) || settings.project < 1) {
    throw new Error("Invalid project number: " + slug);
  }
  if (seenProjects.has(settings.project)) throw new Error("Duplicate project number: " + settings.project);
  seenProjects.add(settings.project);
  const isPublic = settings.public === true;
  const origin = siteOrigin(settings.project);
  const config = {
    bookName: settings.title + " オリジナル問題集",
    bookStatus: "書籍は発刊準備中",
    storagePrefix: "book:" + slug + ":",
    ...settings,
    tool: "qual-" + slug
  };
  // choiceCount はビルド時ガード専用の設定で、公開ページには出さない。
  delete config.choiceCount;
  if (typeof config.amazonUrl === "string" && config.amazonUrl !== "") {
    config.amazonUrl = amazonHref(config.amazonUrl);
  } else {
    delete config.amazonUrl;
  }
  if (Array.isArray(config.amazonLinks) && config.amazonLinks.length) {
    config.amazonLinks = config.amazonLinks.map((link) => {
      const normalized = {
        label: String(link?.label ?? "").trim(),
        url: amazonHref(String(link?.url ?? ""))
      };
      if (typeof link?.cover === "string" && link.cover.trim()) {
        normalized.cover = normalizeCover(link.cover.trim());
      }
      return normalized;
    });
  } else {
    delete config.amazonLinks;
  }
  if (typeof settings.bookName === "string" && settings.bookName.trim()) {
    config.bookName = settings.bookName.trim();
    config.bookNamePinned = true;
  }
  if (typeof settings.bookStatus === "string" && settings.bookStatus.trim()) {
    config.bookStatus = settings.bookStatus.trim();
    config.bookStatusPinned = true;
  }
  if (typeof config.bookCover === "string" && config.bookCover.trim()) {
    config.bookCover = normalizeCover(config.bookCover.trim());
  } else {
    delete config.bookCover;
  }
  const coverOrigins = new Set();
  if (typeof config.bookCover === "string" && config.bookCover.startsWith("https://")) {
    coverOrigins.add(new URL(config.bookCover).origin);
  }
  if (Array.isArray(config.amazonLinks)) {
    for (const link of config.amazonLinks) {
      if (typeof link.cover === "string" && link.cover.startsWith("https://")) {
        coverOrigins.add(new URL(link.cover).origin);
      }
    }
  }
  const coverOrigin = [...coverOrigins].join(" ");
  const pageTitle = config.title + " | 書籍連動 練習サイト";
  const search = resolveSearch(slug, pageTitle, config.title, isPublic);
  const configJSON = JSON.stringify(config, null, 2);
  const html = layout
    .replace("{{PAGE_TITLE}}", () => htmlText(search.title))
    .replace("{{SEO_HEAD}}\n", () => search.emit ? seoHead(search.title, search.description, origin) + "\n" : "")
    .replace("{{EXAM_TITLE}}", () => htmlText(config.title))
    .replace("{{THEME}}", () => config.theme)
    .replace("{{ACCENT}}", () => config.accent)
    .replace("{{TOOL}}", () => config.tool)
    .replace("{{ENGINE}}", () => engine.trimEnd().replace("/* TITLE_CONFIG */ null",
      () => configJSON.replaceAll("<", "\\u003c")));
  const folder = "sites/" + slug + "/";
  if (Object.hasOwn(publishedProjects, slug) && settings.project !== publishedProjects[slug]) {
    throw new Error("Published project number mismatch: " + slug);
  }
  const examData = Object.hasOwn(publishedProjects, slug)
    ? JSON.parse(await readFile(new URL(folder + "data.js", root), "utf8"))
    : null;
  const catalog = examData ? buildCatalog(slug, settings, examData) : [];
  if (examData && catalog.length === 0) throw new Error("Published site produced no field pages: " + slug);
  let pageHtml = html;
  let fieldCss = "";
  const fieldPages = [];
  if (catalog.length) {
    const nav = fieldNavHtml(catalog);
    pageHtml = injectFieldDeepLink(injectFieldNav(pageHtml, nav));
    const gtag = gtagBlock(layout);
    for (const field of catalog) {
      const page = renderFieldPage({
        origin, examTitle: settings.title, theme: settings.theme, accent: settings.accent, field, gtag
      });
      fieldPages.push(page);
      fieldCss = page.css;
    }
  }
  // seoCopy があるときは、その文面を正とする。無いときだけ件数から検索文を組む。
  if (slug === "sharoshi" && !seoCopy.sharoshi) {
    const total = questionTotal(slug, examData, catalog);
    if (total > 0) {
      const allExplained = catalog.length > 0 && catalog.every((field) => field.explained === field.count);
      const generated = sharoshiSearch(total, allExplained);
      pageHtml = upsertSearchHead(pageHtml, generated.title, generated.description, origin);
    }
  }
  const scripts = [...pageHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => hash(match[1]));
  const style = pageHtml.match(/<style>([\s\S]*?)<\/style>/)[1];
  const headers = [
    "/*",
    "  X-Content-Type-Options: nosniff",
    "  X-Frame-Options: DENY",
    "  Referrer-Policy: no-referrer",
    "  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), display-capture=()",
    "  Cross-Origin-Opener-Policy: same-origin",
    "  Content-Security-Policy: default-src 'none'; script-src " + scripts.join(" ") +
      " https://challenges.cloudflare.com https://www.googletagmanager.com; style-src " + hash(style) +
      "; img-src 'self' data: https://sq-feedback-api.sola-labo.workers.dev https://www.google-analytics.com" +
      (coverOrigin ? " " + coverOrigin : "") +
      "; connect-src 'self' https://sq-questions-api.sola-labo.workers.dev https://sq-feedback-api.sola-labo.workers.dev https://challenges.cloudflare.com https://www.google-analytics.com https://region1.google-analytics.com" +
      "; frame-src https://challenges.cloudflare.com; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    "",
    "/data.js",
    "  Content-Type: application/json; charset=utf-8",
    ""
  ].join("\n");
  let headerText = headers;
  if (fieldCss) {
    const extra = hash(fieldCss);
    const token = "style-src " + hash(style);
    if (!headerText.includes(token)) throw new Error("CSP style-src missing: " + slug);
    headerText = headerText.replace(token, token + " " + extra);
    const fieldScripts = [...fieldPages[0].html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => hash(match[1]));
    for (const item of fieldScripts) {
      if (!scripts.includes(item)) throw new Error("Field page script is outside CSP: " + slug);
    }
    const fieldStyleInner = fieldPages[0].html.match(/<style>([\s\S]*?)<\/style>/)[1];
    if (hash(fieldStyleInner) !== extra) throw new Error("Field style hash mismatch: " + slug);
  }
  const data = JSON.stringify({
    _generatedBy: emptyDataMarker,
    sets: [],
    questions: [],
    config: { bookName: config.bookName, bookStatus: config.bookStatus }
  }, null, 2) + "\n";
  const restoreGoogle = await snapshotGoogleFiles(folder);
  const fieldPaths = fieldPages.map((page) => page.path);
  let fieldNames = [];
  try {
    fieldNames = await readdir(new URL(folder + "fields/", root));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const expectedFieldNames = new Set(fieldPaths.map((path) => path.slice("fields/".length)));
  const jobs = [
    emit(folder + "index.html", pageHtml),
    emit(folder + "_headers", headerText),
    emit(folder + "data.js", data, true),
    emit(folder + "robots.txt", robotsTxt(isPublic, origin))
  ];
  for (const name of fieldNames) {
    if (name.endsWith(".html") && !expectedFieldNames.has(name)) {
      jobs.push(removeGenerated(folder + "fields/" + name));
    }
  }
  for (const page of fieldPages) jobs.push(emit(folder + page.path, page.html));
  if (isPublic || fieldPaths.length) jobs.push(emit(folder + "sitemap.xml", sitemapXml(origin, fieldPaths)));
  else jobs.push(removeGenerated(folder + "sitemap.xml"));
  if (indexNowName) jobs.push(emit(folder + indexNowName, INDEXNOW_KEY));
  await Promise.all(jobs);
  await restoreGoogle();
}
if (failed) process.exitCode = 1;
