# photo-to-post

**A photo and a few words in. A checked post and an approved translation out.**

A small, working example of a human-in-the-loop AI workflow for a website that is updated from a phone.
Someone takes a photo, types a few words about it,
and Claude turns that into a short post in English. A person checks and edits it, presses Publish,
and the English goes live. A translation is made at the same moment, but it **waits for a person to
approve it** before it appears on the site.

It has a clean, neutral look and no sample content: the value is in the workflow.

> **This is an example repository.** It is a stripped-down version of the workflow behind a real website that I built and run. That site and its code are private, but I'm happy to show them on request.

<!-- Screenshot of the "New post" page with a draft filled in. See docs/screenshots/README.md -->
![The New post page: notes, Write it, and the English draft](docs/screenshots/new-entry.png)

<!-- Short GIF: choose photo, type notes, Write it, edit, Publish. See docs/screenshots/README.md -->
![From photo and notes to a published post](docs/screenshots/flow.gif)

## How it works

```mermaid
flowchart LR
  A[Photo + a few words<br/>on a phone] -->|metadata stripped<br/>on the device| B[Write it<br/>Claude API]
  B --> C[English draft]
  C -->|person edits| D[Publish]
  D --> E[English: live]
  D -->|Claude API| F[Translation draft<br/>approved: false]
  F -->|person approves| G[Translation: live]
```

1. **Upload code.** The page is not linked from the site. The first time, the person types an upload
   code; the device keeps an HttpOnly cookie. Removing the code closes the page for everyone.
2. **Clean photo.** The browser redraws the photo on a canvas and strips every metadata block
   (GPS, camera, date) before anything is sent. The server checks it again and refuses a JPEG that
   still carries EXIF or IPTC.
3. **Write it.** A few words plus a small copy of the photo go to the Claude API, which returns a title,
   a short text and a photo description (alt text) as structured JSON. The prompt has one main rule:
   *use only what is in the notes*. The photo is only used for the description.
4. **A person decides.** The draft lands in normal form fields. Nothing is published until the person presses Publish.
5. **One commit.** The photo, the English entry and the translation draft are written to the GitHub
   repository in a single commit through the GitHub API. The host rebuilds the site from the repository.
6. **Translation waits.** The translation is stored with `approved: false` in
   `content/translation-drafts.json`. The build leaves it out until someone sets `approved: true`
   (by hand, or in any git-based CMS). Approved drafts move into their entry on the next publish.
7. **Cost limit.** Every AI call is counted per day and per month in Cloudflare KV. Without the KV
   binding, the AI stays off (fail closed). Set a monthly spend limit in the Anthropic Console as the hard ceiling.
8. **Fails soft.** If the AI is down, refuses, or hits the limit, the English is still published; you
   just don't get a translation draft.

## What's in the repo

| Path | What it does |
|---|---|
| `public/new/` | The "New post" page: photo shrinking and metadata stripping, Write it, Publish |
| `functions/api/entry.js` | Cloudflare Pages Function: upload code, photo check, GitHub commit |
| `lib/ai.js` | Prompts, Claude API calls (structured output), the cost limit |
| `lib/drafts.js` | Moves approved translations into their entry |
| `content/` | The posts and the translation drafts (JSON, the "database", empty to start) |
| `tools/build.mjs` | Builds a plain site: all English posts, and only approved translations |
| `tools/test.mjs` | 26 checks with stand-ins for GitHub, Claude and KV. No key needed, nothing is sent |

## Run it

```bash
npm install
npm test        # no API key needed
npm run build   # builds dist/
```

To see the page without any setup, run `npx serve public` and open `/new/?demo`: nothing is sent and the answer is a placeholder.

To try the whole flow locally, copy `.dev.vars.example` to `.dev.vars`, fill it in, and run `npm run dev`.
Publishing really commits to the repository named in `GITHUB_REPO`, so point it at a test repository.

### Deploy on Cloudflare Pages

1. Connect the repository. Build command `npm run build`, output directory `dist`.
2. Settings → Variables and secrets: `UPLOAD_CODE`, `GITHUB_TOKEN` (fine-grained: this repository only,
   *Contents: Read and write*), `GITHUB_REPO`, `ANTHROPIC_API_KEY`, optionally `AI_DAILY_LIMIT`,
   `AI_MONTHLY_LIMIT`, `SECOND_LANGUAGE` (default Dutch) and `SECOND_LANGUAGE_CODE` (default `nl`).
3. Settings → Bindings: a KV namespace bound as `AI_BUDGET`.
4. In the Anthropic Console, give the key its own workspace with a monthly spend limit.

No keys live in the code. `.dev.vars` and `.env*` are in `.gitignore`.

## Choices worth copying

- **The AI writes a draft, never the final text.** Everything goes through a form field a person can edit.
- **The translation is a separate, slower lane.** The source language goes live straight away; the
  second language only after approval. A wrong translation never reaches the site on its own.
- **Narrow prompt, structured output.** "Use only what is in the notes" plus a JSON schema keeps the
  output short, factual and easy to put into fields. Adding a few real posts from your own site to the
  prompt (see `lib/ai.js`) sets the tone better than any rule.
- **Fail closed on cost, fail soft on content.** No counter means no AI; no AI still means you can publish.
- **Git as the database.** Every change is a commit you can read, revert and review.

## Built with Claude Code

This project was designed and written together with [Claude Code](https://claude.com/claude-code),
and it uses the Claude API for the writing and the translation (`claude-opus-5-5` at the time of writing; set in `lib/ai.js`).

## License

MIT, see [LICENSE](LICENSE).
