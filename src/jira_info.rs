use zed_extension_api::settings::LspSettings;
use zed_extension_api::{self as zed, Result};

/// This extension doesn't do anything on its own — it just tells Zed how to
/// launch the Node LSP server, which does the real work: scanning open buffers
/// for `#`-prefixed JIRA ticket IDs (e.g. `#AP-123`) and answering hover
/// requests with the ticket title/status fetched from the Jira REST API.
///
/// The server is distributed as a `server.js` asset on this repo's GitHub
/// releases and downloaded at runtime (see `language_server_command`), because
/// Zed does not support running a server bundled inside the extension itself.
struct JiraInfoExtension;

/// The GitHub repo whose releases carry the built LSP server.
const SERVER_REPO: &str = "omgaz/zed-jira-info";

/// The release asset that is the bundled, self-contained server (built from
/// this repo's `src/server.ts` by the release GitHub Action).
const SERVER_ASSET: &str = "server.js";

impl zed::Extension for JiraInfoExtension {
    fn new() -> Self {
        Self
    }

    fn language_server_command(
        &mut self,
        _language_server_id: &zed::LanguageServerId,
        worktree: &zed::Worktree,
    ) -> Result<zed::Command> {
        // Zed does NOT let an extension ship and run a server bundled in its own
        // directory: the LSP process runs from a throwaway `work/<id>` dir (what
        // `current_dir()` returns), not the `installed/<id>` dir where repo files
        // land — and the docs explicitly forbid bundling a server for published
        // extensions. So the server is downloaded from this repo's GitHub
        // releases into the work dir at startup and run from there.
        //
        // DEV ESCAPE HATCH: to iterate locally without cutting a release, point a
        // `binary` override at your local build in Zed settings.json:
        //
        //   "lsp": {
        //     "jira-info": {
        //       "binary": {
        //         "path": "node",
        //         "arguments": ["/abs/path/to/zed-jira-info/dist/server.js", "--stdio"]
        //       }
        //     }
        //   }
        //
        // When that override is present we run it verbatim and skip the download
        // entirely — its presence IS the "dev mode" flag (no fragile detection).
        if let Some(binary) = LspSettings::for_worktree("jira-info", worktree)
            .ok()
            .and_then(|lsp_settings| lsp_settings.binary)
        {
            if let Some(path) = binary.path {
                return Ok(zed::Command {
                    command: path,
                    args: binary
                        .arguments
                        .unwrap_or_else(|| vec!["--stdio".to_string()]),
                    env: worktree.shell_env(),
                });
            }
        }

        // RELEASE PATH: fetch the server from the latest GitHub release.
        let release = zed::latest_github_release(
            SERVER_REPO,
            zed::GithubReleaseOptions {
                require_assets: true,
                pre_release: false,
            },
        )?;
        let asset = release
            .assets
            .iter()
            .find(|asset| asset.name == SERVER_ASSET)
            .ok_or_else(|| {
                format!(
                    "release {} has no `{SERVER_ASSET}` asset",
                    release.version
                )
            })?;

        // Download into a version-stamped dir so a new release triggers a fresh
        // download, and reuse it otherwise. Paths here are relative to the work
        // dir (== current_dir), where the sandbox does grant read/write — this is
        // the same pattern Zed's own example extensions use for downloaded LSPs.
        let version_dir = format!("server-{}", release.version);
        let server_rel = format!("{version_dir}/{SERVER_ASSET}");
        if !std::path::Path::new(&server_rel).exists() {
            zed::download_file(
                &asset.download_url,
                &server_rel,
                zed::DownloadedFileType::Uncompressed,
            )?;
            // Tidy up older versions so the work dir doesn't accumulate them.
            if let Ok(entries) = std::fs::read_dir(".") {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if name.starts_with("server-") && name != version_dir {
                        std::fs::remove_dir_all(entry.path()).ok();
                    }
                }
            }
        }

        // Hand Node an absolute path: the spawned process's cwd is the worktree,
        // not the work dir, so a relative path would resolve in the wrong place.
        let server_path = std::env::current_dir()
            .map_err(|e| format!("failed to resolve extension work dir: {e}"))?
            .join(&server_rel);

        Ok(zed::Command {
            command: zed::node_binary_path()?,
            args: vec![
                server_path.to_string_lossy().into_owned(),
                "--stdio".to_string(),
            ],
            env: worktree.shell_env(),
        })
    }

    // Without this, Zed has nothing to answer with when the LSP server sends
    // a `workspace/configuration` request — the request always resolves to
    // `null`, no matter what section string the server asks for. This reads
    // the `lsp.jira-info.settings` block from the user's settings.json and
    // wraps it under the "jira-info" key, matching the section our server.ts
    // requests via `connection.workspace.getConfiguration("jira-info")`.
    fn language_server_workspace_configuration(
        &mut self,
        _language_server_id: &zed::LanguageServerId,
        worktree: &zed::Worktree,
    ) -> Result<Option<zed::serde_json::Value>> {
        let settings = LspSettings::for_worktree("jira-info", worktree)
            .ok()
            .and_then(|lsp_settings| lsp_settings.settings.clone())
            .unwrap_or_default();

        Ok(Some(zed::serde_json::json!({
            "jira-info": settings
        })))
    }
}

zed::register_extension!(JiraInfoExtension);
