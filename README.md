# Opplist

A free directory of opportunities for California students in grades 6–12: internships, research programs, summer programs, competitions and volunteer roles.

- `public/index.html` is the whole site (one file, no build step).
- `src/worker.js` serves the site and the `/api/assist` endpoint for the application assistant.
- `wrangler.jsonc` is the Cloudflare config. Cloudflare deploys with `npx wrangler deploy`.
- `firestore.rules` are the Firebase security rules. Paste them into Firestore → Rules → Publish.

## Switching the application assistant's AI

Set `AI_PROVIDER` in `wrangler.jsonc` (or in Cloudflare → Workers & Pages → opplist → Settings → Variables and Secrets):

| Value | Needs | Notes |
|---|---|---|
| `workers-ai` (default) | nothing | Free daily allowance on your Cloudflare account |
| `groq` | secret `GROQ_API_KEY` | Free tier with daily limits; optional `GROQ_MODEL` |
| `anthropic` | secret `ANTHROPIC_API_KEY` | Claude; paid per use; optional `ANTHROPIC_MODEL` |

Add secrets as **Secret** (encrypted) variables in the Cloudflare dashboard, never in this repo.
