# Ciki

English | [中文](./README.md)

Ciki is an internal team wiki: pages are organized by space and in a tree, with multi-member collaboration, version history and full-text search. A single Cloudflare Workers deployment unit serves both the API and the frontend static assets; structured data lives in D1 while page bodies and images live in two separate R2 buckets.

## Screenshots

| Reading view (code blocks and tables)               | Editor                                        |
| --------------------------------------------------- | --------------------------------------------- |
| ![Reading view](.github/assets/imgs/page-view.webp) | ![Editor](.github/assets/imgs/page-edit.webp) |

| Page tree (three levels)                         | Search                                     |
| ------------------------------------------------ | ------------------------------------------ |
| ![Page tree](.github/assets/imgs/page-tree.webp) | ![Search](.github/assets/imgs/search.webp) |

| Space switcher                                                            | Space settings and members                                                |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| ![Space switcher](.github/assets/imgs/spaces/space-switcher-desktop.webp) | ![Space settings](.github/assets/imgs/spaces/space-settings-desktop.webp) |

| Login                                    | Mobile reading                             |
| ---------------------------------------- | ------------------------------------------ |
| ![Login](.github/assets/imgs/login.webp) | ![Mobile](.github/assets/imgs/mobile.webp) |

| Settings (theme and two-factor)                | Admin panel                                    |
| ---------------------------------------------- | ---------------------------------------------- |
| ![Settings](.github/assets/imgs/settings.webp) | ![Admin panel](.github/assets/imgs/admin.webp) |

| Dark theme                                             | About (build info)                       |
| ------------------------------------------------------ | ---------------------------------------- |
| ![Dark theme](.github/assets/imgs/page-view-dark.webp) | ![About](.github/assets/imgs/about.webp) |

Screenshots were captured from a local run (`cf dev` with a local D1/R2); all sample content is fictional.

## Features

- **Spaces and member roles** — Every space has its own member list with `admin`, `editor` and `viewer` roles. Regular users only see spaces they belong to; site admins see all of them.
- **Page tree** — A tree in the sidebar; drag only reorders within the same level, and changing hierarchy uses the "Move" dialog. Pages can move within a space, and a whole subtree can move to another space.
- **Editor** — TipTap 3. Code blocks get light syntax highlighting, a language badge and a copy button (identical in edit and reading views), table columns are resizable, and images upload straight to R2.
- **Version history** — Every save creates a version record; open an old version and roll back. A rollback is itself recorded as a new version.
- **Full-text search** — Search from the top bar matches both titles and bodies via FTS5 with CJK tokenization; results include snippets.
- **Trash** — Deleting a page soft-deletes its whole subtree; restore it or delete it permanently. Permanent deletion also removes the version history.
- **Login and two-factor auth** — Password plus TOTP / Passkey. The first registered user becomes an admin automatically; later registrations need admin approval by default and must verify their email first (a 6-digit code is sent on sign-up, and unverified accounts cannot log in). Adding a second factor requires re-entering the password once.
- **Browser extension** — Create a credential in the Settings "Browser extension" card (keep several, revoke them one by one, plaintext shown only once) and use the companion Ciki Helper browser extension to clip source pages into Ciki (title, body, code blocks, tables and images).
- **MCP & OAuth 2.1** — Built-in Streamable HTTP endpoint (`POST /mcp`) and lightweight OAuth 2.1 + DCR (RFC 7591) authorization server for MCP clients such as Gemini Agent, supporting acting as self or an owned Agent account, 11 read/write tools, rich-node overwrite protection, `via <client>` audit attribution in revisions/comments, and revocation from Settings.
- **Settings** — Appearance (light / dark / system, no first-paint flash), password change, two-factor auth, API Tokens, browser extension credentials, MCP authorizations, signed-in devices.
- **Admin panel** — Users and registration approval, space overview, site settings (site name, open registration, registration approval, setup page toggle), access and security (enforce two-factor), email delivery (SMTP server settings and a test message), others.
- **About** — Version and build time, injected by CI at build time.
- **Mobile-friendly** — Responsive layout; reading, page tree and space switching work on phones.

## Tech Stack

