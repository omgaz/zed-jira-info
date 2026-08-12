#!/usr/bin/env node
import * as crypto from "crypto";
import * as http from "http";
import { spawn } from "child_process";
import * as readline from "node:readline/promises";
import {
  AppCredentials,
  appFilePath,
  readAppCredentials,
  tokensFilePath,
  writeAppCredentials,
  writeTokens,
} from "./token-store";
import {
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  fetchAccessibleResources,
  redirectUri,
  CALLBACK_PORTS,
} from "./oauth";

// The CLI fallback always uses the first registered callback port. Unlike the
// in-process auth server it doesn't try the second port — if 47823 is busy the
// user is told, which is fine for a one-off manual command.
const REDIRECT_URI = redirectUri(CALLBACK_PORTS[0]);

// Run by hand (`npm run auth`), never launched by Zed/the LSP process. Zed
// manages the language server's lifecycle and stdio, which makes it a bad
// place to also be prompting for interactive terminal input — so this is a
// deliberately separate, one-off script. It writes to the same
// ~/.config/zed-jira-info/ files the LSP server reads from, and that's the
// entire handoff between the two.
async function main(): Promise<void> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const creds = await getOrPromptAppCredentials(rl);

    const state = crypto.randomBytes(16).toString("hex");
    const authorizeUrl = buildAuthorizeUrl(creds.clientId, state, REDIRECT_URI);

    // Start listening before printing the URL, so the redirect always has
    // somewhere to land.
    const callback = waitForCallback(state);

    console.log("\nOpen this URL, log in, and click Accept:\n");
    console.log(`  ${authorizeUrl}\n`);
    tryOpenBrowser(authorizeUrl);

    console.log(
      "Waiting for the redirect back to localhost — this happens" +
        " automatically once you click Accept, nothing else to do here.",
    );
    const code = await callback;

    console.log("\nGot the code. Exchanging for tokens...");
    const tokenResponse = await exchangeCodeForTokens(creds, code, REDIRECT_URI);
    if (!tokenResponse.refresh_token) {
      throw new Error(
        "Atlassian didn't return a refresh_token — check that offline_access is in the scopes for this app.",
      );
    }

    console.log("Resolving your Jira site (accessible-resources)...");
    const resources = await fetchAccessibleResources(
      tokenResponse.access_token,
    );
    const jiraSites = resources.filter((r) =>
      r.scopes.some((s) => s.includes("jira")),
    );
    if (jiraSites.length === 0) {
      throw new Error(
        "accessible-resources returned no Jira sites for this token — did you grant access to a site during consent?",
      );
    }

    const site =
      jiraSites.length === 1
        ? jiraSites[0]
        : await pickSite(rl, jiraSites);

    writeTokens({
      accessToken: tokenResponse.access_token,
      refreshToken: tokenResponse.refresh_token,
      expiresAt: Date.now() + tokenResponse.expires_in * 1000,
      cloudId: site.id,
      siteUrl: site.url,
    });

    console.log(`\nDone. Tokens saved to ${tokensFilePath()}.`);
    console.log(`Site: ${site.url} (cloudId ${site.id})`);
    console.log(
      "\nReload the dev extension in Zed (or restart it) and hover a #TICKET-123 reference.",
    );
  } finally {
    rl.close();
  }
}

async function getOrPromptAppCredentials(
  rl: readline.Interface,
): Promise<AppCredentials> {
  const existing = readAppCredentials();
  if (existing) {
    return existing;
  }

  console.log(
    `No app credentials found at ${appFilePath()}.\n` +
      "Paste the Client ID and Secret from your OAuth 2.0 (3LO) app in the" +
      " Atlassian developer console (Settings page) — see README for the" +
      " registration steps if you haven't created the app yet.\n",
  );
  const clientId = (await rl.question("Client ID: ")).trim();
  const clientSecret = (await rl.question("Client Secret: ")).trim();
  if (!clientId || !clientSecret) {
    throw new Error("Client ID and Secret are both required.");
  }

  const creds: AppCredentials = { clientId, clientSecret };
  writeAppCredentials(creds);
  console.log(`Saved to ${appFilePath()} (not the repo).\n`);
  return creds;
}

