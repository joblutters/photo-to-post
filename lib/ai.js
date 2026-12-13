// The AI part of the "New entry" page (used by functions/api/entry.js).
//
//  - writeDraft():  a photo + a few words  -> title, short text and photo description in English.
//                   A person checks and edits them before publishing.
//  - translate():   the final English      -> a draft in the second language (Dutch by default).
//                   It is saved with approved: false and only goes live after a person approves it.
//  - useBudget():   the cost limit: at most AI_DAILY_LIMIT and AI_MONTHLY_LIMIT calls, counted in
//                   Cloudflare KV (binding AI_BUDGET). Without that binding the AI stays off (fail closed).
//
// Settings (Cloudflare Pages -> Settings -> Variables and secrets, or .dev.vars locally):
//   ANTHROPIC_API_KEY   secret. Tip: give it its own workspace in the Anthropic Console with a monthly spend limit.
//   AI_BUDGET           KV namespace binding, for the daily and monthly count.
//   AI_DAILY_LIMIT      optional, default 20 calls a day.   AI_MONTHLY_LIMIT  optional, default 150 a month.
//                       "0" switches the AI off.
import Anthropic from "@anthropic-ai/sdk";

export const MODEL = "claude-opus-5-5";
export const LIMITS = { title: 40, text: 400, photoAlt: 150, notes: 600 };
const MAX_SMALL_PHOTO_BASE64 = 400 * 1024; // the page sends a 768 px copy, about 60-120 KB

const WRITE_SYSTEM = `You write short posts for a small website. The person who runs the site gives you a few words about a photo or about what happened, sometimes with the photo itself.

The most important rule: use only what is in the notes. Do not add places, people, weather, objects or events that the notes do not mention. If the notes are short, the post is short. The photo is only for the photo description, never a source for the text.

Style:
- Simple English: short sentences, common words, no idioms, no puns, no emojis, at most one exclamation mark.
- 1 to 3 short sentences, at most 400 characters.
- Never write the names of people, a town or a street.
- Title: a few plain words, at most 40 characters.
- Photo description: what is visible in the photo, plainly, for people who cannot see it, at most 150 characters. Without a photo, write "A photo".
- If the notes are not in English, still write in English.`;
// Tip: add two to five real posts from your own site to WRITE_SYSTEM (and their checked translations
// to the translation prompt). Examples set the tone and length better than any rule.

const translateSystem = (language) => `You translate short website posts from English into ${language}.

Write it the way a native speaker would write it, not word for word:
- Natural, informal language, short sentences, everyday words.
- Translate the meaning; add nothing and leave nothing out.
- Keep it short: title at most 40 characters, text at most 400, photo description at most 150.`;

const schemaOf = (keys) => ({
  type: "object",
  properties: Object.fromEntries(keys.map((k) => [k, { type: "string" }])),
  required: keys,
  additionalProperties: false,
});

export class AiError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

// Is the AI set up? (key and the counter for the cost limit)
export function aiState(env) {
  if (!String(env.ANTHROPIC_API_KEY || "").trim()) return "off";
  if (!env.AI_BUDGET || typeof env.AI_BUDGET.get !== "function") return "no-limit"; // no counter, no AI
  return "on";
}

const clean = (value, max) => String(value || "").replace(/\s+/g, " ").trim().slice(0, max);

async function ask(env, system, content, keys, fetchImpl) {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 60_000, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  let response;
  try {
    response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 4000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default", // if the model declines, the API retries on a fallback model in the same call
      output_config: { effort: "low", format: { type: "json_schema", schema: schemaOf(keys) } },
      system,
      messages: [{ role: "user", content }],
    });
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
      throw new AiError("The AI is not set up right (API key).");
    }
    if (error instanceof Anthropic.RateLimitError) throw new AiError("The AI is busy. Please try again in a minute.");
    if (error instanceof Anthropic.APIError) {
      console.error(`Claude API error ${error.status}: ${error.message}`);
      // A spend limit in the Anthropic Console that has been reached also ends up here.
      throw new AiError("The AI did not work. Please try again later, or write it yourself.");
    }
    console.error(error);
    throw new AiError("The AI did not answer. Please try again.");
  }
  if (response.stop_reason === "refusal") throw new AiError("The AI could not write this one. Please write it yourself.");
  const textBlock = response.content.find((b) => b.type === "text");
  try {
    return JSON.parse(textBlock ? textBlock.text : "");
  } catch {
    throw new AiError("The AI gave a strange answer. Please try again.");
  }
}

