# Zed JIRA Info

A Zed extension that shows a JIRA ticket's title (and, by default, status) when you hover over a ticket ID (e.g. `AP-123`, `FED-898`, `JORE-5377`). Which fields show up is configurable — see [Choosing which fields show in the hover](#choosing-which-fields-show-in-the-hover).

Personal MVP — good enough to be useful daily, rough around a few edges. Working end-to-end with OAuth 2.0 (3LO), including against org-managed (SSO/Guard) Jira sites that block API tokens entirely. See [Known limitations](#known-limitations).

## How it works

- The Rust file (`src/jira_info.rs`) is a thin shim: it tells Zed how to launch the Node language server.
- The language server itself (built from `src/*.ts`) is distributed as a `server.js` asset on this repo's [GitHub releases](https://github.com/omgaz/zed-jira-info/releases). The extension downloads the latest release automatically on first launch — it can't bundle the server directly (see [Development](#development) for why). It watches open buffers, and when Zed asks for hover info at a position, it checks whether that position is a `KEY-123`-shaped match. If so, it calls the Jira REST API and returns the title plus whatever fields are configured (status, by default) as a hover tooltip.
- Detection is a single regex, no comment-syntax awareness needed — it matches ticket keys anywhere in a file, whether or not they're in a comment.
- Successful lookups are cached in memory for a few minutes, so hovering the same ticket repeatedly doesn't re-hit the API. Concurrent hovers over the same ticket share a single request rather than firing duplicates.
- Auth is OAuth 2.0 (3LO), not an API token — see [Why OAuth instead of an API token](#why-oauth-instead-of-an-api-token) if you're wondering. You sign in by clicking a **Connect to Jira** link that appears in the hover tooltip when you're not authenticated — the language server runs a small loopback server on `localhost` to catch the OAuth redirect, so there's no terminal step. (A `npm run auth` CLI is still available as a fallback for headless setups.)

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
4. Still under Permissions, click **Configure** on the Jira API and add the **classic** scope **`read:jira-work`** ("View Jira issue data"). This is the only scope the extension needs — it covers reading an issue's summary and any other field (status, assignee, priority, custom fields, ...) you configure in [Choosing which fields show in the hover](#choosing-which-fields-show-in-the-hover).

   Don't use the granular `read:issue-details:jira` scope here — confirmed by testing, not just a docs warning: it's granted fine and shows up in the accessible-resources scope list, but Atlassian rejects the actual issue GET call with `401 Unauthorized; scope does not match`. Atlassian's own scopes docs say to prefer classic scopes and only fall back to granular ones when there's no classic equivalent — this endpoint is exactly that case.
5. Go to **Authorization** → next to **OAuth 2.0 (3LO)**, click **Configure**.
6. Set the **Callback URL** to exactly these two lines (the console allows up to 30, one per line):
   ```
   http://localhost:47823/callback
   http://localhost:47824/callback
   ```
   The language server runs a loopback server to catch the OAuth redirect. It binds the first of these two ports that's free, so a busy port doesn't break sign-in — both must be registered so whichever it picks still matches. (The old CLI uses the first port only.)
7. Save. Then go to **Settings** and copy the **Client ID** and **Secret** — you'll paste them into Zed's `settings.json` in step 3.

**3. Add your Client ID/Secret to Zed settings**

Open Zed's `settings.json` (`Cmd-Shift-P` → `zed: open settings`) and add:

```json
"lsp": {
  "jira-info": {
    "settings": {
      "clientId": "YOUR_CLIENT_ID",
      "clientSecret": "YOUR_CLIENT_SECRET"
    }
  }
}
```

The server reads these to run the OAuth flow. They're picked up on save (or on next Zed launch) — no restart needed for the credentials themselves.

> **Prefer to keep the secret out of `settings.json`?** Use the CLI fallback instead: run `npm run auth` from the repo (or `node auth-cli.js` from the [latest release](https://github.com/omgaz/zed-jira-info/releases/latest) — self-contained, no `npm install`). It prompts for the Client ID/Secret and writes them to `~/.config/zed-jira-info/app.json` (`0600`), which the server also reads. If both are set, `settings.json` wins.

**4. Click Connect and hover a ticket**

Hover a ticket ID like `AP-123`. Until you've signed in, the tooltip shows a **Connect to Jira** link — click it. Your browser opens Atlassian's consent screen; log in and click **Accept**. Atlassian redirects back to `http://localhost:4782x/callback`, the loopback server catches it (checking the `state` CSRF guard), exchanges the code for tokens, resolves your Jira site, and shows a "you can close this tab" page. If your account can see more than one Jira site, you'll get a quick page to pick which one.

Back in Zed, hover the ticket again — you'll see the title and status. There's no other `settings.json` config needed — no `siteUrl`, no `email`, no `apiToken`; the site is resolved automatically.

If both ports are somehow busy, the auth server can't start and the tooltip falls back to telling you to free a port or run `npm run auth`.

### Choosing which fields show in the hover

The hover always shows the ticket's **summary** as the title — that's not configurable. Below it, it shows whatever's listed in `additionalFields`, one per line, in the order you list them. The default is `["status"]`, matching the original behaviour.

```json
"lsp": {
  "jira-info": {
    "settings": {
      "clientId": "YOUR_CLIENT_ID",
      "clientSecret": "YOUR_CLIENT_SECRET",
      "additionalFields": ["status", "assignee", "priority"]
    }
  }
}
```

Some notes on how fields render:

- Any Jira field id works — system fields like `status`, `assignee`, `reporter`, `priority`, `issuetype`, `labels`, `fixVersions`, `duedate`, or a custom field id like `customfield_10010`.
- The label shown is derived from the id (`fixVersions` → "Fix Versions", `customfield_10010` → "Customfield 10010") — there's no lookup against Jira's field-name API, so custom fields show their raw id rather than their configured name.
- Values are rendered with a best-effort formatter, not per-field logic: it reads `.displayName` or `.name` off objects (covers `status`, `assignee`, `priority`, `issuetype`), joins arrays, and falls back to raw JSON for anything else. Rich-text fields like `description` will look rough (raw ADF JSON) rather than being rendered as prose.
- Changing `additionalFields` clears the in-memory cache, so the next hover on any ticket re-fetches with the new field list rather than showing stale data.
- Set `additionalFields` to `[]` to show only the title.
- Jira doesn't reject a request over an unrecognized field id — it just omits it from the response, same as it would for a field you don't have permission to see. If a configured field id is wrong (typo, wrong case, or not a field that project/issue type actually has), the hover shows that line in *italics* with a "not returned by Jira" hint instead of silently looking like the field is just empty.

### When you'll need to re-authenticate

- **Access tokens** last about an hour and refresh automatically in the background — you won't notice this happening.
- **Refresh tokens** last 90 days *of inactivity*, and are rotated (replaced with a new one) every time they're used, which happens automatically as part of normal use. As long as you're using the extension at least every 90 days, you should never need to re-auth.
- If a refresh ever fails (revoked token, password changed, 90 days genuinely idle, or the token file got deleted), the hover tooltip shows the **Connect to Jira** link again — just click it. (Or use `npm run auth` / `node auth-cli.js` if you prefer the CLI.)

### Where your credentials and tokens live

- **Client ID/Secret** — either in Zed's `settings.json` under `lsp.jira-info.settings` (primary), or `~/.config/zed-jira-info/app.json` if you used the CLI. If both exist, `settings.json` wins.
- **Tokens** — `~/.config/zed-jira-info/tokens.json`: your access token, refresh token, and resolved Jira site (cloudId + URL).

The `~/.config/zed-jira-info/` files are written with `0600` permissions (owner read/write only) and never touch the git repo or anywhere synced. To fully disconnect: delete that folder (and remove the creds from `settings.json`) — Zed shows the Connect link again on next hover, and the underlying grant can be revoked from **your Atlassian profile → Manage apps → Connected apps**.

**Security notes.** The client secret and tokens are stored in plaintext — the secret in Zed's `settings.json` (or `~/.config/zed-jira-info/app.json` if you used the CLI) and tokens in `tokens.json` (`0600`). This is the same trust model as the AWS/GitHub CLIs and is fine for a single-user local tool, but it does mean anyone who can read those files as your user can read the secret; if you sync `settings.json`, prefer the CLI/`app.json` route to keep the secret off the sync. The loopback auth server binds `127.0.0.1` only (never reachable off-box), uses the OAuth `state` parameter as a CSRF guard, and HTML-escapes anything the callback pages echo back. There's no PKCE — it isn't required for a confidential client (one with a secret), which is what this is.

### Known limitations (personal MVP, not polished)

- **No comment-syntax awareness.** Any `KEY-123`-shaped text triggers hover, whether or not it's actually inside a comment — this is a deliberate trade for simplicity (no per-language comment-marker tables, works identically in every file type), but it means things like version strings or other dash-separated identifiers that happen to match the shape (`AB-123`) can trigger a hover too.
- **Short cache TTL (5 min), no manual invalidation.** A ticket's status/title is cached for a few minutes, then re-fetched on next hover. If you need to see a status change sooner, restart the dev extension.
- **No retry/backoff** on transient network failures — a failed lookup shows the error in the hover tooltip and is *not* cached, so hovering again retries immediately. Every request times out after 10s rather than hanging.
- **Single Jira site.** If your Atlassian account has access to more than one Jira site, the sign-in flow shows a browser page to pick one at setup time — no per-workspace or multi-site support beyond that.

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
