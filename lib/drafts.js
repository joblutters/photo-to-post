// Approved translations leave the waiting list (content/translation-drafts.json) and move into their
// entry (content/entries.json, field "second" with approved: true). Drafts whose entry no longer exists
// are removed. Unapproved or incomplete drafts stay where they are.
// Used by functions/api/entry.js on every publish, and by tools/build.mjs so the site never waits.
// Changes `entries` in place; returns the new drafts and a list of what was done.
const filled = (v) => typeof v === "string" && v.trim().length > 0;

export function moveApproved(entries, drafts) {
  const done = [];
  const keep = [];
  for (const draft of (drafts && drafts.drafts) || []) {
    const entry = entries.entries.find((e) => e.photo === draft.photo);
    if (!entry) {
      done.push(`removed (entry is gone): ${draft.title || draft.photo}`);
      continue;
    }
    if (draft.approved === true && ["title", "text", "photoAlt"].every((k) => filled(draft[k]))) {
      entry.second = { title: draft.title.trim(), text: draft.text.trim(), photoAlt: draft.photoAlt.trim(), approved: true };
      done.push(`approved: ${draft.title.trim()}`);
      continue;
    }
    keep.push(draft);
  }
  return { done, drafts: { ...(drafts || {}), drafts: keep } };
}
