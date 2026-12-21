// 公開済み3サイトだけ分野ページを出す。未公開サイトの HTML は変えない。
// public フラグと data.js はここでは書き換えない。
export const publishedProjects = {
  "shobo-4": 443,
  ishuu: 434,
  sharoshi: 435,
  gyosei: 436,
  takken: 431
};

// sites/sharoshi/data.js は空のガワのままにする。
// 件数は 2026-12-14 に本番 https://sora-lab-435.pages.dev/data.js の questions を
// field ごとに数えた値。同じ件数を公開 API（qual-sharoshi）でも確認した。
// 全375問が5肢の択一で、explanation があった。
// ローカル data.js に questions が入ったあとは、そちらの件数だけを使う。
const sharoshiMeasuredCounts = {
  "1": 53,
  "2": 36,
  "3": 42,
  "4": 41,
  "5": 39,
  "6": 37,
  "7": 37,
  "8": 35,
  "9": 26,
  "10": 29
};

const fieldIdPattern = /^[A-Za-z0-9-]{1,32}$/;

export function formatCount(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid question count: " + value);
  return value.toLocaleString("ja-JP");
}

function escapeText(value) {
  return value.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[char]));
}

function escapeAttr(value) {
  return escapeText(value).replaceAll("\"", "&quot;");
}

function fieldIdOf(value) {
  if (Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value !== "") return value;
  return "";
}

function collectQuestions(data) {
  const rows = [];
  for (const set of Array.isArray(data?.sets) ? data.sets : []) {
    if (set && Array.isArray(set.questions)) rows.push(...set.questions);
  }
  if (Array.isArray(data?.questions)) rows.push(...data.questions);
  const seen = new Set();
  const questions = [];
  for (const question of rows) {
    if (!question || typeof question !== "object") continue;
    const id = question.id;
    const key = typeof id === "string" || Number.isSafeInteger(id) ? "id:" + id : "";
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    questions.push(question);
  }
  return questions;
}

function hasExplanation(question) {
  const explanation = question?.explanation;
  if (!explanation || typeof explanation !== "object") return false;
  if (typeof explanation.summary === "string" && explanation.summary.trim()) return true;
  if (Array.isArray(explanation.options) && explanation.options.length > 0) return true;
  if (Array.isArray(explanation.legal_basis) && explanation.legal_basis.length > 0) return true;
  return false;
}

