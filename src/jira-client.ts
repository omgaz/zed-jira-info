import { getAdditionalFields, getAppCredentials, getFieldsToQuery } from "./config";
import { HttpError, requestJson } from "./http";
import { refreshAccessToken } from "./oauth";
import { readTokens, writeTokens } from "./token-store";

/// One rendered field for the hover to show below the title, e.g.
/// `{ id: "status", label: "Status", value: "In Progress" }`. `id` is the
/// raw Jira field id (useful if a caller wants to key off it), `label` and
/// `value` are already display-ready strings.
export type JiraField = {
  id: string;
  label: string;
  value: string;
  /// True when Jira's response never included this field's key at all —
  /// distinct from a present-but-`null` value. Almost always means the id in
  /// `additionalFields` is wrong (typo, wrong case, or not a field this
  /// issue's project/screen actually has). The view renders this differently
  /// from a genuinely empty field so a typo doesn't silently look like "no
  /// assignee" forever.
  missing?: boolean;
};

export type JiraIssueSummary = {
  key: string;
  title: string;
  url: string;
  /// The configured `additionalFields`, in the order they were configured —
  /// `summary` is deliberately excluded here since it's already the title.
  fields: JiraField[];
};

/// `notFound` marks a stable "this issue doesn't exist / you can't see it"
/// answer, which is safe to cache; every other error is treated as transient.
/// `needsAuth` marks an answer the user can fix by (re-)signing in — the hover
/// turns these into a "Connect to Jira" link rather than a bare message.
export type JiraError = { error: string; notFound?: boolean; needsAuth?: boolean };

export type JiraFetchResult = JiraIssueSummary | JiraError;

/// The Jira issue response's `fields` object, keyed by whatever field ids we
/// asked for. Values are genuinely untyped from here — Jira returns plain
/// strings, `{name}`/`{displayName}` objects, arrays, ADF rich text, dates,
/// or arbitrary shapes for custom fields — see `formatFieldValue`.
type JiraIssueResponse = {
  fields?: Record<string, unknown>;
  names: Record<string, string>;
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
            "Jira rejected the request — your token may be revoked or expired," +
            " or the app is missing the read:jira-work scope.",
          needsAuth: true,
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
  const fieldsToQuery = getFieldsToQuery();
  const url =
    `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3/issue/` +
    `${encodeURIComponent(key)}?fields=${fieldsToQuery.map(encodeURIComponent).join(",")}&expand=names`;

  const json = await requestJson<JiraIssueResponse>(url, {
    bearerToken: accessToken,
  });

  const rawFields = json.fields ?? {};
  const title =
    typeof rawFields.summary === "string" && rawFields.summary.length > 0
      ? rawFields.summary
      : "(no summary)";

  // additionalFields drives both what we asked Jira for AND the render
  // order below the title — summary is excluded here since it's the title.
  //
  // Jira doesn't error on an unrecognized field id in `?fields=` — it just
  // omits that key from the response, same as it would for a field you
  // don't have permission to see. `id in rawFields` is how we tell that
  // apart from a field that legitimately came back `null` (e.g. an unset
  // `duedate`): a present-but-null key means "empty", a missing key means
  // "Jira never gave us this field at all". #AP-123
  const fields: JiraField[] = getAdditionalFields().map((id) => {
    console.debug(`fetchIssue(${key}): field ${id}`, json);
    if (!(id in rawFields)) {
      return {
        id,
        label: json.names[id] ?? fieldLabel(id),
        value: `not returned by Jira — check "${id}" is a valid field id`,
        missing: true,
      };
    }
    return { id, label: json.names[id] ?? fieldLabel(id), value: formatFieldValue(rawFields[id]) };
  });

  return {
    key,
    title,
    url: `${siteUrl.replace(/\/+$/, "")}/browse/${key}`,
    fields,
  };
}


// Turns a Jira field id into a display label without any per-field lookup - note: should not be called as we use `expand=names` to get the field label from Jira, but this is a fallback for unknown fields. Examples:
function fieldLabel(id: string): string {
  const spaced = id
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2");

  return spaced
    .split(" ")
    .filter((word) => word.length > 0)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");
}

