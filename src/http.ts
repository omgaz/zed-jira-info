// Every network call in this extension is a JSON request to an Atlassian
// HTTPS endpoint, so they all share the same three needs: a timeout (so a
// hung socket can't wedge a hover or the auth flow forever), status-aware
// error handling, and typed JSON parsing. This module is that one place —
// oauth.ts and jira-client.ts both go through it rather than each
// re-implementing the raw `https` request/collect-body/parse dance.
//
// Node's global `fetch` (stable since Node 18, which is our floor) covers
// all of it far more compactly than the `https` module did.

/// Thrown when a request completes but the server returned a non-2xx status.
/// Carrying the numeric `status` lets callers branch on it (404 vs 401/403)
/// instead of string-matching an error message.
export class HttpError extends Error {
  constructor(
    readonly status: number,
    /// The response body, truncated — handy in logs/messages, never parsed.
    readonly body: string,
  ) {
    super(`HTTP ${status}: ${body.slice(0, 300)}`);
    this.name = "HttpError";
  }
}

const DEFAULT_TIMEOUT_MS = 10_000;

type RequestOptions = {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  /// Serialized to JSON and sent as the body. Sets Content-Type for you.
  json?: unknown;
  bearerToken?: string;
  timeoutMs?: number;
};

/// Makes a JSON request and returns the parsed body typed as `T`.
///
/// Throws `HttpError` on a non-2xx response, a `TimeoutError` (from
/// `AbortSignal.timeout`) if it runs past the deadline, or a plain `Error`
/// if the body isn't valid JSON. Callers are expected to translate these
/// into user-facing messages.
export async function requestJson<T>(
  url: string,
  options: RequestOptions = {},
): Promise<T> {
  const { method = "GET", headers = {}, json, bearerToken, timeoutMs } = options;

  const finalHeaders: Record<string, string> = {
    Accept: "application/json",
    ...headers,
  };
  if (bearerToken) {
    finalHeaders.Authorization = `Bearer ${bearerToken}`;
  }
  if (json !== undefined) {
    finalHeaders["Content-Type"] = "application/json";
  }

  const response = await fetch(url, {
    method,
    headers: finalHeaders,
    body: json !== undefined ? JSON.stringify(json) : undefined,
    signal: AbortSignal.timeout(timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new HttpError(response.status, text);
  }

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Couldn't parse JSON response from ${url}`);
  }
}
