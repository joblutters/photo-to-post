// Checks functions/api/entry.js, lib/ai.js and lib/drafts.js without Cloudflare, GitHub or the
// Claude API: all three are stand-ins here. Nothing is sent anywhere, no API key is needed.
//   node tools/test.mjs
import { onRequestGet, onRequestPost } from "../functions/api/entry.js";
import { useBudget } from "../lib/ai.js";
import { moveApproved } from "../lib/drafts.js";

let failed = 0;
function check(name, ok) {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}`);
  if (!ok) failed++;
}

// A tiny JPEG header: SOI, APP0 (JFIF), start of scan. Enough for the server's header check.
const jpeg = (...segments) => Buffer.from([0xff, 0xd8, ...segments.flat(), 0xff, 0xda, 0x00, 0x02, 0x00, 0xff, 0xd9]).toString("base64");
const APP0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
const APP1 = [0xff, 0xe1, 0x00, 0x08, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif": camera/GPS data
const PHOTO = jpeg(APP0);
const PHOTO_WITH_EXIF = jpeg(APP0, APP1);

const REPO = "example-owner/example-repo";
const START = { entries: [{ date: "2026-07-14", photo: "/uploads/a.jpg", en: { title: "A", text: "A.", photoAlt: "A" } }] };
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

// ---- Stand-ins ----
let calls = [];
let drafts = null; // translation-drafts.json on "GitHub" (null = does not exist)
let claude = { fail: false, refuse: false };
let tree = null;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = init.method || (typeof input === "object" && input.method) || "GET";
  let body = init.body;
  if (body === undefined && typeof input === "object" && input.body) body = await input.text();
  calls.push({ url, method, body });
  const j = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  if (url.startsWith("https://api.anthropic.com/")) {
    const req = JSON.parse(body);
    if (claude.fail) return j({ type: "error", error: { type: "api_error", message: "boom" } }, 500);
    const isTranslation = String(req.system).includes("into Dutch");
    const answer = isTranslation
      ? { title: "Titel", text: "Tekst.", photoAlt: "Fotobeschrijving" }
      : { title: "Title", text: "Text.", photoAlt: "Photo description" };
    return j({ id: "msg_1", type: "message", role: "assistant", model: req.model, content: [{ type: "text", text: JSON.stringify(answer) }], stop_reason: claude.refuse ? "refusal" : "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } });
  }
  if (url.startsWith(`https://api.github.com/repos/${REPO}`)) {
    const p = url.slice(`https://api.github.com/repos/${REPO}`.length);
    if (p === "/git/blobs") return j({ sha: "blob1" });
    if (p.startsWith("/git/ref/heads/")) return j({ object: { sha: "parent1" } });
    if (p === "/git/commits/parent1") return j({ tree: { sha: "tree0" } });
    if (p === "/contents/content/entries.json?ref=parent1") return j({ content: b64(JSON.stringify(START)) });
    if (p === "/contents/content/translation-drafts.json?ref=parent1") return drafts ? j({ content: b64(JSON.stringify(drafts)) }) : j({ message: "Not Found" }, 404);
    if (p === "/git/trees") {
      tree = JSON.parse(body);
      return j({ sha: "tree1" });
    }
    if (p === "/git/commits") return j({ sha: "commit1234567" });
    if (p.startsWith("/git/refs/heads/")) return j({});
  }
  return j({ message: `unexpected ${method} ${url}` }, 599);
};

function kv() {
  const store = new Map();
  return { store, get: async (k) => store.get(k) ?? null, put: async (k, v) => void store.set(k, v) };
}
const CODE = "test-code";
const BASE = { UPLOAD_CODE: CODE, GITHUB_TOKEN: "gh-test", GITHUB_REPO: REPO };
const AI = () => ({ ...BASE, ANTHROPIC_API_KEY: "sk-test", AI_BUDGET: kv() });
const URL_ = "https://example.com/api/entry";

async function login(env, code = CODE) {
  const r = await onRequestPost({ request: new Request(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "code", code }) }), env });
  return { status: r.status, data: await r.json(), cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
}
async function post(env, cookie, body, origin = "https://example.com") {
  const r = await onRequestPost({ request: new Request(URL_, { method: "POST", headers: { "content-type": "application/json", cookie, origin }, body: JSON.stringify(body) }), env });
  return { status: r.status, data: await r.json() };
}
const entry = { action: "publish", photo: PHOTO, date: "2026-12-01", title: "Title", text: "Text.", photoAlt: "Photo description" };
const treeFile = (p) => tree && tree.tree.find((t) => t.path === p);
const treeJson = (p) => JSON.parse(treeFile(p).content);