// Jira's own date/datetime shapes, not a specific field: date-only fields
// (`duedate`) come back as `2024-01-15`; datetime fields (`created`,
// `updated`, `resolutiondate`, and datetime-typed custom fields) come back
// as `2024-01-15T10:30:00.000+1000`. Matching the *shape* rather than the
// field id means this still isn't a per-field lookup table — any field,
// including a custom one, renders as a date if Jira sends it as one.
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

// `13 Jul 2026` for date-only fields, `13 Jul 2026, 10:17` (24hr) for
// datetime fields — en-GB gives that day/short-month/year order and 24hr
// clock without pulling in a date-formatting library. Returns null for
// anything that isn't one of Jira's two ISO shapes, so the caller can fall
// back to showing the raw string.
function formatIfIsoDate(value: string): string | null {
  const isDateOnly = ISO_DATE_RE.test(value);
  const isDateTime = !isDateOnly && ISO_DATETIME_RE.test(value);
  if (!isDateOnly && !isDateTime) {
    return null;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const datePart = date.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
  if (isDateOnly) {
    return datePart;
  }
  const timePart = date.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  });
  return `${datePart}, ${timePart}`;
}

// Best-effort, shape-agnostic rendering of a Jira field value. No per-field
// special-casing (e.g. nothing that says "if this is `status`, read
// `.name`") — just generic heuristics for the handful of shapes Jira
// actually returns, so a field added to `additionalFields` tomorrow renders
// without a code change:
//   - missing/null            -> "—"
//   - ISO date/datetime string -> formatted as a date (see formatIfIsoDate)
//   - string/number/boolean   -> as-is
//   - array                   -> each element formatted, joined with ", "
//   - object w/ displayName   -> that (Jira user objects: assignee, reporter)
//   - object w/ name          -> that (status, priority, issuetype, ...)
//   - anything else (ADF rich text, unknown shapes) -> raw JSON, so it's at
//     least visible rather than "[object Object]"
function formatFieldValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "—";
  }
  if (typeof value === "string") {
    if (value.length === 0) {
      return "—";
    }
    return formatIfIsoDate(value) ?? value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return "—";
    }
    return value.map(formatFieldValue).join(", ");
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.displayName === "string") {
      return obj.displayName;
    }
    if (typeof obj.name === "string") {
      return obj.name;
    }
    if (typeof obj.value === "string") {
      return obj.value;
    }
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

// --- Auth / token management ------------------------------------------------

type AccessContext = { accessToken: string; cloudId: string; siteUrl: string };

const EXPIRY_BUFFER_MS = 60_000;

const NOT_AUTHED_ERROR = "Not signed in to Jira.";

// Shared shape for the "you need to (re-)auth" answers, so the hover can spot
// them via `needsAuth` and render the Connect link.
function notAuthed(error: string = NOT_AUTHED_ERROR): JiraError {
  return { error, needsAuth: true };
}

// A single shared refresh promise. Without this, two hovers that both see an
// expired token would each fire a refresh; because Atlassian rotates refresh
// tokens, the second call would present a token the first had just
// invalidated, failing with invalid_grant and forcing a full re-auth. Serial
// -izing means concurrent callers await the same refresh instead of racing.
let refreshInFlight: Promise<AccessContext | JiraError> | null = null;

async function getValidAccessToken(): Promise<AccessContext | JiraError> {
  const tokens = readTokens();
  if (!tokens) {
    return notAuthed();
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
    return notAuthed();
  }

  const creds = getAppCredentials();
  if (!creds) {
    // Tokens exist but credentials don't — e.g. app.json was written by the
    // CLI then the settings.json creds were removed. Point the user at auth.
    return notAuthed();
  }

  try {
    const refreshed = await refreshAccessToken(creds, tokens.refreshToken);
    if (!refreshed.refresh_token) {
      // Atlassian always returns a new refresh_token on rotation; if it's
      // missing something's off — fail loudly rather than silently reusing
      // a token that's about to be invalidated.
      return notAuthed(
        "Token refresh didn't return a new refresh token — please sign in again.",
      );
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
    return notAuthed(
      `Couldn't refresh Jira access token (${message}) — please sign in again.`,
    );
  }
}
