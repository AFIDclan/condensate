//! Pointing git at a game's source repository on the Condensate server, using the Condensate
//! login instead of a password (git asks `condensate git credential`).

use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{bail, Context, Result};

/// The remote name `connect` uses unless told otherwise.
pub const REMOTE: &str = "condensate";

pub fn repo_url(server: &str, game: &str) -> String {
    format!("{}/git/{game}.git", server.trim_end_matches('/'))
}

/// The `condensate` command that belongs to this program: itself, or installed beside it. (An
/// AppImage copies its command to ~/.local/bin, since the AppImage's own path changes.)
pub fn cli_path() -> Option<PathBuf> {
    let name = if cfg!(windows) { "condensate.exe" } else { "condensate" };
    if std::env::var_os("APPIMAGE").is_some() {
        let copy = PathBuf::from(std::env::var_os("HOME")?).join(".local/bin").join(name);
        return copy.is_file().then_some(copy);
    }
    let beside = std::env::current_exe().ok()?.parent()?.join(name);
    beside.is_file().then_some(beside)
}

/// Run git, returning what it printed.
fn git(args: &[&str]) -> Result<String> {
    let mut cmd = Command::new("git");
    cmd.args(args).stdin(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: the app has no console
    }
    let out = cmd.output().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => anyhow::anyhow!("git isn't installed on this computer"),
        _ => anyhow::Error::new(e).context("running git"),
    })?;
    if !out.status.success() {
        let text = String::from_utf8_lossy(&out.stderr);
        bail!("git: {}", text.trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// git runs a helper starting with `!` in a shell.
fn helper_command(cli: &Path) -> String {
    let path = cli.display().to_string().replace('\\', "/").replace('\'', r"'\''");
    format!("!'{path}' git credential")
}

/// Tell git (for this user) to get this server's credentials from Condensate. Other sites are
/// unaffected.
pub fn use_login(server: &str, cli: &Path) -> Result<()> {
    let key = format!("credential.{}.helper", server.trim_end_matches('/'));
    // The empty value drops helpers configured for every site, so the system's password manager
    // doesn't prompt first.
    git(&["config", "--global", "--replace-all", &key, ""])?;
    git(&["config", "--global", "--add", &key, &helper_command(cli)])?;
    Ok(())
}

/// Add the game's repository as a remote of the git repository in `dir` (or update it), and
/// set git up to use the Condensate login. Returns the remote's URL.
pub fn connect(dir: &Path, server: &str, game: &str, remote: &str, cli: &Path) -> Result<String> {
    let dir = dir.to_str().context("the folder's name isn't valid text")?;
    if git(&["-C", dir, "rev-parse", "--git-dir"]).is_err() {
        // Say which of the two it is: no git, or no repository.
        git(&["--version"])?;
        bail!("{dir} isn't a git repository. Run `git init` there first.");
    }
    use_login(server, cli)?;
    let url = repo_url(server, game);
    match git(&["-C", dir, "remote", "get-url", remote]) {
        Ok(current) if current == url => {}
        Ok(_) if remote == REMOTE => {
            git(&["-C", dir, "remote", "set-url", remote, &url])?;
        }
        Ok(current) => bail!("the remote `{remote}` already points at {current}; choose another name with --remote"),
        Err(_) => {
            git(&["-C", dir, "remote", "add", remote, &url])?;
        }
    }
    Ok(url)
}

/// Whether a credential request from git is for this server: never hand the login to another.
pub fn is_for_server(request: &str, server: &str) -> bool {
    let field = |name: &str| request.lines().find_map(|l| l.strip_prefix(name)?.strip_prefix('=')).unwrap_or_default();
    let (protocol, host) = (field("protocol"), field("host"));
    let server = server.trim_end_matches('/');
    !host.is_empty() && server.eq_ignore_ascii_case(&format!("{protocol}://{host}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls() {
        assert_eq!(repo_url("https://x.example/", "my-game"), "https://x.example/git/my-game.git");
    }

    #[test]
    fn quotes_the_helper() {
        assert_eq!(helper_command(Path::new("C:\\Program Files\\c.exe")), "!'C:/Program Files/c.exe' git credential");
        assert_eq!(helper_command(Path::new("/o'x/c")), r"!'/o'\''x/c' git credential");
    }

    #[test]
    fn only_answers_for_its_own_server() {
        let ask = |p: &str, h: &str| is_for_server(&format!("protocol={p}\nhost={h}\n"), "https://games.example/");
        assert!(ask("https", "games.example"));
        assert!(!ask("http", "games.example"));
        assert!(!ask("https", "games.example.evil.com"));
        assert!(!ask("https", "games.example:8443"));
        assert!(!ask("https", ""));
        assert!(!is_for_server("", "https://games.example"));
    }
}
