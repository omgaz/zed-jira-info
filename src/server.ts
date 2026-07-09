import {
  createConnection,
  ProposedFeatures,
  TextDocuments,
  TextDocumentSyncKind,
  InitializeParams,
  InitializeResult,
  Hover,
  HoverParams,
  MarkupKind,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { fetchIssue } from "./jira-client";

// Matches Jira issue keys prefixed with `#`, e.g. `#AP-123`, `#FED-898`,
// `#JORE-5377` — one leading letter, more letters/digits, a dash, digits.
// The `#` is required and is how we tell "this is a ticket reference" from
// "this happens to look like one", without needing to know what counts as
// a comment in whatever language the file is written in. Capture group 1
// is the key itself, without the `#`.
const TICKET_PATTERN = /#([A-Z][A-Z0-9]+-\d+)\b/g;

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

// Hover is pull-based: Zed asks "what's at this position?" on demand, so
// there's no background scanning of the whole document — just look at the
// single line under the cursor.
//
// No settings.json config to pull here anymore — auth lives in
// ~/.config/zed-jira-info/ (see token-store.ts), written by `npm run auth`
// and read directly by jira-client.ts.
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
    const start = match.index + 1; // skip the leading `#`
    const end = start + key.length;

    if (character < start || character > end) {
      continue;
    }

    const result = await fetchIssue(key);

    if ("error" in result) {
      return {
        contents: {
          kind: MarkupKind.Markdown,
          value: `**${key}**\n\n_${result.error}_`,
        },
        range: {
          start: { line: lineNumber, character: start },
          end: { line: lineNumber, character: end },
        },
      };
    }

    return {
      contents: {
        kind: MarkupKind.Markdown,
        value: `**[${result.key}](${result.url})** — ${result.title}\n\nStatus: **${result.status}**`,
      },
      range: {
        start: { line: lineNumber, character: start },
        end: { line: lineNumber, character: end },
      },
    };
  }

  return null;
});

documents.listen(connection);
connection.listen();
