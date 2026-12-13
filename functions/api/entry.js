// Back end of the "New entry" page (public/new/): /api/entry  (Cloudflare Pages Functions)
//
// The flow:
//   1. code     the person types the upload code once; the phone gets an HttpOnly cookie.
//   2. write    a few words (+ a small copy of the photo) -> English draft from Claude (lib/ai.js).
//               The person checks and edits it on the page.
//   3. publish  the photo and the final English are committed to GitHub in one commit, and the
//               English is translated into a draft (approved: false) in the same commit.
//               The host (Cloudflare Pages) rebuilds the site from the repo; the translation only
//               appears once a person sets approved: true (in the JSON file, or in a git-based CMS).
//
// Settings (Cloudflare Pages -> Settings -> Variables and secrets, or .dev.vars locally):
//   UPLOAD_CODE    the code people type once on their phone. Emergency stop: empty or remove it.
//                  Changing it logs out every phone.
//   GITHUB_TOKEN   a fine-grained GitHub token: only this repository, only "Contents: Read and write".
//   GITHUB_REPO    owner/name of the repository to write to.
//   GITHUB_BRANCH  optional, default "main".
//   AI settings: see lib/ai.js.
//
// The English always gets published, whatever happens with the AI or the translation.
import { aiState, writeDraft, translate, useBudget, AiError } from "../../lib/ai.js";
import { moveApproved } from "../../lib/drafts.js";

const ENTRIES = "content/entries.json";
const DRAFTS = "content/translation-drafts.json";
const COOKIE = "upload_ok";
const LIMITS = { title: 40, text: 400, photoAlt: 150 };
const MAX_PHOTO_BASE64 = 8 * 1024 * 1024; // about 6 MB of JPEG; the page sends 0.5 to 2 MB

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });

