import { readAppCredentials, readTokens, writeTokens } from "./token-store";
import { refreshAccessToken } from "./oauth";
import { HttpError, requestJson } from "./http";

export type JiraIssueSummary = {
  key: string;
  title: string;
  status: string;
  url: string;
};

/// `notFound` marks a stable "this issue doesn't exist / you can't see it"
/// answer, which is safe to cache; every other error is treated as transient.
export type JiraError = { error: string; notFound?: boolean };

export type JiraFetchResult = JiraIssueSummary | JiraError;

/// The slice of the Jira issue response we actually read. We request only
/// `fields=summary,status`, so this is the whole relevant shape — everything
/// is optional because a field can be absent or null on odd issues.
type JiraIssueResponse = {
  fields?: {
    summary?: string | null;
    status?: { name?: string | null } | null;
  };
};

// Cache the in-flight Promise, not the resolved value. Two reasons:
//   1. De-duplication — rapid hovers over the same `#KEY-123` share one API
//      call instead of firing N identical requests before the first lands.
//   2. Simplicity — one code path whether the request is pending or done.
// Successful lookups and "not found" answers are kept for CACHE_TTL_MS;
// transient errors are evicted immediately so the next hover retries.
type CacheEntry = { result: Promise<JiraFetchResult>; expiresAt: number };
const cache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 5 * 60_000;

export function clearCache(): void {
  cache.clear();
}

export async function fetchIssue(key: string): Promise<JiraFetchResult> {
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.result;
  }

  const entry: CacheEntry = {
    result: loadIssue(key),
    expiresAt: now + CACHE_TTL_MS,
  };
  cache.set(key, entry);

  const result = await entry.result;
  // Don't let a transient failure (network blip, refreshed-mid-flight auth)
  // stick around for the full TTL. Guard against evicting a newer entry that
  // may have replaced ours in the meantime.
  const isTransientError = "error" in result && !result.notFound;
  if (isTransientError && cache.get(key) === entry) {
    cache.delete(key);
  }

  return result;
}

async function loadIssue(key: string): Promise<JiraFetchResult> {
  const auth = await getValidAccessToken();
  if ("error" in auth) {
    return auth;
  }

  try {
    return await requestIssue(key, auth.accessToken, auth.cloudId, auth.siteUrl);
  } catch (error) {
    if (error instanceof HttpError) {
      if (error.status === 404) {
        return {
          error: `${key} not found (or you don't have permission to view it).`,
          notFound: true,
        };
      }
      if (error.status === 401 || error.status === 403) {
        return {
          error:
            "Jira rejected the request — token may be revoked, or the app is" +
            " missing the read:jira-work scope. Try `npm run auth` again.",
        };
      }
      return { error: `Jira API returned ${error.status}.` };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { error: message };
  }
}

async function requestIssue(
  key: string,
  accessToken: string,
  cloudId: string,
  siteUrl: string,
): Promise<JiraIssueSummary> {
  const url =
    `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3/issue/` +
    `${encodeURIComponent(key)}?fields=summary,status`;

  const json = await requestJson<JiraIssueResponse>(url, {
    bearerToken: accessToken,
  });

  return {
    key,
    title: json.fields?.summary ?? "(no summary)",
    status: json.fields?.status?.name ?? "Unknown",
    url: `${siteUrl.replace(/\/+$/, "")}/browse/${key}`,
  };
}

// --- Auth / token management ------------------------------------------------

type AccessContext = { accessToken: string; cloudId: string; siteUrl: string };

const EXPIRY_BUFFER_MS = 60_000;

const NOT_AUTHED_ERROR =
  "Not signed in to Jira — run `npm run auth` in the extension folder (see README).";

// A single shared refresh promise. Without this, two hovers that both see an
// expired token would each fire a refresh; because Atlassian rotates refresh
// tokens, the second call would present a token the first had just
// invalidated, failing with invalid_grant and forcing a full re-auth. Serial
// -izing means concurrent callers await the same refresh instead of racing.
let refreshInFlight: Promise<AccessContext | JiraError> | null = null;

async function getValidAccessToken(): Promise<AccessContext | JiraError> {
  const tokens = readTokens();
  if (!tokens) {
    return { error: NOT_AUTHED_ERROR };
  }

  // Refresh proactively once we're within the buffer of expiry, rather than
  // waiting for a 401 — avoids a doubled round-trip (fail, refresh, retry).
  if (Date.now() < tokens.expiresAt - EXPIRY_BUFFER_MS) {
    return {
      accessToken: tokens.accessToken,
      cloudId: tokens.cloudId,
      siteUrl: tokens.siteUrl,
    };
  }

  if (!refreshInFlight) {
    refreshInFlight = performRefresh().finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

async function performRefresh(): Promise<AccessContext | JiraError> {
  const tokens = readTokens();
  if (!tokens) {
    return { error: NOT_AUTHED_ERROR };
  }

  const creds = readAppCredentials();
  if (!creds) {
    // Shouldn't happen if tokens.json exists (auth-cli always writes both),
    // but guard anyway rather than throwing something cryptic.
    return { error: NOT_AUTHED_ERROR };
  }

  try {
    const refreshed = await refreshAccessToken(creds, tokens.refreshToken);
    if (!refreshed.refresh_token) {
      // Atlassian always returns a new refresh_token on rotation; if it's
      // missing something's off — fail loudly rather than silently reusing
      // a token that's about to be invalidated.
      return {
        error:
          "Token refresh didn't return a new refresh token — run `npm run auth` again.",
      };
    }

    const updated = {
      accessToken: refreshed.access_token,
      // Rotating refresh tokens: the old refreshToken is now invalid; this
      // new one MUST be saved or the next refresh will fail with
      // invalid_grant and force a full re-auth.
      refreshToken: refreshed.refresh_token,
      expiresAt: Date.now() + refreshed.expires_in * 1000,
      cloudId: tokens.cloudId,
      siteUrl: tokens.siteUrl,
    };
    writeTokens(updated);

    return {
      accessToken: updated.accessToken,
      cloudId: updated.cloudId,
      siteUrl: updated.siteUrl,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      error: `Couldn't refresh Jira access token (${message}) — run \`npm run auth\` again.`,
    };
  }
}