// Notes (+ optional small JPEG, base64) -> { title, text, photoAlt } in English.
export async function writeDraft(env, { notes, photo }, fetchImpl) {
  const words = clean(notes, LIMITS.notes);
  if (words.length < 3) throw new AiError("Please write a few words first.", 400);
  const content = [];
  if (typeof photo === "string" && photo.length && photo.length <= MAX_SMALL_PHOTO_BASE64 && /^[A-Za-z0-9+/=]+$/.test(photo)) {
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: photo } });
  }
  content.push({ type: "text", text: `Notes:\n${words}` });
  const data = await ask(env, WRITE_SYSTEM, content, ["title", "text", "photoAlt"], fetchImpl);
  const out = { title: clean(data.title, LIMITS.title), text: clean(data.text, LIMITS.text), photoAlt: clean(data.photoAlt, LIMITS.photoAlt) };
  if (!out.title || !out.text) throw new AiError("The AI gave an empty answer. Please try again.");
  return out;
}

// The final English -> a draft in the second language { title, text, photoAlt }.
export async function translate(env, en, fetchImpl) {
  const language = String(env.SECOND_LANGUAGE || "Dutch").trim();
  const keys = ["title", "text", "photoAlt"];
  const source = { title: en.title, text: en.text, photoAlt: en.photoAlt };
  const data = await ask(env, translateSystem(language), [{ type: "text", text: `EN: ${JSON.stringify(source)}` }], keys, fetchImpl);
  const out = { title: clean(data.title, LIMITS.title), text: clean(data.text, LIMITS.text), photoAlt: clean(data.photoAlt, LIMITS.photoAlt) };
  if (!out.title || !out.text || !out.photoAlt) throw new AiError("The translation came back empty.");
  return out;
}

// A limit from the settings. Empty or not a number: the default. "0" switches the AI off.
const limitOf = (value, fallback) => {
  const text = String(value ?? "").trim();
  const n = Number(text);
  return text !== "" && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : fallback;
};

// The cost limit. Counts one call; refuses when today's or this month's limit is reached.
// Not atomic: two calls at the very same moment can let one extra through. Fine for a small site.
export async function useBudget(env, now = new Date()) {
  const kv = env.AI_BUDGET;
  const daily = limitOf(env.AI_DAILY_LIMIT, 20);
  const monthly = limitOf(env.AI_MONTHLY_LIMIT, 150);
  const day = now.toISOString().slice(0, 10);
  const dayKey = `count:day:${day}`;
  const monthKey = `count:month:${day.slice(0, 7)}`;
  const [d, m] = await Promise.all([kv.get(dayKey), kv.get(monthKey)]);
  const usedDay = Number(d) || 0;
  const usedMonth = Number(m) || 0;
  if (usedDay >= daily) throw new AiError("The AI has done enough for today. Please try again tomorrow, or write it yourself.", 429);
  if (usedMonth >= monthly) throw new AiError("The AI has done enough for this month.", 429);
  await Promise.all([
    kv.put(dayKey, String(usedDay + 1), { expirationTtl: 3 * 24 * 3600 }),
    kv.put(monthKey, String(usedMonth + 1), { expirationTtl: 40 * 24 * 3600 }),
  ]);
  return { usedDay: usedDay + 1, daily, usedMonth: usedMonth + 1, monthly };
}
