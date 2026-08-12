import { AppCredentials } from "./token-store";
import { requestJson } from "./http";

// See https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/
// for all of the below — this file is a thin wrapper around exactly the
// calls that page documents, nothing more.

export const AUTHORIZE_URL = "https://auth.atlassian.com/authorize";
const TOKEN_URL = "https://auth.atlassian.com/oauth/token";
const ACCESSIBLE_RESOURCES_URL =
  "https://api.atlassian.com/oauth/token/accessible-resources";

// The loopback server (auth-server.ts inside the LSP process, or auth-cli.ts
// for the CLI fallback) listens on one of these ports to catch the redirect
// automatically. BOTH must be registered, byte-for-byte, as callback URLs in
// the developer console — Atlassian checks redirect_uri against that list on
// both the authorize call and the token exchange. We try them in order and
// use whichever is free, so a busy port doesn't break auth without any user
// config. The host and path are fixed; only the port varies.
//
//   http://localhost:47823/callback
//   http://localhost:47824/callback
export const CALLBACK_PORTS = [47823, 47824] as const;
const CALLBACK_PATH = "/callback";

// Builds the redirect_uri for a given bound port. The value passed to
// buildAuthorizeUrl and exchangeCodeForTokens MUST be identical (same port),
// or Atlassian rejects the token exchange with redirect_uri_mismatch.
export function redirectUri(port: number): string {
  return `http://localhost:${port}${CALLBACK_PATH}`;
}

// The path Atlassian redirects back to, so the loopback server can route it.
export const CALLBACK_PATHNAME = CALLBACK_PATH;

// read:jira-work — the classic scope covering GET /rest/api/3/issue/{key}.
// A granular scope (read:issue-details:jira) looks like the more precise
// choice and shows up fine in the granted token's scope list, but Atlassian
// rejects the actual issue-read call with it ("scope does not match") —
// Atlassian's own docs say to prefer classic scopes and only reach for
// granular ones when there's no classic equivalent, and this endpoint is
// exactly that case. offline_access is required to get a refresh token at
// all; without it you'd only get a ~1hr access token and have to redo the
// full consent flow every hour.
export const SCOPES = "read:jira-work offline_access";

export type TokenResponse = {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope: string;
};

export type AccessibleResource = {
  id: string;
  name: string;
  url: string;
  scopes: string[];
};

export function buildAuthorizeUrl(
  clientId: string,
  state: string,
  redirectUriValue: string,
): string {
  const params = new URLSearchParams({
    audience: "api.atlassian.com",
    client_id: clientId,
    scope: SCOPES,
    redirect_uri: redirectUriValue,
    state,
    response_type: "code",
    prompt: "consent",
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
}

export function exchangeCodeForTokens(
  creds: AppCredentials,
  code: string,
  redirectUriValue: string,
): Promise<TokenResponse> {
  return requestJson<TokenResponse>(TOKEN_URL, {
    method: "POST",
    json: {
      grant_type: "authorization_code",
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      code,
      redirect_uri: redirectUriValue,
    },
  });
}

// Rotating refresh tokens: every call here invalidates the refreshToken
// passed in and returns a new one. The caller (jira-client.ts) MUST persist
// the new refresh_token from the response, or the next refresh will fail
// with invalid_grant and force a full re-auth via `npm run auth`.
export function refreshAccessToken(
  creds: AppCredentials,
  refreshToken: string,
): Promise<TokenResponse> {
  return requestJson<TokenResponse>(TOKEN_URL, {
    method: "POST",
    json: {
      grant_type: "refresh_token",
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      refresh_token: refreshToken,
    },
  });
}

export function fetchAccessibleResources(
  accessToken: string,
): Promise<AccessibleResource[]> {
  return requestJson<AccessibleResource[]>(ACCESSIBLE_RESOURCES_URL, {
    bearerToken: accessToken,
  });
}