- **Backend**: Cloudflare Workers + Hono (TypeScript), D1 (SQLite) + FTS5 full-text search
- **Frontend**: React 19 + Vite + TypeScript, Tailwind CSS v4, shadcn/ui (Nova style) + Kumo + Radix UI
- **Editor**: TipTap 3 (StarterKit / CodeBlockLowlight / Table / TaskList / Image / Link / Underline)
- **Storage**: D1 for page metadata, revision index and users; two R2 buckets for images/assets (`ciki-assets`) and page/revision bodies (`ciki-content`); the Worker also serves the frontend static assets
- **Interaction**: react-resizable-panels (split panes), dnd-kit (page tree drag and drop), Zustand (state), Lucide (icons), Motion (animation)
- **Tooling and deployment**: pnpm monorepo, GitHub Actions + Cloudflare CLI (`cf`)
- **API contract**: see [`docs/api-contract.md`](docs/api-contract.md)

## Deployment Guide

### Prerequisites

- A Cloudflare account with Workers, D1 and R2 enabled (R2 must be enabled in the dashboard the first time)
- A GitHub account, used to fork the repository to your own account (the deploy workflow runs from your fork)
- Git, Node.js 22 or later and pnpm are needed for local development only (`corepack enable` picks up the pnpm version pinned by the repository); deployment needs none of them

### 1. Fork the repository

Open <https://github.com/WorkerHub/Ciki> and click **Fork** in the top right to fork it to your own account. Keeping it public is all you need. To pick up upstream changes later, use **Sync fork** on the fork's home page.

Workflows are disabled by default in a fork, so enable them first:

- Open the fork's **Actions** tab and confirm the banner with **I understand my workflows, go ahead and enable them** (Chinese UI: 「我已了解我的工作流，继续启用」).
- Once enabled, **Actions → Deploy → Run workflow** triggers a deploy manually.

### 2. Create Cloudflare resources

**D1 database** (pages, versions, users and other data)

- Open the Cloudflare dashboard → Storage & Databases → D1 SQL Database → Create database, and name it `ciki` (any name works).
- Open the database afterwards and note its **Database name** and **Database ID**; you will enter them in the next step.
- Ciki's table names carry the `ciki_` prefix by default, so you can reuse an existing D1 database without colliding with other projects in it.

**R2 buckets** (images and page content)

You need **two** buckets, with fixed names and bindings (set in `worker/cloudflare.config.ts` and in the deploy workflow):

- `ciki-assets` (binding `R2`): uploaded images and avatars.
- `ciki-content` (binding `CONTENT`): page bodies and revision bodies.

- The deploy workflow creates both idempotently: it creates a bucket when missing and skips it when present. You can also create them up front under R2 Object Storage → Create bucket; the names must match exactly.
- The `CLOUDFLARE_API_TOKEN` used for deployment needs **R2 edit** permission; otherwise the bucket step fails the deployment (nothing has been deployed at that point).

### 3. Configure GitHub Secrets and Variables

Open the fork's Settings → Secrets and variables → Actions. Keep resource IDs in **Secrets** (GitHub masks them automatically); non-secret values such as the database name and table prefix go in **Variables**.

**Secrets** (Secrets tab → New repository secret, one at a time)