function sortFieldIds(ids) {
  return [...ids].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

function tally(questions) {
  const counts = new Map();
  const names = new Map();
  const choice = new Map();
  const descriptive = new Map();
  const explained = new Map();
  for (const question of questions) {
    const id = fieldIdOf(question.field);
    if (!id) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
    const name = typeof question.field_name === "string" ? question.field_name : "";
    if (name) {
      const previous = names.get(id);
      if (previous && previous !== name) {
        throw new Error("Field name mismatch for " + id + ": " + previous + " / " + name);
      }
      names.set(id, name);
    }
    if (question.type === "descriptive") descriptive.set(id, (descriptive.get(id) ?? 0) + 1);
    else choice.set(id, (choice.get(id) ?? 0) + 1);
    if (hasExplanation(question)) explained.set(id, (explained.get(id) ?? 0) + 1);
  }
  return { counts, names, choice, descriptive, explained };
}

function entry(id, name, stats) {
  if (!fieldIdPattern.test(id)) throw new Error("Field id cannot be a page name: " + id);
  if (typeof name !== "string" || name.trim() === "") throw new Error("Field name missing: " + id);
  const count = stats.counts.get(id) ?? 0;
  const choice = stats.choice.get(id) ?? 0;
  const descriptive = stats.descriptive.get(id) ?? 0;
  const explained = stats.explained.get(id) ?? 0;
  if (choice + descriptive !== count) {
    throw new Error("Field tally mismatch: " + id);
  }
  return { id, name: name.trim(), count, choice, descriptive, explained };
}

function configuredFields(settings) {
  if (!Array.isArray(settings.fields) || settings.fields.length === 0) {
    throw new Error("fields missing: " + settings.title);
  }
  return settings.fields.map((field) => ({ id: String(field.id), name: field.name }));
}

function sharoshiFallback(settings) {
  const configured = configuredFields(settings);
  if (configured.some((field) => !Object.hasOwn(sharoshiMeasuredCounts, field.id)) ||
      Object.keys(sharoshiMeasuredCounts).length !== configured.length) {
    throw new Error("Sharoshi field ids do not match the measured counts");
  }
  const total = Object.values(sharoshiMeasuredCounts).reduce((sum, count) => sum + count, 0);
  if (total !== 375) throw new Error("Sharoshi measured counts must sum to 375");
  return configured.map((field) => {
    const count = sharoshiMeasuredCounts[field.id];
    return {
      id: field.id,
      name: field.name,
      count,
      choice: count,
      descriptive: 0,
      explained: count
    };
  });
}

export function buildCatalog(slug, settings, data) {
  if (!Object.hasOwn(publishedProjects, slug)) return [];
  const questions = collectQuestions(data);
  if (slug === "sharoshi" && questions.length === 0) return sharoshiFallback(settings);
  const stats = tally(questions);
  const counted = [...stats.counts.values()].reduce((sum, count) => sum + count, 0);
  if (counted !== questions.length) {
    throw new Error(slug + ": some questions have no field (" + counted + "/" + questions.length + ")");
  }
  const configured = configuredFields(settings);
  const configuredIds = new Set(configured.map((field) => field.id));
  const matched = [...stats.counts.keys()].filter((id) => configuredIds.has(id));
  const matchedCount = matched.reduce((sum, id) => sum + stats.counts.get(id), 0);
  let catalog;
  if (questions.length > 0 && matchedCount === 0) {
    // 分野別モードの設定IDが問題の field と一つも一致しないときは、
    // 問題データの field と field_name を分類として使う（維持修繕の f1〜f9）。
    catalog = sortFieldIds([...stats.counts.keys()]).map((id) => entry(id, stats.names.get(id) || id, stats));
  } else {
    catalog = configured
      .map((field) => entry(field.id, field.name, stats))
      .filter((field) => field.count > 0);
  }
  const sum = catalog.reduce((total, field) => total + field.count, 0);
  if (sum !== questions.length) {
    throw new Error(slug + ": field pages " + sum + " != questions " + questions.length);
  }
  return catalog;
}

export function questionTotal(slug, data, catalog) {
  const questions = collectQuestions(data);
  if (questions.length > 0) return questions.length;
  if (slug === "sharoshi") return catalog.reduce((sum, field) => sum + field.count, 0);
  return 0;
}

export function sharoshiSearch(total, allExplained) {
  const count = formatCount(total);
  const title = "社会保険労務士の練習問題 | 無料" + count + "問";
  const description = allExplained
    ? "社会保険労務士の練習問題" + count + "問を無料で解けます。択一・一問一答に対応し、分野別の解説付きで復習できます。"
    : "社会保険労務士の練習問題" + count + "問を無料で解けます。択一・一問一答に対応し、分野別に復習できます。";
  return { title, description };
}

export function upsertSearchHead(html, title, description, origin) {
  if (!html.includes("<title>")) throw new Error("title tag missing");
  let out = html.replace(/<title>[\s\S]*?<\/title>/, "<title>" + escapeText(title) + "</title>");
  const tags = [
    "<meta name=\"description\" content=\"" + escapeAttr(description) + "\">",
    "<link rel=\"canonical\" href=\"" + escapeAttr(origin) + "\">",
    "<meta property=\"og:title\" content=\"" + escapeAttr(title) + "\">",
    "<meta property=\"og:description\" content=\"" + escapeAttr(description) + "\">",
    "<meta property=\"og:type\" content=\"website\">",
    "<meta property=\"og:url\" content=\"" + escapeAttr(origin) + "\">"
  ];
  if (!out.includes("name=\"description\"")) {
    if (out.includes("rel=\"canonical\"") || out.includes("property=\"og:title\"")) {
      throw new Error("Partial search head");
    }
    const marker = "  <!-- Google tag (gtag.js) -->";
    if (!out.includes(marker)) throw new Error("gtag marker missing");
    return out.replace(marker, tags.map((tag) => "  " + tag).join("\n") + "\n" + marker);
  }
  const replacements = [
    [/<meta name="description" content="[^"]*">/, tags[0]],
    [/<link rel="canonical" href="[^"]*">/, tags[1]],
    [/<meta property="og:title" content="[^"]*">/, tags[2]],
    [/<meta property="og:description" content="[^"]*">/, tags[3]],
    [/<meta property="og:url" content="[^"]*">/, tags[5]]
  ];
  for (const [pattern, tag] of replacements) {
    if (!pattern.test(out)) throw new Error("Search tag missing: " + tag);
    out = out.replace(pattern, tag);
  }
  if (!out.includes("<meta property=\"og:type\" content=\"website\">")) {
    throw new Error("og:type missing");
  }
  return out;
}

export function fieldNavHtml(catalog) {
  if (!catalog.length) return "";
  const total = formatCount(catalog.reduce((sum, field) => sum + field.count, 0));
  const links = catalog.map((field) =>
    "          <a href=\"fields/" + field.id + ".html\">" +
    escapeText(field.name) + "（" + formatCount(field.count) + "問）</a>"
  ).join("\n");
  return [
    "      <section id=\"field-pages\" class=\"home-section card\" aria-labelledby=\"field-pages-title\">",
    "        <div class=\"section-head\"><h2 id=\"field-pages-title\">分野から探す</h2><p>収録" + total + "問</p></div>",
    "        <nav class=\"footer-nav\" aria-label=\"分野のページ\">",
    links,
    "        </nav>",
    "      </section>"
  ].join("\n");
}

export function injectFieldNav(html, nav) {
  const anchor = "      <section id=\"practice\" class=\"home-section card\" aria-labelledby=\"practice-title\">";
  const found = html.split(anchor).length - 1;
  if (found !== 1) throw new Error("Practice section anchor count: " + found);
  return html.replace(anchor, nav + "\n" + anchor);
}

const deepLinkFunction = `  // 分野ページのクエリから、その分野の練習を開く。
  function openFieldFromQuery() {
    let params;
    try {
      params = new URLSearchParams(window.location.search);
    } catch {
      return false;
    }
    const mode = params.get("mode");
    if (mode !== "field-choice" && mode !== "field-ichi") return false;
    const field = params.get("field") ?? "";
    if (!/^[A-Za-z0-9-]{1,32}$/.test(field)) return false;
    start(mode, field);
    return active !== null;
  }

`;

// 末尾の showHome は、実施回の別導線（openSavedAside）が入っても同じ場所に足す。
const deepLinkNeedles = [
  {
    from: "  notice(questions.size ? \"\" : emptyMessage);\n  showHome();\n});",
    to: "  notice(questions.size ? \"\" : emptyMessage);\n  if (!openFieldFromQuery()) showHome();\n});"
  },
  {
    from: "  notice(questions.size ? \"\" : emptyMessage);\n  if (!openSavedAside()) showHome();\n});",
    to: "  notice(questions.size ? \"\" : emptyMessage);\n  if (!openFieldFromQuery() && !openSavedAside()) showHome();\n});"
  }
];

export function injectFieldDeepLink(html) {
  const anchor = "  document.addEventListener(\"visibilitychange\", () => {\n    if (!document.hidden && !active) showHome();\n  });\n  setInterval(examSchedule, 60000);\n";
  const anchors = html.split(anchor).length - 1;
  if (anchors !== 1) throw new Error("Field deep link anchor count: " + anchors);
  let patched = html.replace(anchor, deepLinkFunction + anchor);
  const needle = deepLinkNeedles.find((item) => patched.includes(item.from));
  if (!needle) throw new Error("Field deep link could not find the startup showHome call");
  const hits = patched.split(needle.from).length - 1;
  if (hits !== 1) throw new Error("Field deep link startup count: " + hits);
  return patched.replace(needle.from, needle.to);
}

export function gtagBlock(layout) {
  const start = layout.indexOf("  <!-- Google tag (gtag.js) -->");
  if (start < 0) throw new Error("gtag block missing");
  const slice = layout.slice(start);
  const end = slice.indexOf("\n  <style>");
  if (end < 0) throw new Error("style block after gtag missing");
  const block = slice.slice(0, end);
  if (!block.includes("G-427LYMZPY7")) throw new Error("GA tag missing");
  return block;
}

function fieldStyle(theme, accent) {
  if (!/^#[0-9a-f]{6}$/i.test(theme) || !/^#[0-9a-f]{6}$/i.test(accent)) {
    throw new Error("Invalid field page color");
  }
  return `:root {
  color-scheme: light;
  --accent: ${theme};
  --accent2: ${accent};
  --ink: #141414;
  --muted: #55534a;
  --paper: #fffdf4;
}
* { box-sizing: border-box; }
body {
  margin: 0; background: var(--paper); color: var(--ink); line-height: 1.7;
  font-family: "Hiragino Sans", "Yu Gothic", Meiryo, system-ui, sans-serif;
}
a { color: var(--ink); }
main { width: min(100% - 32px, 720px); margin: 28px auto 48px; }
h1 { font-size: clamp(1.45rem, 4vw, 2rem); line-height: 1.35; margin: 0 0 12px; }
p { margin: 0 0 12px; }
.exam { color: var(--muted); font-weight: 700; }
.actions { display: flex; flex-wrap: wrap; gap: 10px; margin: 18px 0; }
.actions a, .back {
  display: inline-flex; align-items: center; justify-content: center; min-height: 48px;
  padding: 8px 14px; border: 3px solid var(--ink); border-radius: 12px;
  background: white; color: var(--ink); font-weight: 800; text-decoration: none; text-align: center;
}
.actions a.primary { background: var(--accent); color: white; }
`;
}

function practiceLinks(field) {
  const choiceHref = "../?mode=field-choice&amp;field=" + encodeURIComponent(field.id);
  const ichiHref = "../?mode=field-ichi&amp;field=" + encodeURIComponent(field.id);
  const links = [];
  if (field.choice > 0) {
    links.push("<a class=\"primary\" href=\"" + choiceHref + "\">この分野を択一で練習する</a>");
    links.push("<a href=\"" + ichiHref + "\">この分野を一問一答で練習する</a>");
  } else {
    links.push("<a class=\"primary\" href=\"" + choiceHref + "\">この分野を練習する</a>");
  }
  return links;
}

export function renderFieldPage({ origin, examTitle, theme, accent, field, gtag }) {
  const count = formatCount(field.count);
  const title = field.name + "の練習問題 | " + examTitle + " | 無料" + count + "問";
  const description = examTitle + "の" + field.name + "の練習問題" + count + "問を無料で解けます。" +
    (field.explained === field.count ? "分野別の解説付きで復習できます。" : "分野別の練習ができます。");
  const canonical = origin + "fields/" + field.id + ".html";
  const styleInner = "\n" + fieldStyle(theme, accent);
  const overview = examTitle + "の分野別練習で「" + field.name + "」に分類されている問題です。収録は" +
    count + "問です。無料で練習できます。";
  const html = `<!doctype html>
<!-- Generated by node template/build.mjs -->
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeText(title)}</title>
  <meta name="description" content="${escapeAttr(description)}">
  <link rel="canonical" href="${escapeAttr(canonical)}">
  <meta property="og:title" content="${escapeAttr(title)}">
  <meta property="og:description" content="${escapeAttr(description)}">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${escapeAttr(canonical)}">
${gtag}
  <style>${styleInner}</style>
</head>
<body>
  <main>
    <p class="exam">${escapeText(examTitle)}</p>
    <h1>${escapeText(field.name)}</h1>
    <p>${escapeText(overview)}</p>
    <div class="actions">
      ${practiceLinks(field).join("\n      ")}
    </div>
    <p><a class="back" href="../">トップへ</a></p>
  </main>
</body>
</html>
`;
  for (const token of [examTitle, field.name, "無料", count + "問", "G-427LYMZPY7", canonical]) {
    if (!html.includes(token)) throw new Error("Field page missing " + token + " for " + field.id);
  }
  return { path: "fields/" + field.id + ".html", html, css: styleInner };
}

export function sitemapXml(origin, paths) {
  const locs = [origin, ...paths.map((path) => origin + path)];
  const body = locs.map((loc) => "  <url>\n    <loc>" + loc + "</loc>\n  </url>").join("\n");
  return "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n" +
    body + "\n</urlset>\n";
}
