import {
  createConnection,
  ProposedFeatures,
  TextDocuments,
  TextDocumentSyncKind,
  InitializeParams,
  InitializeResult,
  Hover,
  HoverParams,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { fetchIssue, clearCache } from "./jira-client";
import { setSettingsCredentials } from "./config";
import { startAuthServer, getAuthUrl } from "./auth-server";
import { issueHover, errorHover } from "./hover-view";

// Matches Jira issue keys, e.g. `AP-123`, `FED-898`, `HER-3456` — one
// leading letter, more letters/digits, a dash, digits. Capture group 1 is
// the key itself.
const TICKET_PATTERN = /\b([A-Z][A-Z0-9]+-\d+)\b/g;

// Long-lived Node process, spawned by Zed over stdio (see the Rust
// extension's `language_server_command`).
const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

connection.onInitialize((_params: InitializeParams): InitializeResult => {
  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      hoverProvider: true,
    },
  };
});

// Once the client is ready we can (a) pull the OAuth app credentials out of
// Zed's settings.json (forwarded by the Rust extension under "jira-info"), and
// (b) stand up the loopback auth server so the hover's "Connect to Jira" link
// has somewhere to point. Both are best-effort — a failure here just means the
// hover falls back to instructing the CLI, it doesn't break lookups.
connection.onInitialized(async () => {
  await refreshSettingsCredentials();
  try {
    await startAuthServer();
  } catch (error) {
    connection.console.error(
      `Failed to start auth server: ${(error as Error).message}`,
    );
  }
});

// Settings can change at runtime (user edits settings.json); re-read so a
// freshly-pasted Client ID/Secret is picked up without restarting Zed.
connection.onDidChangeConfiguration(async () => {
  await refreshSettingsCredentials();
});

async function refreshSettingsCredentials(): Promise<void> {
  try {
    const settings = await connection.workspace.getConfiguration("jira-info");
    setSettingsCredentials(settings);
    // additionalFields may have just changed, and cache entries don't track
    // which fields they were fetched with — drop everything so the next
    // hover re-fetches with whatever's configured now, rather than serving
    // a cached issue that's missing a field the user just added.
    clearCache();
  } catch (error) {
    connection.console.error(
      `Couldn't read jira-info settings: ${(error as Error).message}`,
    );
  }
}

// Hover is pull-based: Zed asks "what's at this position?" on demand, so
// there's no background scanning of the whole document — just look at the
// single line under the cursor.
//
// Auth state is read by jira-client.ts: OAuth tokens live in
// ~/.config/zed-jira-info/tokens.json, and the app credentials come from Zed
// settings (pushed in via config.ts on initialize) or app.json. When a lookup
// needs sign-in, the result carries `needsAuth` and we append a Connect link.
connection.onHover(async (params: HoverParams): Promise<Hover | null> => {
  const document = documents.get(params.textDocument.uri);
  if (!document) {
    return null;
  }

  const lastLine = Math.max(document.lineCount - 1, 0);
  const lineNumber = Math.min(params.position.line, lastLine);
  const line = document.getText({
    start: { line: lineNumber, character: 0 },
    end: { line: lineNumber + 1, character: 0 },
  });

  const character = params.position.character;

  TICKET_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TICKET_PATTERN.exec(line)) !== null) {
    const key = match[1];
    const start = match.index;
    const end = start + key.length;

    if (character < start || character > end) {
      continue;
    }

    const result = await fetchIssue(key);
    const range = {
      start: { line: lineNumber, character: start },
      end: { line: lineNumber, character: end },
    };

    if ("error" in result) {
      // For auth-fixable errors, errorHover renders a one-click Connect link
      // pointing at the loopback auth server (Zed renders markdown links in
      // hovers, so this opens the OAuth flow in the browser — no
      // `npm run auth`). If the server never bound a port, it falls back to
      // naming the CLI instead.
      const auth = result.needsAuth ? { url: getAuthUrl() } : undefined;
      return errorHover(key, result.error, range, auth);
    }

    return issueHover(result, range);
  }

  return null;
});

documents.listen(connection);
connection.listen();