// ---- Upload code gate ----
{
  const closed = await (await onRequestGet({ request: new Request(URL_), env: {} })).json();
  check("no UPLOAD_CODE: page closed", closed.state === "closed");
  const r = await onRequestGet({ request: new Request(URL_), env: BASE });
  check("without cookie: asks for the code", (await r.json()).state === "code");
  const wrong = await login(BASE, "nope");
  check("wrong code: 401, no cookie", wrong.status === 401 && !wrong.cookie);
  const ok = await login(BASE);
  check("right code: cookie is set", ok.status === 200 && ok.cookie.startsWith("upload_ok="));
  const noCookie = await post(BASE, "", entry);
  check("publish without cookie: 401", noCookie.status === 401);
  const foreign = await post(BASE, ok.cookie, entry, "https://evil.example");
  check("publish from another site: 403", foreign.status === 403);
}

// ---- Photo check ----
{
  const { cookie } = await login(BASE);
  const exif = await post(BASE, cookie, { ...entry, photo: PHOTO_WITH_EXIF });
  check("photo with EXIF (GPS/camera data) is refused", exif.status === 400);
  const notJpeg = await post(BASE, cookie, { ...entry, photo: b64("hello") });
  check("something that is not a JPEG is refused", notJpeg.status === 400);
}

// ---- Without AI: publish still works, no Claude call ----
{
  calls = [];
  const { cookie } = await login(BASE);
  const r = await post(BASE, cookie, entry);
  check("publish without AI: ok", r.status === 200 && r.data.ok);
  check("publish without AI: no call to Claude", !calls.some((c) => c.url.includes("anthropic")));
  check("publish without AI: no drafts file written", !treeFile("content/translation-drafts.json"));
  const w = await post(BASE, cookie, { action: "write", notes: "a few words" });
  check("write without AI: 503", w.status === 503);
}

// ---- With AI: write, then publish with a translation that waits for approval ----
{
  const env = AI();
  const { cookie, data } = await login(env);
  check("login reports the AI is on", data.ai === true);
  const w = await post(env, cookie, { action: "write", notes: "een paar woorden", photo: "" });
  check("write: English draft comes back", w.status === 200 && w.data.title === "Title");
  drafts = null;
  const r = await post(env, cookie, entry);
  check("publish with AI: ok, translation waits", r.status === 200 && r.data.translation === "waiting for approval");
  const d = treeJson("content/translation-drafts.json").drafts;
  check("draft saved with approved: false", d.length === 1 && d[0].approved === false && d[0].title === "Titel");
  const e = treeJson("content/entries.json").entries;
  check("entry saved in English, without the translation", e.length === 2 && e[1].en.title === "Title" && !e[1].second);
  check("photo, entry and draft in one commit", tree.tree.length === 3);
}

// ---- AI fails: English is still published ----
{
  const env = AI();
  const { cookie } = await login(env);
  claude.fail = true;
  const r = await post(env, cookie, entry);
  claude.fail = false;
  check("Claude down: English still published", r.status === 200 && r.data.ok && r.data.translation !== "waiting for approval");
  claude.refuse = true;
  const w = await post(env, cookie, { action: "write", notes: "a few words" });
  claude.refuse = false;
  check("refusal: a clear message, no crash", w.status === 502 && /write it yourself/.test(w.data.error));
}

// ---- Cost limit ----
{
  const env = { ...AI(), AI_DAILY_LIMIT: "2", AI_MONTHLY_LIMIT: "100" };
  await useBudget(env);
  await useBudget(env);
  let refused = false;
  try {
    await useBudget(env);
  } catch (error) {
    refused = error.status === 429;
  }
  check("daily limit: the third call is refused", refused);
  const off = { ...AI(), AI_DAILY_LIMIT: "0" };
  const { cookie } = await login(off);
  const w = await post(off, cookie, { action: "write", notes: "a few words" });
  check("limit 0 switches the AI off", w.status === 429);
  const noKv = { ...BASE, ANTHROPIC_API_KEY: "sk-test" };
  const { cookie: c2 } = await login(noKv);
  check("no KV counter: AI stays off (fail closed)", (await post(noKv, c2, { action: "write", notes: "a few words" })).status === 503);
}

// ---- Approval ----
{
  const entries = { entries: [{ photo: "/uploads/a.jpg", en: {} }, { photo: "/uploads/b.jpg", en: {} }] };
  const list = { drafts: [
    { photo: "/uploads/a.jpg", title: "T", text: "X", photoAlt: "P", approved: true },
    { photo: "/uploads/b.jpg", title: "T", text: "X", photoAlt: "P", approved: false },
    { photo: "/uploads/gone.jpg", title: "T", text: "X", photoAlt: "P", approved: true },
  ] };
  const result = moveApproved(entries, list);
  check("approved draft moves into its entry", entries.entries[0].second && entries.entries[0].second.approved === true);
  check("unapproved draft stays waiting", result.drafts.drafts.length === 1 && result.drafts.drafts[0].photo === "/uploads/b.jpg" && !entries.entries[1].second);
  check("draft of a deleted entry is removed", result.done.some((d) => d.startsWith("removed")));
}

console.log(failed ? `\n${failed} check(s) failed.` : "\nAll checks passed.");
process.exit(failed ? 1 : 0);
