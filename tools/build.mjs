// Builds the site into dist/: the English page, the second-language page with only the approved
// translations, the "New entry" page and the photos. Deliberately plain HTML: bring your own design.
//   node tools/build.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { moveApproved } from "../lib/drafts.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "dist");
const code = String(process.env.SECOND_LANGUAGE_CODE || "nl").trim();
const read = (p) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));

const entries = read("content/entries.json");
const draftsFile = path.join(root, "content/translation-drafts.json");
const drafts = fs.existsSync(draftsFile) ? read("content/translation-drafts.json") : { drafts: [] };
// Approved drafts count straight away, even before the next publish tidies the file.
const { drafts: waiting } = moveApproved(entries, drafts);

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const month = (date, lang) => new Date(date + "T12:00:00Z").toLocaleDateString(lang, { month: "long", year: "numeric", timeZone: "UTC" });

function page(lang, items, other) {
  const list = items
    .sort((a, b) => b.date.localeCompare(a.date))
    .map(({ date, photo, words }) => `<article><img src="${esc(photo)}" alt="${esc(words.photoAlt)}" width="640"><div><h2>${esc(words.title)}</h2><small>${esc(month(date, lang))}</small><p>${esc(words.text)}</p></div></article>`)
    .join("\n");
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Posts</title>
<style>body{margin:0;background:#f4f6f8;color:#111827;font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}main{max-width:42rem;margin:0 auto;padding:24px 16px 48px;display:grid;gap:18px}nav{display:flex;justify-content:space-between;align-items:center}nav a{color:#0f766e;font-weight:600;text-decoration:none;border:1px solid #dde2e8;border-radius:999px;padding:4px 12px;background:#fff}h1{margin:0;font-size:1.8rem;letter-spacing:-.02em}article{background:#fff;border:1px solid #dde2e8;border-radius:16px;overflow:hidden;box-shadow:0 8px 24px rgb(17 24 39/.05)}article img{width:100%;height:auto;display:block}article div{padding:16px 18px}article h2{margin:0 0 2px;font-size:1.2rem}article p{margin:0}article small{color:#5f6b7a}</style></head>
<body><main><nav><h1>Posts</h1><a href="${other.href}">${other.label}</a></nav>
${list || "<p>Nothing here yet.</p>"}
</main></body></html>
`;
}

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(path.join(root, "public"), out, { recursive: true });
fs.cpSync(path.join(root, "uploads"), path.join(out, "uploads"), { recursive: true });

const en = entries.entries.map((e) => ({ date: e.date, photo: e.photo, words: e.en }));
const second = entries.entries.filter((e) => e.second && e.second.approved === true).map((e) => ({ date: e.date, photo: e.photo, words: e.second }));
fs.writeFileSync(path.join(out, "index.html"), page("en", en, { href: `/${code}/`, label: code.toUpperCase() }));
fs.mkdirSync(path.join(out, code), { recursive: true });
fs.writeFileSync(path.join(out, code, "index.html"), page(code, second, { href: "/", label: "EN" }));

console.log(`Built ${en.length} entries in English and ${second.length} in "${code}".`);
for (const d of waiting.drafts) console.log(`  waiting for approval: ${d.englishTitle || d.photo}`);
