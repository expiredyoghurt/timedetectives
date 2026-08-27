# Time Detectives — Cloudflare Pages + Workers KV backend

This package is the full game (`index.html`) plus a real server-side backend
(`functions/api/[[path]].js`, a Cloudflare **Pages Function**) backed by
**Workers KV**. Cloudflare Pages deploys the static file and the function
together from one folder — no separate Worker to manage.

What this gets you:

- **Pupils continue their progress from any device.** Progress is saved to
  KV under their account (detective name + email + password), not just to
  the browser they happened to be using. Signing in with the same email and
  password from a different Chromebook, tablet, or the library computer
  pulls their real progress back.
- **The teacher dashboard shows the whole class from any laptop**, because
  it reads every pupil's record straight from KV via a protected API route
  — not from whatever happens to be sitting in that browser's storage.
- **The admin password is never shipped to the browser.** Signing in as
  `Palpatine` is checked entirely on the server against a Cloudflare
  secret. Viewing page source no longer reveals it (the old version had the
  password sitting in plain text in the JS — this version doesn't).
- Guest play still works exactly as before: fully local, no account, no
  server round-trips, disposable. Converting a guest to a real account
  seeds the new account with whatever the guest already earned.

## What's in this package

```
index.html                - the whole game UI + client logic (HTML + CSS + JS)
functions/api/[[path]].js - the backend: auth, save/load progress, teacher dashboard
wrangler.toml              - Cloudflare project config, including the KV binding
_headers                   - security headers + no-cache on /api/*
smoke-test.mjs             - end-to-end test (see "Testing" below)
README.md                  - this file
```

## Backend setup (do this once, before your first deploy)

### 1. Create the KV namespace

```
npm install -g wrangler       # if you don't have it already
wrangler login
wrangler kv namespace create TD_KV
```

This prints something like:

```
[[kv_namespaces]]
binding = "TD_KV"
id = "a1b2c3d4e5f6..."
```

Copy that `id` value into `wrangler.toml`, replacing
`REPLACE_WITH_YOUR_KV_NAMESPACE_ID`.

*(Prefer the dashboard? Workers & Pages → KV → Create a namespace, name it
anything. You'll bind it to the Pages project as `TD_KV` in step 3's
dashboard alternative below.)*

### 2. Set the secrets

Three environment variables control auth. Only one is required:

| Variable | Required? | Purpose |
|---|---|---|
| `SESSION_SECRET` | **Yes** | Signs sign-in tokens. Any long random string. |
| `TEACHER_ADMIN_USER` | No (defaults to `Palpatine`) | The admin username. |
| `TEACHER_ADMIN_PASS` | No (defaults to `Order-66`) | The admin password. |

Generate a strong secret and set it (this needs to happen *after* the first
deploy, since Pages secrets attach to an existing project):

```
wrangler pages secret put SESSION_SECRET --project-name=time-detectives
# paste a long random string when prompted, e.g. the output of:
#   openssl rand -base64 32

wrangler pages secret put TEACHER_ADMIN_USER --project-name=time-detectives   # optional
wrangler pages secret put TEACHER_ADMIN_PASS --project-name=time-detectives   # optional
```

If you skip the two admin ones, sign-in defaults to `Palpatine` /
`Order-66` — fine for trying things out, but change at least
`TEACHER_ADMIN_PASS` before real classroom use, since the defaults are now
public (they're in this README).

**If you skip `SESSION_SECRET` entirely**, the backend still works but
falls back to a fixed development string baked into the code — meaning
anyone who reads the source could forge sign-in tokens. Fine for a local
test, not for a real deployment. Set it before sharing a URL with pupils.

### 3. Deploy

**Option A — Wrangler CLI (recommended, handles the KV binding for you):**

```
wrangler pages deploy . --project-name=time-detectives
```

First deploy: Wrangler offers to create the Pages project — accept it, then
go back and run the `secret put` commands from step 2, then deploy again so
the Function picks them up.

**Option B — Dashboard drag-and-drop:**

1. [dash.cloudflare.com](https://dash.cloudflare.com) → **Workers & Pages**
   → **Create** → **Pages** → **Upload assets**.
2. Drag this whole folder in (must include the `functions/` subfolder —
   that's what makes the backend work).
3. After the first deploy: go to the project → **Settings** → **Functions**
   → **KV namespace bindings** → add binding `TD_KV` pointing at the
   namespace you created in step 1.
4. Also in **Settings** → **Environment variables** → add `SESSION_SECRET`
   (and optionally the two admin ones) as **encrypted** variables, for both
   Production and Preview.
5. Redeploy (upload again, or **Retry deployment**) so the new bindings and
   variables take effect.

Either way, you'll get a URL like `time-detectives.pages.dev` within about
a minute. Share that with your class.

## Updating game content later

All 22 cases, tiers, glossary, and legacy briefings live inside `index.html`
as inline JavaScript data (`const CASES = [...]` near the top of the
`<script>` block). Edit the text, save, redeploy — no build step, and it
doesn't touch the backend or anyone's saved progress.

## How accounts and the teacher dashboard work now

- A pupil signs up once with a detective name, email, and password (6+
  characters). That's their identity — the game finds their record by
  either the name or the email at sign-in.
- Progress saves to the local browser instantly (so the game never feels
  laggy or breaks offline) *and* syncs to the KV backend in the background
  a moment later. If the connection drops mid-lesson, play continues from
  the local copy and catches up once it's back.
- Teacher/admin sign-in uses the **same** "Sign in" form pupils use — typing
  `Palpatine` and the admin password (or a teacher account an admin
  created) routes to the teacher dashboard instead of the game menu. That
  check happens on the server; a pupil typing a random guess just gets
  rejected the same as a wrong game password would.
- The roster, skill matrix, and CSV export in the teacher dashboard are
  populated by `GET /api/teacher/roster`, which reads every pupil's KV
  record — so it's the same list no matter which computer the teacher signs
  in from.
- Only the `Palpatine` admin account can create additional teacher
  accounts (from within the dashboard); those accounts get full dashboard
  access but can't create further teacher accounts themselves — same rule
  as before, just enforced server-side now.

## Testing

`smoke-test.mjs` drives the real `index.html` in a headless DOM (jsdom) and
exercises it against the real backend code (with an in-memory stand-in for
KV) — signup, cross-"device" sign-in, wrong-password rejection, the
Palpatine/Order-66 gate (including a wrong-password check), teacher roster
visibility, and guest play staying fully offline. To run it locally:

```
npm install jsdom
node smoke-test.mjs
```

This doesn't touch your real Cloudflare account or KV namespace — it's pure
Node, safe to run any time you edit `index.html` or the Function.

## Troubleshooting

- **"Backend not configured" errors, or progress not syncing:** the `TD_KV`
  KV binding isn't set. Check `wrangler.toml` has a real namespace `id` (not
  the placeholder), or the dashboard binding from step 3B, then redeploy.
- **Teacher sign-in doesn't show pupils / roster looks stuck loading:** open
  the browser console — a 401 usually means `SESSION_SECRET` isn't set (or
  changed between deploys, invalidating old tokens — pupils just sign in
  again). A network error means the KV binding is missing.
- **"Detective name is already in use" but you don't recognize the name:**
  someone else already claimed it — detective names are unique across the
  whole class/school, not per-device anymore. Pick another.
- **Blank page after deploy:** make sure `index.html` is at the root of
  what you uploaded/deployed, and that the `functions/` folder came along
  with it — a missing `functions/` folder means the game still loads but
  every sign-in fails with a network error.
