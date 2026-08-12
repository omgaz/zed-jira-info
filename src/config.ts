import { AppCredentials, readAppCredentials } from "./token-store";

// Credential resolution has two sources, checked in this order:
//
//   1. Zed settings.json — the primary, self-service path. The Rust extension
//      forwards `lsp.jira-info.settings` to the server (see
//      language_server_workspace_configuration), and server.ts pushes the
//      clientId/clientSecret from it in here on startup and on change. This is
//      what lets the hover "Connect to Jira" link work with no terminal step.
//
//   2. ~/.config/zed-jira-info/app.json — the CLI fallback, written by
//      `npm run auth`. Only consulted when settings.json didn't provide a
//      complete pair, so a headless setup still works.
//
// Keeping the two behind one getter means jira-client.ts (token refresh) and
// auth-server.ts (the OAuth dance) never have to care which source won.

let settingsCreds: AppCredentials | null = null;

// Called by server.ts with the raw `jira-info` settings object from Zed. Only
// a complete, non-empty id+secret pair counts; anything partial is treated as
// "not set" so we fall through to app.json rather than sending blank creds to
// Atlassian.
export function setSettingsCredentials(raw: unknown): void {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const clientId = typeof obj.clientId === "string" ? obj.clientId.trim() : "";
  const clientSecret =
    typeof obj.clientSecret === "string" ? obj.clientSecret.trim() : "";
  settingsCreds = clientId && clientSecret ? { clientId, clientSecret } : null;
  additionalFields = parseAdditionalFields(obj.additionalFields);
}

export function getAppCredentials(): AppCredentials | null {
  if (settingsCreds) {
    return settingsCreds;
  }
  return readAppCredentials();
}

// --- Hover fields -----------------------------------------------------------
//
// `summary` is the hover's title/link text and is always fetched — it isn't
// configurable and isn't part of `additionalFields`. Everything else the
// hover shows (status, assignee, priority, a custom field, ...) is opt-in via
// `settings.additionalFields`, so people who just want the title can drop the
// list to `[]` and people who want more just add Jira field ids.
const MANDATORY_FIELD = "summary";
const DEFAULT_ADDITIONAL_FIELDS = ["status"];

let additionalFields: string[] = DEFAULT_ADDITIONAL_FIELDS;

// Only a non-empty array of strings counts as an override; anything else
// (missing, wrong type, garbage entries) falls back to the default rather
// than silently querying zero extra fields because of a typo in settings.json.
function parseAdditionalFields(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return DEFAULT_ADDITIONAL_FIELDS;
  }
  const fields = raw
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return fields.length > 0 ? fields : DEFAULT_ADDITIONAL_FIELDS;
}

// The full field list to request from Jira: `summary` first (guaranteed,
// can't be removed), then the configured extras, deduped so listing
// "summary" in additionalFields doesn't double up the query string.
export function getFieldsToQuery(): string[] {
  const extras = additionalFields.filter((field) => field !== MANDATORY_FIELD);
  return [MANDATORY_FIELD, ...extras];
}

// The extras only (no `summary`) — this is what the hover view maps over to
// render the field list below the title, since summary is already used as
// the title/link and shouldn't also show up as a field row.
export function getAdditionalFields(): string[] {
  return additionalFields.filter((field) => field !== MANDATORY_FIELD);
}