| Secret                  | Purpose                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`  | Cloudflare API token. The "Edit Cloudflare Workers" template works; make sure the permissions include Workers Scripts edit, D1 edit and R2 edit (add whichever is missing). If `D1_READ_API_TOKEN` is not set, the Worker runtime also reuses this token to read database size via the D1 REST API                                                                                                    |
| `D1_READ_API_TOKEN`     | **Optional (recommended, least privilege).** Read-only token with `Account > D1 > Read`. When set, the deploy script injects only this token into the Worker runtime instead of the edit-privileged `CLOUDFLARE_API_TOKEN`                                                                                                                                                                            |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account ID (copy it from the right side of the dashboard home page)                                                                                                                                                                                                                                                                                                                        |
| `D1_DATABASE_ID`        | The D1 Database ID noted in the previous step                                                                                                                                                                                                                                                                                                                                                         |
| `ENCRYPTION_KEY`        | AES-GCM key for sensitive secrets (TOTP secrets, SMTP password, Resend API key), 32 bytes, either base64 (44 chars) or hex (64 chars). Store a copy in your password manager first; do not change it after deploying, or enrolled two-factor setups and stored email credentials stop decrypting                                                                                                      |
| `SETUP_SECRET`          | Token for database initialization, any random string (e.g. 32 hex chars)                                                                                                                                                                                                                                                                                                                              |
| `WAKER_SIGNING_KEY`     | **Optional.** `worker/cloudflare.config.ts` ships with `triggers: []` (automatic monthly cleanup is waker-only by default): set the waker key → driven by waker callbacks; unset or `false` → no automatic trigger (manual admin cleanup still works). To use Cloudflare Cron instead, also add `triggers.scheduled(...)` to `triggers` in `worker/cloudflare.config.ts`. Keep in GitHub Secrets only |

**Variables** (Variables tab → New repository variable)

| Variable           | Purpose                                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `D1_DATABASE_NAME` | D1 database name (plain text, not a secret)                                                                                                       |
| `TABLE_PREFIX`     | Table prefix, optional. Unset or empty → `ciki_`; `none` → no prefix; any other value (e.g. `wiki`) → `wiki_`. See "Table prefix" in the appendix |

**Generating the keys without a terminal**: open any page, press F12 → Console, and run this for a 44-character base64 value (32 bytes):

```js
btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
```

or this for a 64-character hex value:

```js
Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
  b.toString(16).padStart(2, "0")
).join("")
```

`SETUP_SECRET` only has to be random, so either result works for it too. If you prefer a shell, `openssl rand -base64 32` and `openssl rand -hex 16` are equivalent.

These five required Secrets (plus the optional `D1_READ_API_TOKEN` and `WAKER_SIGNING_KEY`) and two Variables are everything the deployment needs: `deploy.yml` references only these names. A missing required item, a value still in template form (`*_PLACEHOLDER` / `replace-with-*`), or an `ENCRYPTION_KEY` that is not 32 bytes makes the deploy abort before uploading and name the offending item — no empty or placeholder value is ever substituted. A missing `WAKER_SIGNING_KEY` simply leaves waker callbacks disabled and never fails the deploy.

### 4. Deploy and auto-migrate

Go to **Actions → Deploy → Run workflow** and trigger the deploy manually.

The deploy workflow does five things in order: build the frontend → validate required config and materialize `secrets.json` → create missing R2 buckets → `cf deploy --no-provision` → run `POST /api/setup` to apply pending database migrations and self-verify versions (if `workers.dev` was disabled beforehand, it is automatically disabled again once migration finishes). Already-applied migrations are idempotently skipped (reported as `skipped`).

### 5. Manual database initialization (optional / custom default-space language)

When deploying via GitHub Actions, step 4 already initializes and migrates the database automatically. If you deploy manually with `pnpm --filter worker run deploy` (requires building the web app first and setting `CLOUDFLARE_ACCOUNT_ID`, `D1_DATABASE_ID`, `D1_DATABASE_NAME`, and `APP_VERSION`) or want to pick the initial default-space language on a brand-new database, you can run setup via either option:

- Open the uninitialized site in a browser (it redirects to `/setup`) and submit `SETUP_SECRET` (sent only in `X-Setup-Secret`, never in the URL).
- Or run `curl` locally (input is not echoed and does not reach shell history):

```bash
read -rs SETUP_SECRET
curl -X POST https://<your-site-domain>/api/setup -H "X-Setup-Secret: $SETUP_SECRET" \
  -H "Content-Type: application/json" -d '{"language":"en"}'