async function digest(text) {
  const data = new TextEncoder().encode("upload:" + String(text).trim());
  const hash = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function pageState(env) {
  if (!String(env.UPLOAD_CODE || "").trim()) return "closed";
  if (!String(env.GITHUB_TOKEN || "").trim() || !String(env.GITHUB_REPO || "").trim()) return "not-set-up";
  return "open";
}

async function hasValidCookie(request, env) {
  const cookie = (request.headers.get("cookie") || "").split(/;\s*/).find((c) => c.startsWith(COOKIE + "="));
  return Boolean(cookie) && cookie.slice(COOKIE.length + 1) === (await digest(env.UPLOAD_CODE));
}

// The JPEG must be a JPEG, and must not carry EXIF/XMP (APP1) or IPTC (APP13): no GPS, no camera data.
function checkJpeg(base64) {
  if (typeof base64 !== "string" || !base64.length) return "No photo was sent.";
  if (base64.length > MAX_PHOTO_BASE64) return "The photo is too big. Please try again.";
  let bytes;
  try {
    const head = atob(base64.slice(0, 87380)); // 64 KB is plenty for the headers
    bytes = Uint8Array.from(head, (c) => c.charCodeAt(0));
  } catch {
    return "The photo could not be read. Please try again.";
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return "The photo could not be read. Please try again.";
  for (let i = 2; i + 4 <= bytes.length; ) {
    if (bytes[i] !== 0xff) return "The photo could not be read. Please try again.";
    const marker = bytes[i + 1];
    if (marker === 0xda) return null; // start of the image data: all headers checked
    if (marker === 0xe1 || marker === 0xed) return "The photo still has location or camera data. Please choose it again on this page.";
    i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
  }
  return null;
}

async function github(env, path, init = {}) {
  const response = await fetch(`${env.GITHUB_API || "https://api.github.com"}/repos/${env.GITHUB_REPO}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "upload-page",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  });
  if (!response.ok) {
    const error = new Error(`GitHub answered ${response.status} for ${init.method || "GET"} ${path}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

const decodeBase64Text = (base64) => new TextDecoder().decode(Uint8Array.from(atob(base64.replace(/\s/g, "")), (c) => c.charCodeAt(0)));
const slugify = (s) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "entry";

// Ask for a translation draft of the final English. Never stops a publish.
async function translationDraft(env, words) {
  if (aiState(env) !== "on") return { note: "no AI" };
  try {
    await useBudget(env);
    return { second: await translate(env, words) };
  } catch (error) {
    console.error(`Translation: ${error.message}`);
    return { note: error instanceof AiError ? error.message : "failed" };
  }
}

async function publish(body, env) {
  const photoProblem = checkJpeg(body.photo);
  if (photoProblem) return json({ error: photoProblem }, 400);

  const date = String(body.date || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + "T12:00:00Z"))) return json({ error: "Please choose a date." }, 400);
  const words = {};
  for (const [key, max] of Object.entries(LIMITS)) {
    const value = String(body[key] || "").trim();
    if (!value) return json({ error: `Please fill in: ${key}.` }, 400);
    if (value.length > max) return json({ error: `Please make ${key} shorter (at most ${max} characters).` }, 400);
    words[key] = value;
  }
  const item = { date, photo: "", en: words };
  const translation = await translationDraft(env, item.en);

  const branch = String(env.GITHUB_BRANCH || "main").trim();
  const file = `${item.date}-${slugify(item.en.title)}-${crypto.randomUUID().slice(0, 6)}.jpg`;
  item.photo = `/uploads/${file}`;

  try {
    const photoBlob = await github(env, "/git/blobs", { method: "POST", body: JSON.stringify({ content: body.photo, encoding: "base64" }) });
    for (let attempt = 1; ; attempt++) {
      const ref = await github(env, `/git/ref/heads/${encodeURIComponent(branch)}`);
      const parent = ref.object.sha;
      const parentCommit = await github(env, `/git/commits/${parent}`);
      const current = await github(env, `/contents/${ENTRIES}?ref=${parent}`);
      const data = JSON.parse(decodeBase64Text(current.content));
      if (!Array.isArray(data.entries)) throw new Error(`${ENTRIES} has no list of entries`);
      data.entries.push(item);
      let drafts = { drafts: [] };
      try {
        const existing = await github(env, `/contents/${DRAFTS}?ref=${parent}`);
        drafts = JSON.parse(decodeBase64Text(existing.content));
      } catch (error) {
        if (error.status !== 404) throw error;
      }
      const tidy = moveApproved(data, Array.isArray(drafts.drafts) ? drafts : { drafts: [] });
      if (translation.second) {
        tidy.drafts.drafts.push({ photo: item.photo, date: item.date, englishTitle: item.en.title, englishText: item.en.text, ...translation.second, approved: false });
      }
      const entries = [
        { path: `uploads/${file}`, mode: "100644", type: "blob", sha: photoBlob.sha },
        { path: ENTRIES, mode: "100644", type: "blob", content: JSON.stringify(data, null, 2) + "\n" },
      ];
      if (translation.second || tidy.done.length) entries.push({ path: DRAFTS, mode: "100644", type: "blob", content: JSON.stringify(tidy.drafts, null, 2) + "\n" });
      const tree = await github(env, "/git/trees", { method: "POST", body: JSON.stringify({ base_tree: parentCommit.tree.sha, tree: entries }) });
      const commit = await github(env, "/git/commits", { method: "POST", body: JSON.stringify({ message: `New entry: ${item.en.title}`, tree: tree.sha, parents: [parent] }) });
      try {
        await github(env, `/git/refs/heads/${encodeURIComponent(branch)}`, { method: "PATCH", body: JSON.stringify({ sha: commit.sha, force: false }) });
        return json({ ok: true, file, commit: commit.sha.slice(0, 7), translation: translation.second ? "waiting for approval" : translation.note || "" });
      } catch (error) {
        // Someone else saved at the same moment: start again from the newest version.
        if (error.status === 422 && attempt < 3) continue;
        throw error;
      }
    }
  } catch (error) {
    console.error(error.message);
    if (error.status === 401 || error.status === 403 || error.status === 404) return json({ error: "The GitHub token does not work (any more)." }, 502);
    return json({ error: "Saving did not work. Please try again in a minute." }, 502);
  }
}

async function write(body, env) {
  if (aiState(env) !== "on") return json({ error: "The AI is not switched on." }, 503);
  try {
    await useBudget(env);
    return json({ ok: true, ...(await writeDraft(env, { notes: body.notes, photo: body.photo })) });
  } catch (error) {
    if (error instanceof AiError) return json({ error: error.message }, error.status);
    console.error(error);
    return json({ error: "The AI did not work. Please try again." }, 502);
  }
}

export async function onRequestGet({ request, env }) {
  const state = pageState(env);
  if (state !== "open") return json({ state });
  if (!(await hasValidCookie(request, env))) return json({ state: "code" });
  return json({ state: "ready", ai: aiState(env) === "on" });
}

export async function onRequestPost({ request, env }) {
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) return json({ error: "Not allowed." }, 403);
  if (!(request.headers.get("content-type") || "").includes("application/json")) return json({ error: "Not allowed." }, 415);
  const state = pageState(env);
  if (state !== "open") return json({ state, error: state === "closed" ? "The upload page is closed." : "The upload page is not set up yet." }, 503);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Something went wrong. Please try again." }, 400);
  }

  if (body.action === "code") {
    const hash = await digest(String(body.code || ""));
    if (hash !== (await digest(env.UPLOAD_CODE))) {
      await new Promise((resolve) => setTimeout(resolve, 1000)); // slows down guessing
      return json({ state: "code", error: "That code didn't work." }, 401);
    }
    return json({ state: "ready", ai: aiState(env) === "on" }, 200, { "set-cookie": `${COOKIE}=${hash}; Path=/api/entry; HttpOnly; Secure; SameSite=Strict; Max-Age=31536000` });
  }

  if (!(await hasValidCookie(request, env))) return json({ state: "code", error: "Please enter the upload code again." }, 401);
  if (body.action === "publish") return publish(body, env);
  if (body.action === "write") return write(body, env);
  return json({ error: "Something went wrong. Please try again." }, 400);
}