async function pickSite(
  rl: readline.Interface,
  sites: { id: string; name: string; url: string }[],
): Promise<{ id: string; name: string; url: string }> {
  console.log("\nMultiple sites are accessible with this grant:");
  sites.forEach((s, i) => console.log(`  ${i + 1}. ${s.name} — ${s.url}`));
  const answer = await rl.question(
    `Which one does this extension hover against? [1-${sites.length}]: `,
  );
  const index = Number.parseInt(answer.trim(), 10) - 1;
  if (Number.isNaN(index) || !sites[index]) {
    throw new Error("Not a valid choice — run `npm run auth` again.");
  }
  return sites[index];
}

const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;

// Starts a real HTTP server on the REDIRECT_URI's host/port and resolves
// with the `code` once Atlassian's redirect lands on it — no copy-paste
// required. Rejects (and tears the server down) on timeout, a listen
// failure (e.g. port already in use), or an `error=` param from Atlassian
// (user declined consent, etc).
//
// State check: per Atlassian's OAuth 2.0 (3LO) docs, `state` is a CSRF guard
// — it's an opaque value we generated and sent in the authorize request, and
// Atlassian echoes it back unchanged on the redirect. A request that doesn't
// echo the exact value back isn't a legitimate Atlassian redirect for this
// flow (could be a stray browser request, a stale tab, or something else
// entirely), so it's rejected and ignored rather than treated as auth
// completing — but the server keeps listening in case the real redirect is
// still on its way.
function waitForCallback(expectedState: string): Promise<string> {
  const target = new URL(REDIRECT_URI);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close();
      reject(
        new Error(
          `Timed out waiting for the Atlassian redirect (${CALLBACK_TIMEOUT_MS / 1000}s)` +
            " — run `npm run auth` again.",
        ),
      );
    }, CALLBACK_TIMEOUT_MS);

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", REDIRECT_URI);
      if (url.pathname !== target.pathname) {
        res.writeHead(404).end();
        return;
      }

      const returnedState = url.searchParams.get("state");
      if (returnedState !== expectedState) {
        res
          .writeHead(400, { "Content-Type": "text/html" })
          .end(
            htmlPage(
              "That's not the redirect I was expecting",
              "The state parameter on this request didn't match — ignoring" +
                " it. Still waiting, in case the real redirect is on its way.",
            ),
          );
        return;
      }

      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      if (error || !code) {
        const message =
          url.searchParams.get("error_description") ||
          error ||
          "Atlassian's redirect didn't include a code.";
        res
          .writeHead(200, { "Content-Type": "text/html" })
          .end(htmlPage("Auth failed", message));
        clearTimeout(timer);
        server.close();
        reject(new Error(`Atlassian returned an error: ${message}`));
        return;
      }

      res
        .writeHead(200, { "Content-Type": "text/html" })
        .end(
          htmlPage(
            "You're all set",
            "You can close this tab and go back to the terminal.",
          ),
        );
      clearTimeout(timer);
      server.close();
      resolve(code);
    });

    server.on("error", (err) => {
      clearTimeout(timer);
      reject(
        new Error(
          `Couldn't start the local callback server on ${target.host}:` +
            ` ${(err as Error).message} — is something else using that port?`,
        ),
      );
    });

    server.listen(Number(target.port), target.hostname);
  });
}

// The `body` shown on the callback page can carry an Atlassian-supplied
// `error_description`, i.e. a value we don't fully control, so escape both
// fields before interpolating — otherwise the local page is a reflected-XSS
// sink. Cheap insurance even though it's only ever served to localhost.
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function htmlPage(title: string, body: string): string {
  const safeTitle = escapeHtml(title);
  const safeBody = escapeHtml(body);
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>${safeTitle}</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; text-align: center;">
<h1>${safeTitle}</h1>
<p>${safeBody}</p>
</body>
</html>`;
}

function tryOpenBrowser(url: string): void {
  // `start` is a cmd.exe builtin, not an executable, so on Windows it has to
  // be invoked via `cmd /c` (the empty "" is `start`'s title argument, so a
  // quoted URL isn't mistaken for the window title). macOS/Linux spawn the
  // opener directly.
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    spawn(command, args, { stdio: "ignore", detached: true }).unref();
  } catch {
    // Best-effort only — the URL is printed above regardless, so a failure
    // here (e.g. headless box with no xdg-open) just means one extra
    // manual copy-paste, not a broken flow.
  }
}

main().catch((error) => {
  console.error(`\nAuth failed: ${(error as Error).message}`);
  process.exitCode = 1;
});
