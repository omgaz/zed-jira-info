import { Hover, MarkupKind, Range } from "vscode-languageserver/node";
import { JiraField, JiraIssueSummary } from "./jira-client";

// The only place in this codebase that writes markdown syntax (`**`, `_`,
// `[]()`, `- `). server.ts and jira-client.ts build plain data — an issue
// summary, an error message — and hand it to one of the two exports below.
// That keeps template-literal markdown out of the request/response logic and
// gives the hover a single, consistent look whether it's showing an issue or
// an error.

// A block is one visual chunk of the hover. Blocks are rendered independently
// and joined with a blank line, so each one is free to be a heading, a list,
// a link, whatever — callers describe *what* they want shown, not how.
type Block =
  | { kind: "bold"; text: string }
  | { kind: "italic"; text: string }
  | { kind: "link"; text: string; url: string }
  | { kind: "fields"; fields: JiraField[] };

function renderBlock(block: Block): string {
  switch (block.kind) {
    case "bold":
      return `**${block.text}**`;
    case "italic":
      return `_${block.text}_`;
    case "link":
      return `[${block.text}](${block.url})`;
    case "fields":
      return block.fields
        .map((f) =>
          f.missing ? `**${f.label}:** _${f.value}_` : `**${f.label}:** ${f.value}`,
        )
        .join("\n\n");
  }
}

function toHover(blocks: Block[], range: Range): Hover {
  return {
    contents: {
      kind: MarkupKind.Markdown,
      value: blocks.map(renderBlock).join("\n\n"),
    },
    range,
  };
}

// Jira titles can run long; wrap at word boundaries around 40 chars so the
// hover doesn't render one unbroken line wider than the editor. Examples:
// AP-123 AP-2211 AP-2245 AP-2262 AP-2302.
function wrapTitle(title: string): string {
  const chunks = title.match(/.{1,40}(?:\s|$)/g) || [title];
  return chunks.map((chunk) => chunk.trim()).join("\n");
}

// The success hover: title (linked to the issue) plus whatever
// `additionalFields` were configured, one per line. Fields are omitted
// entirely (no empty heading) when none are configured.
export function issueHover(issue: JiraIssueSummary, range: Range): Hover {
  const blocks: Block[] = [
    { kind: "link", text: wrapTitle(issue.title), url: issue.url },
  ];
  if (issue.fields.length > 0) {
    blocks.push({ kind: "fields", fields: issue.fields });
  }
  return toHover(blocks, range);
}

// Auth state for an error hover — omit entirely for errors that aren't
// auth-fixable, pass a URL when the loopback auth server is up (renders a
// one-click Connect link), or pass `null` when it couldn't bind either port
// (renders a fallback pointing at the CLI instead).
export type AuthHint = { url: string | null };

// The error hover: the ticket key, the error message, and an optional auth
// affordance. `auth` should only be passed when the underlying error carries
// `needsAuth: true` — see jira-client.ts's `JiraError`.
export function errorHover(
  key: string,
  message: string,
  range: Range,
  auth?: AuthHint,
): Hover {
  const blocks: Block[] = [
    { kind: "bold", text: key },
    { kind: "italic", text: message },
  ];
  if (auth?.url) {
    blocks.push({ kind: "link", text: "Connect to Jira", url: auth.url });
  } else if (auth) {
    blocks.push({
      kind: "italic",
      text:
        "Auth server couldn't start (ports 47823/47824 busy)." +
        " Free a port and reload, or run `npm run auth`.",
    });
  }
  return toHover(blocks, range);
}
