# Zed JIRA Info

A Zed extension that shows a JIRA ticket's title and status when you hover over a `#`-prefixed ticket ID (e.g. `#AP-123`, `#FED-898`, `#JORE-5377`).

Personal MVP — good enough to be useful daily, rough around a few edges. Working end-to-end with OAuth 2.0 (3LO), including against org-managed (SSO/Guard) Jira sites that block API tokens entirely. See [Known limitations](#known-limitations).

## How it works

- The Rust file (`src/jira_info.rs`) is a thin shim: it tells Zed how to launch the Node language server.
- The language server itself (built from `src/*.ts`) is distributed as a `server.js` asset on this repo's [GitHub releases](https://github.com/omgaz/zed-jira-info/releases). The extension downloads the latest release automatically on first launch — it can't bundle the server directly (see [Development](#development) for why). It watches open buffers, and when Zed asks for hover info at a position, it checks whether that position is a `#KEY-123`-shaped match. If so, it calls the Jira REST API and returns the title + status as a hover tooltip.
- The `#` prefix is required and is the whole detection mechanism — no comment-syntax awareness needed. See [Why `#AP-123` instead of bare `AP-123`](#why-ap-123-instead-of-bare-ap-123).
- Successful lookups are cached in memory for a few minutes, so hovering the same ticket repeatedly doesn't re-hit the API. Concurrent hovers over the same ticket share a single request rather than firing duplicates.
- Auth is OAuth 2.0 (3LO), not an API token — see [Why OAuth instead of an API token](#why-oauth-instead-of-an-api-token) if you're wondering.

## Usage

For using the extension day-to-day. If you're hacking on the extension itself, see [Development](#development).

**1. Install the extension**

Once it's published, install it from Zed's extensions page (`Cmd-Shift-P` → `zed: extensions` → search "JIRA Info"). The language server is downloaded from this repo's latest GitHub release automatically the first time it starts — nothing to build. That download happens silently in the background, so hover may take a few seconds to work the very first time (and again after a new release).

(Not published to the Zed registry yet? Install it as a dev extension instead — see [Development](#development).)

**2. Register an OAuth 2.0 (3LO) app**

This is a one-time, ~10 minute setup in Atlassian's developer console. You're registering your own personal app — not signing up for someone else's.

1. Go to the [developer console](https://developer.atlassian.com/console/myapps/) and sign in.
2. **Create** → **OAuth 2.0 integration**. Give it any name (e.g. "zed-jira-info").
3. In the app, go to **Permissions** → find **Jira API** → **Add**.
4. Still under Permissions, click **Configure** on the Jira API and add the **classic** scope **`read:jira-work`** ("View Jira issue data"). This is the only scope the extension needs to read an issue's summary and status.

   Don't use the granular `read:issue-details:jira` scope here — confirmed by testing, not just a docs warning: it's granted fine and shows up in the accessible-resources scope list, but Atlassian rejects the actual issue GET call with `401 Unauthorized; scope does not match`. Atlassian's own scopes docs say to prefer classic scopes and only fall back to granular ones when there's no classic equivalent — this endpoint is exactly that case.
5. Go to **Authorization** → next to **OAuth 2.0 (3LO)**, click **Configure**.
6. Set the **Callback URL** to exactly:
   ```
   http://localhost:9327/callback
   ```
   The auth flow (step 3 below) starts a real local server on this port for its duration, so this is just a normal redirect.
7. Save. Then go to **Settings** and copy the **Client ID** and **Secret** somewhere safe — you'll paste them in during step 3.

**3. Run the one-time auth flow**

If you have the repo checked out:

```bash
npm run auth
```

Otherwise, download `auth-cli.js` from the [latest release](https://github.com/omgaz/zed-jira-info/releases/latest) and run it directly (it's self-contained — no `npm install` needed):

```bash
node auth-cli.js
```

Either way, this will:

- Ask for the Client ID/Secret from step 2 (only the first time — after that they're saved locally).
- Start a local server on `localhost:9327` and print (and try to open) a consent URL. Open it, log in, and click **Accept**.
- Atlassian redirects your browser to `http://localhost:9327/callback?code=...&state=...` — the local server catches this automatically, checks the `state` matches what was sent (a CSRF guard per Atlassian's docs), and grabs the code. You'll see a plain "you can close this tab" page; there's nothing to copy or paste.
- The script exchanges the code for tokens, figures out your Jira site automatically, and saves everything to `~/.config/zed-jira-info/`.

If nothing happens within 5 minutes (or the browser tab never loads), the script times out with an error — just run it again.

**4. Hover a ticket**

Reload the extension in Zed (or restart it), then hover over a `#`-prefixed ticket ID like `#AP-123`.

There's no `settings.json` config needed — no `siteUrl`, no `email`, no `apiToken`. The site is resolved automatically from what your Atlassian account has access to.

### When you'll need to re-run auth

- **Access tokens** last about an hour and refresh automatically in the background — you won't notice this happening.
- **Refresh tokens** last 90 days *of inactivity*, and are rotated (replaced with a new one) every time they're used, which happens automatically as part of normal use. As long as you're using the extension at least every 90 days, you should never need to re-auth.
- If a refresh ever fails (revoked token, password changed, 90 days genuinely idle, or the token file got deleted), the hover tooltip will tell you to re-authenticate. Just run the auth flow again (`npm run auth`, or `node auth-cli.js` from the latest release) — it's the same one-time flow as initial setup.

### Where your tokens are stored

`~/.config/zed-jira-info/`:

- `app.json` — your OAuth app's Client ID/Secret.
- `tokens.json` — your access token, refresh token, and resolved Jira site (cloudId + URL).

Both files are written with `0600` permissions (owner read/write only) and are never read from or written to the git repo, `settings.json`, or anywhere synced. If you ever want to fully disconnect the extension, delete this folder — Zed will just show the "re-authenticate" message on next hover, and the underlying grant in your Atlassian account can be revoked from **your Atlassian profile → Manage apps → Connected apps**.

**Security notes.** The client secret and tokens are stored in plaintext (protected only by `0600` file permissions) — this is the same trust model as the AWS/GitHub CLIs and is fine for a single-user local tool, but it does mean anyone who can read your home directory as your user can read them. The auth flow uses the OAuth `state` parameter as a CSRF guard on the loopback redirect, and the local callback page HTML-escapes anything it echoes back. There's no PKCE — it isn't required for a confidential client (one with a secret), which is what this is.

### Known limitations (personal MVP, not polished)

- **Requires a literal `#` before the ticket ID** — `#AP-123` triggers hover, bare `AP-123` does not. This is a deliberate trade for simplicity: no per-language comment-marker tables, no missed multi-line block comments, works identically in every file type. The trade-off is you have to type the `#` yourself.
- **Short cache TTL (5 min), no manual invalidation.** A ticket's status/title is cached for a few minutes, then re-fetched on next hover. If you need to see a status change sooner, restart the dev extension.
- **No retry/backoff** on transient network failures — a failed lookup shows the error in the hover tooltip and is *not* cached, so hovering again retries immediately. Every request times out after 10s rather than hanging.
- **Single Jira site.** If your Atlassian account has access to more than one Jira site, the auth flow will ask you to pick one at setup time — no per-workspace or multi-site support beyond that.

## Why `#AP-123` instead of bare `AP-123`?

Two options were on the table for telling "this is a ticket reference" from "this text happens to match the ticket-key shape":

1. **Comment detection** (the original approach): scan for a comment marker (`//`, `#`, `--`, `<!--`, ...) earlier on the line, per file extension, and only trigger hover inside comments. Works without changing how you write ticket IDs, but needs a marker table per language, doesn't track multi-line `/* ... */` blocks, and still needs a fallback for unrecognized extensions.
2. **A required `#` prefix** (what's implemented): match `#AP-123` literally, everywhere, regardless of file type or comment syntax.

Option 2 is both faster and easier: one regex, no per-language table, no block-comment tracking, and it works identically in `.ts`, `.py`, `.md`, `.sql`, plaintext — anywhere. The cost is you write `#AP-123` instead of `AP-123` in your comments, which is a small habit change but removes an entire category of "why didn't this trigger" confusion.

## Why OAuth instead of an API token?

The extension originally used a scoped (granular) API token over Basic auth — simpler to set up, no app registration needed. That stopped working on org-managed Jira sites (e.g. Atlassian Guard / SSO-managed orgs) that disable **User API tokens** as an org-wide policy — this blocks all API-token auth, scoped or classic, with no per-user override. OAuth 2.0 (3LO) is a different auth mechanism entirely (a registered app + user consent grant, not a personal token), and isn't affected by that policy, so it's the fallback that actually works under those org settings.

## Development

For hacking on the extension itself. There are two moving parts: the Rust shim (`src/jira_info.rs`, compiled to WASM by Zed) and the Node language server (`src/*.ts`, bundled to `dist/`).

### Prerequisites

- **Rust via [rustup](https://www.rust-lang.org/tools/install)** — Zed only builds dev extensions when Rust is installed through rustup (a Homebrew Rust won't work).
- **Node** (see `engines` in `package.json`).

### Build the server

```bash
npm install
npm run build     # bundles src/server.ts + src/auth-cli.ts into dist/ with esbuild
npm run watch     # same, but rebuilds on save
npm run typecheck # tsc --noEmit, since esbuild doesn't type-check
```

The build uses esbuild to produce **self-contained** CJS bundles (deps inlined), so the server needs no `node_modules` at runtime.

### Run your local build (dev override)

Zed can't run a server bundled inside the extension — at runtime the language server process starts in a throwaway `work/<id>/` scratch dir, not the `installed/<id>/` dir your repo files land in, and Zed's guidelines forbid shipping a server inside a published extension anyway. So normally the extension downloads the server from the latest GitHub release (see [How it works](#how-it-works)).

To iterate locally **without** republishing to npm, point a `binary` override at your local build in Zed's `settings.json`:

```json
"lsp": {
  "jira-info": {
    "binary": {
      "path": "node",
      "arguments": ["/absolute/path/to/zed-jira-info/dist/server.js", "--stdio"]
    }
  }
}
```

When that override is present, the extension runs it verbatim and skips npm entirely — its presence is effectively your "dev mode" flag. Pair it with `npm run watch` and you can edit the server freely.

Then install the extension: `Cmd-Shift-P` → `zed: install dev extension` → select this project folder.

### Reloading after changes

- **Edited `src/jira_info.rs` (Rust):** reload the dev extension in Zed to recompile the WASM.
- **Edited `src/*.ts` (server):** rebuild (or leave `npm run watch` running) and restart the language server — `Cmd-Shift-P` → `dev: restart language server` (or restart Zed).

### Cutting a server release

The extension downloads the `server.js` asset from the **latest** GitHub release of the repo named by `SERVER_REPO` in `src/jira_info.rs`. Releasing is handled by CI — you never build or upload the asset by hand.

1. Commit and push your server changes to `master`.
2. `npm run release` — bumps `package.json`, commits the bump, and creates a `v*` tag (it's `npm version patch` under the hood; for a bigger bump use `npm version minor && git push --follow-tags`).
3. `git push --follow-tags` — pushing the tag triggers `.github/workflows/release.yml`, which builds `dist/server.js` + `dist/auth-cli.js` and attaches them to a new GitHub release.

On next launch (with no `binary` override set), every install picks up the new server automatically — there's a version-stamped download dir, so a new release means a fresh download and older ones are cleaned up.

The release version is independent of `extension.toml`'s version — bump that only when the extension/Rust itself changes and you re-publish to the Zed registry.

## Reference

- [Zed extension developing guide](https://zed.dev/docs/extensions/developing-extensions)
- [Zed extension API overview](https://zed.dev/docs/extensions/overview)
- [Jira Cloud REST API — issue endpoint](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-get)
- [OAuth 2.0 (3LO) apps](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/)
- [Scopes for OAuth 2.0 (3LO) and Forge apps](https://developer.atlassian.com/cloud/jira/platform/scopes-for-oauth-2-3LO-and-forge-apps/)
- [Implementing the refresh token flow](https://developer.atlassian.com/cloud/oauth/getting-started/refresh-tokens/)