unset SETUP_SECRET
```

The optional `language` tells the new database which language to name the seeded default space in: `en` → "Default Space", `zh` → 「默认空间」. Omit it and the server falls back to `Accept-Language` (English only when the first tag starts with `en`), then to `zh`. The browser setup page sends the current interface language for you. It only applies to a brand-new database: existing spaces are never renamed. The admin console and setup page do not provide manual upgrade triggers, drop-table, or wipe-database actions.

### 6. Register the admin

Once initialization finishes, open the site and register an account. The first registered user becomes an admin, approved, active and already email-verified; later registrations require admin approval by default and must verify their email first — a 6-digit code (valid for 10 minutes) arrives right after sign-up, and the account cannot log in before it is verified. Email verification relies on the SMTP settings under Admin → Email delivery; without working email delivery, ordinary self-registration is rejected (503) so no account is left permanently unverifiable. Change open registration and the approval requirement under Admin → Site Settings (系统管理 → 应用设置).

## Local Development

Running it locally needs Git (to clone the repository), Node.js 22 or later, and pnpm:

```bash
git clone https://github.com/<your-github-account>/Ciki.git
cd Ciki
pnpm install
cp worker/.dev.vars.example worker/.dev.vars   # fill in local ENCRYPTION_KEY / SETUP_SECRET
pnpm dev
```

`pnpm dev` builds the frontend once (`web/dist` is the Worker's static asset directory), then starts both processes with `concurrently`:

- Worker: `cf dev`, default <http://localhost:8787>; local D1/R2 are emulated by miniflare, so no Cloudflare account is needed.
- Web: `vite`, default <http://localhost:5173>, proxying `/api` to 8787.

`worker/.dev.vars` is gitignored; real secrets never enter the repository. `TABLE_PREFIX` is optional: unset → `ciki_`, empty value → no prefix (the reserved word `none` is only translated by CI).

## Checks

```bash
pnpm lint          # biome lint
pnpm format:check  # biome format
pnpm typecheck     # web + worker
pnpm build         # frontend bundle + worker type check
pnpm test          # worker unit tests + web unit tests (vitest + jsdom)
pnpm check:deploy  # build web + assert assets + cf deploy --dry-run: validates bindings and bundling
```

CI runs these six in order. `check:deploy` confirms before deployment that all three binding kinds (D1 / R2 / static assets) resolve and that the Worker bundles; it does not upload or change any remote resources.

## Project Layout

```
.github/workflows/   CI (checks) and Deploy (deployment)
docs/                API contract and data model
scripts/             Build info and deploy guardrails (table prefix states, secrets.json, web/dist & manual deploy checks)
web/                 React + Vite frontend (build output web/dist served by the Worker)
worker/              Hono Worker (D1 / R2 / static asset bindings)
```

### Frontend code map

```
web/src/editor/paste/  External HTML cleaning pipeline (with fixtures and assertions)
web/src/editor/        TipTap extensions (shared by edit/read views), code block and image NodeViews, toolbar, extension bridge
web/src/lib/           API client (the only HTTP exit), column width conversion, page tree algorithms, theme, uploads
web/src/stores/        Zustand: session, page tree, spaces, theme
web/src/pages/         Reading/edit/search/trash/settings/about/admin/space settings/login/register/setup
```

## API and Data Model

The complete API, fields, error codes and migration notes live in [`docs/api-contract.md`](docs/api-contract.md).

- Three kinds of credentials, each for its own surface: the web app and management endpoints (`/api/me/*` and the like) use the session cookie (`ciki_session`, HttpOnly / Secure / SameSite=Strict, sliding 7-day expiry); `/api/read/*` and `/api/write/*` use API Tokens (`Authorization: Bearer`); `/api/import/*` uses browser extension credentials (also `Authorization: Bearer`). The three are not interchangeable, and public routes need no credential.
- The import endpoints under `/api/import/*` accept only `Authorization: Bearer <browser extension credential>`, never a session cookie. Ciki Helper uses them to list writable spaces and parent pages, check for same-title pages, upload images and write pages. Create the credential in the Settings "Browser extension" card; you can hold several and revoke them one by one, and the plaintext is shown only once.
- The read and write endpoints — `/api/read/*` (space list, page tree, full-text search, single page) and `/api/write/*` (create, edit, move, soft-delete, image upload) — accept only API Tokens: the read endpoints take read-only and read-write Tokens, the write endpoints only read-write ones. Create Tokens in the Settings "API Token" card: pick read-only or read-write (fixed after creation), hold several, scope each to spaces (visible range = member permissions ∩ Token scope, narrowing only), revoke them one by one; only hashes are stored, and the plaintext is shown only once. Request bodies and error codes are in the contract.
- Images are served from `/api/files/:key` and require a login session plus space-reference/uploader authorization (avatars are readable by any logged-in user); there are no public links.

## License

[MIT](LICENSE)

## Appendix

#### Table prefix TABLE_PREFIX (optional)

All table names are built by `getTablePrefix()` in `worker/src/lib/table-prefix.ts`; `TABLE_PREFIX` only affects this project's tables, which makes it practical to share one D1 database with other projects.

| Setting                                                                                                                                                     | Effective prefix | Example table |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------- |
| Unset / empty (default)                                                                                                                                     | `ciki_`          | `ciki_pages`  |
| Custom value (e.g. `wiki`: must start with a letter or underscore, followed only by letters, digits and underscores; a trailing `_` is added automatically) | `wiki_`          | `wiki_pages`  |
| `none` (reserved word in GitHub Variables, meaning an explicit empty value)                                                                                 | no prefix        | `pages`       |

Decide the effective prefix before initialization: changing it later means a different, empty set of tables. If the database is already initialized under another prefix, the setup endpoint aborts with 409 instead of creating a second set of tables.

#### Monthly R2 cleanup (optional)

Orphaned R2 objects are swept once a month, **once per bucket and logged per bucket** (`r2_cleanup_runs.kind` = `images` / `content`); an object is deleted only when it is **not referenced anywhere and was uploaded more than 30 days ago**:

- Image bucket (`ciki-assets`): the reference set is every user's avatar plus every `/api/files/<key>` found in the current and historical bodies of all pages; pages in the trash still count, so their images are kept until the page is permanently deleted.
- Content bucket (`ciki-content`): the reference set is every `pages.content_hash` and every `page_revisions.content_hash` (trashed pages and their revisions included); only body objects nothing points at are deleted (this is how orphans left by a failed write get collected).

Each bucket is listed and pruned only by its own cleanup kind, and the lock plus the 20-day rerun guard are kept per kind.

Before enabling content GC for the first time, run a dry run from Admin → Others (`POST /api/admin/r2-cleanup` with `{"kind":"content","dryRun":true}`): `prunable` / `prunableBytes` in the response are the number and size of objects that would be deleted (not capped by the per-run limit); check them against expectations (for example orphans left by a failed migration) before running for real.

The repository's `worker/cloudflare.config.ts` sets `triggers: []` (**automatic monthly cleanup is waker-only by default**), controlled by the GitHub Secret `WAKER_SIGNING_KEY` (three states):

- **Present (recommended)**: waker platform callbacks drive it and `scheduled()` notices a real key and steps aside. Register one job once in the waker console:

| Field        | Value                                             |
| ------------ | ------------------------------------------------- |
| Callback URL | `https://<your-site-domain>/_waker/execute`       |
| Job name     | `monthly-r2-orphan-cleanup`                       |
| cron         | `0 1 1 * *`                                       |
| Timezone     | `Asia/Shanghai` (= 01:00 on the 1st, low traffic) |

- **Absent (default)**: because `worker/cloudflare.config.ts` ships with `triggers: []`, leaving `WAKER_SIGNING_KEY` unset means no automatic cleanup runs (the waker callback also fails closed with `500 signing_key_missing`); manual admin cleanup keeps working. If you want Cloudflare's built-in Cron instead, set `triggers: [triggers.scheduled({ schedule: "0 17 1 * *" })]` in `worker/cloudflare.config.ts` (17:00 UTC on the 1st = 01:00 `Asia/Shanghai` on the 2nd) and redeploy; if a previous `WAKER_SIGNING_KEY` secret exists on Cloudflare, also delete it with `cf workers secrets delete WAKER_SIGNING_KEY` (`cf deploy --secrets-file` does not delete omitted secrets).
- **Set to `false` (explicitly off)**: set the GitHub Secret `WAKER_SIGNING_KEY` to `false` and redeploy and all automatic cleanup stops — even if `triggers.scheduled` is configured in `cloudflare.config.ts`, `scheduled()` logs an "explicitly off" line and skips, and the callback endpoint returns `500 signing_key_missing`. It is a reserved value and case-sensitive: only lowercase `false` counts. Only the automatic trigger is switched off; manual cleanup from Admin → Others and `POST /api/admin/r2-cleanup` keeps working. **Remember to also disable the `monthly-r2-orphan-cleanup` job in the waker console**, otherwise it keeps calling back once a month and is bound to fail.

Every run appends one row to `{prefix}r2_cleanup_runs` in D1, and an automatic real run that comes less than 20 days after the last successful one is skipped (with a skip row logged) to prevent duplicate runs.

To dry-run it first (admin session; there is no button in the UI):

```bash
curl -X POST https://<your-site-domain>/api/admin/r2-cleanup \
  -H 'content-type: application/json' \
  -H 'cookie: <your session cookie>' \
  -d '{"dryRun": true}'
```

Admin → Others shows one line summarising the latest real run (run time, scanned, referenced, deleted, skipped for being under 30 days, failed).
