import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// Everything OAuth-related lives outside the repo, in the same spirit as
// e.g. the AWS or GitHub CLI's ~/.config/<tool>/ convention: these are
// secrets that rotate (access tokens hourly, refresh tokens on every use),
// so settings.json (synced, committed, or just generally not meant for
// secrets) is the wrong place for them.
const CONFIG_DIR = path.join(os.homedir(), ".config", "zed-jira-info");
const APP_FILE = path.join(CONFIG_DIR, "app.json");
const TOKENS_FILE = path.join(CONFIG_DIR, "tokens.json");

// The OAuth app's own identity (Client ID/Secret from the developer
// console) — set once via `npm run auth`, then reused on every re-auth.
// Not a per-user secret in the same sense as a token, but still not
// something to commit, so it lives alongside tokens.json rather than in
// package.json or the repo.
export type AppCredentials = {
  clientId: string;
  clientSecret: string;
};

// `expiresAt` is an absolute epoch-ms timestamp (now + expires_in from
// Atlassian's response), computed once at save time so every reader just
// compares against Date.now() rather than re-deriving it.
export type StoredTokens = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  cloudId: string;
  siteUrl: string;
};

function ensureConfigDir(): void {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
}

function readJsonFile<T>(file: string): T | null {
  try {
    const raw = fs.readFileSync(file, "utf8");
    return JSON.parse(raw) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

// 0o600: only the owning user can read/write. These files hold a client
// secret and live OAuth tokens, so this is the same permission level
// you'd want on an SSH private key.
function writeJsonFile(file: string, data: unknown): void {
  ensureConfigDir();
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

export function readAppCredentials(): AppCredentials | null {
  return readJsonFile<AppCredentials>(APP_FILE);
}

export function writeAppCredentials(creds: AppCredentials): void {
  writeJsonFile(APP_FILE, creds);
}

export function readTokens(): StoredTokens | null {
  return readJsonFile<StoredTokens>(TOKENS_FILE);
}

export function writeTokens(tokens: StoredTokens): void {
  writeJsonFile(TOKENS_FILE, tokens);
}

export function tokensFilePath(): string {
  return TOKENS_FILE;
}

export function appFilePath(): string {
  return APP_FILE;
}
