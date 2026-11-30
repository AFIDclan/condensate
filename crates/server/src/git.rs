//! Git hosting: each game can have a private source repository at `/git/<game id>.git`, for its
//! owner. Clone, fetch and push are git's "smart HTTP" protocol, handled by `git http-backend`
//! once the caller is authorized here. Large files (Git LFS) are handled by this module.
//!
//! Git sends HTTP Basic credentials: the password is either the account's password or a login
//! session token (which `condensate git credential` supplies, so people aren't prompted).
//! Publish tokens are refused: they are handed to build agents to publish builds, not to read or
//! change source.
//!
//! On disk: `<data>/repos/<game>.git` and `<data>/lfs/<game>/<aa>/<bb>/<sha256>`.

use std::collections::HashMap;
use std::path::{Path as FsPath, PathBuf};
use std::process::Stdio;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context};
use axum::body::Body;
use axum::extract::{Path, Query, Request, State};
use axum::http::header::{AUTHORIZATION, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, HOST, WWW_AUTHENTICATE};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Router};
use base64::Engine;
use bytes::Bytes;
use condensate_core::chunk::is_valid_hash;
use futures::StreamExt;
use rand::RngCore;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdout, Command};
use tower_http::services::ServeFile;

use crate::auth::{self, AuthUser, TokenKind};
use crate::error::ApiError;
use crate::state::AppState;

const LFS_TYPE: &str = "application/vnd.git-lfs+json";
/// Objects in one LFS batch request (clients send 100).
const MAX_BATCH: usize = 2000;

/// Marks requests that arrived on the direct (TLS) port, where no proxy adds X-Forwarded-Proto.
#[derive(Clone, Copy)]
pub struct OverTls;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/{repo}/info/refs", get(info_refs))
        .route("/{repo}/git-upload-pack", post(upload_pack))
        .route("/{repo}/git-receive-pack", post(receive_pack))
        .route("/{repo}/info/lfs/objects/batch", post(lfs_batch))
        .route("/{repo}/info/lfs/objects/{oid}", get(lfs_download).put(lfs_upload))
        // 501 makes git-lfs turn off its locking checks without nagging about them.
        .route("/{repo}/info/lfs/locks/verify", post(|| async { Reject::new(StatusCode::NOT_IMPLEMENTED, "file locking isn't supported").lfs() }))
}

// ---- errors ---------------------------------------------------------------------------------

/// Why a request was refused. Git shows plain-text bodies to the person running it.
struct Reject {
    status: StatusCode,
    message: String,
}

impl Reject {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self { status, message: message.into() }
    }

    fn unauthorized(message: &str) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, message)
    }

    /// The same, as Git LFS expects errors.
    fn lfs(self) -> Response {
        let body = json!({ "message": self.message }).to_string();
        let mut resp = self.into_response();
        resp.headers_mut().remove(CONTENT_LENGTH);
        resp.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static(LFS_TYPE));
        *resp.body_mut() = Body::from(body);
        resp
    }
}

impl IntoResponse for Reject {
    fn into_response(self) -> Response {
        let mut resp = (self.status, [(CONTENT_TYPE, "text/plain; charset=utf-8")], format!("{}\n", self.message)).into_response();
        if self.status == StatusCode::UNAUTHORIZED {
            let basic = HeaderValue::from_static("Basic realm=\"Condensate\"");
            resp.headers_mut().insert(WWW_AUTHENTICATE, basic.clone());
            resp.headers_mut().insert(HeaderName::from_static("lfs-authenticate"), basic);
        }
        resp
    }
}

impl<E: Into<anyhow::Error>> From<E> for Reject {
    fn from(e: E) -> Self {
        tracing::error!("git: {:#}", e.into());
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "internal server error")
    }
}

// ---- who is asking --------------------------------------------------------------------------

struct Caller {
    id: i64,
    username: String,
    is_admin: bool,
}

async fn caller(st: &AppState, headers: &HeaderMap) -> Result<Caller, Reject> {
    let header = headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let (scheme, value) = header.split_once(' ').unwrap_or_default();
    if scheme.eq_ignore_ascii_case("bearer") {
        return token_caller(st, value.trim()).await;
    }
    if !scheme.eq_ignore_ascii_case("basic") {
        return Err(Reject::unauthorized("log in with your Condensate username and password"));
    }
    let decoded = base64::engine::general_purpose::STANDARD.decode(value.trim()).ok().and_then(|b| String::from_utf8(b).ok());
    let Some((username, password)) = decoded.as_deref().and_then(|d| d.split_once(':')) else {
        return Err(Reject::unauthorized("bad credentials"));
    };
    if password.starts_with(auth::SESSION_PREFIX) || password.starts_with(auth::PUBLISH_PREFIX) {
        return token_caller(st, password).await;
    }
    password_caller(st, username, password).await
}

async fn token_caller(st: &AppState, token: &str) -> Result<Caller, Reject> {
    let user: AuthUser = match auth::authenticate(st, token).await {
        Ok(u) => u,
        Err(ApiError::Unauthorized) => return Err(Reject::unauthorized("that Condensate login has expired; log in again")),
        Err(e) => return Err(anyhow!("checking a token: {e:?}").into()),
    };
    if user.kind == TokenKind::Publish {
        return Err(Reject::new(StatusCode::FORBIDDEN, "publish tokens can't be used for git; log in with your account"));
    }
    Ok(Caller { id: user.id, username: user.username, is_admin: user.is_admin })
}

/// Passwords checked recently. Checking one is slow on purpose, and one push makes many requests
/// (one per large file). Keys are a keyed hash of the stored hash and the password, so changing
/// the password invalidates them.
static VERIFIED: LazyLock<Mutex<HashMap<[u8; 32], Instant>>> = LazyLock::new(Default::default);
static VERIFIED_KEY: LazyLock<[u8; 32]> = LazyLock::new(|| {
    let mut key = [0; 32];
    rand::rngs::OsRng.fill_bytes(&mut key);
    key
});
const VERIFIED_FOR: Duration = Duration::from_secs(300);

async fn password_caller(st: &AppState, username: &str, password: &str) -> Result<Caller, Reject> {
    let wrong = || Reject::unauthorized("wrong username or password");
    let row: Option<(i64, String, bool, String)> =
        sqlx::query_as("SELECT id, username, is_admin, password_hash FROM users WHERE username = ?").bind(username).fetch_optional(&st.db).await?;
    if let Some((id, name, is_admin, hash)) = &row {
        let key = *blake3::keyed_hash(&VERIFIED_KEY, format!("{hash}\0{password}").as_bytes()).as_bytes();
        let mut seen = VERIFIED.lock().unwrap();
        seen.retain(|_, at| at.elapsed() < VERIFIED_FOR);
        if seen.contains_key(&key) {
            return Ok(Caller { id: *id, username: name.clone(), is_admin: *is_admin });
        }
    }
    if st.login_limiter.is_blocked(username) {
        return Err(Reject::new(StatusCode::TOO_MANY_REQUESTS, "too many failed logins, try again in 15 minutes"));
    }
    // Unknown users are checked against a dummy hash so timing doesn't reveal which names exist.
    let hash = row.as_ref().map(|r| r.3.clone()).unwrap_or_else(|| auth::DUMMY_HASH.into());
    let ok = auth::verify_password(password.to_string(), hash).await;
    let Some((id, name, is_admin, hash)) = row.filter(|_| ok) else {
        st.login_limiter.record_failure(username);
        return Err(wrong());
    };
    st.login_limiter.record_success(username);
    let key = *blake3::keyed_hash(&VERIFIED_KEY, format!("{hash}\0{password}").as_bytes()).as_bytes();
    VERIFIED.lock().unwrap().insert(key, Instant::now());
    Ok(Caller { id, username: name, is_admin })
}

/// A game the caller may use the source of.
struct Source {
    /// From the database, so it is a valid game id and safe in paths.
    slug: String,
    username: String,
}

/// Only a game's owner can read or change its source, whatever the game's visibility.
async fn authorize(st: &AppState, headers: &HeaderMap, repo: &str) -> Result<Source, Reject> {
    let who = caller(st, headers).await?;
    let wanted = repo.strip_suffix(".git").unwrap_or(repo);
    let missing = || {
        Reject::new(
            StatusCode::NOT_FOUND,
            format!("no game called {wanted}; create it in Condensate Studio first, or run: condensate game create {wanted}"),
        )
    };
    let row: Option<(String, i64, String)> =
        sqlx::query_as("SELECT slug, owner_id, visibility FROM games WHERE slug = ?").bind(wanted).fetch_optional(&st.db).await?;
    let (slug, owner, visibility) = row.ok_or_else(missing)?;
    if owner != who.id {
        // Private games look missing to everyone but their owner (and admins).
        return Err(if visibility == "private" && !who.is_admin {
            missing()
        } else {
            Reject::new(StatusCode::FORBIDDEN, format!("only the owner of {slug} can use its source"))
        });
    }
    Ok(Source { slug, username: who.username })
}

// ---- repositories ---------------------------------------------------------------------------

fn repos_dir(st: &AppState) -> anyhow::Result<PathBuf> {
    let dir = st.config.data_dir.join("repos");
    std::fs::create_dir_all(&dir)?;
    dir.canonicalize().context("opening the repos folder")
}

/// git with none of the server's environment or anyone's configuration.
fn git(repos: &FsPath) -> Command {
    let mut cmd = Command::new("git");
    cmd.env_clear().env("HOME", repos).env("GIT_CONFIG_NOSYSTEM", "1").env("GIT_TERMINAL_PROMPT", "0").kill_on_drop(true);
    if let Some(path) = std::env::var_os("PATH") {
        cmd.env("PATH", path);
    }
    cmd
}

async fn run(mut cmd: Command) -> anyhow::Result<String> {
    let out = cmd.stdin(Stdio::null()).output().await.context("running git")?;
    if !out.status.success() {
        bail!("git failed: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// The game's repository, created the first time its owner uses it.
async fn ensure_repo(st: &AppState, repos: &FsPath, slug: &str) -> anyhow::Result<PathBuf> {
    let path = repos.join(format!("{slug}.git"));
    if tokio::fs::try_exists(path.join("HEAD")).await? {
        return Ok(path);
    }
    // Built elsewhere and moved into place, so nobody sees a half-made one.
    let tmp = st.storage.tmp_path(&format!("repo-{slug}"));
    let mut init = git(repos);
    init.args(["init", "--quiet", "--bare", "--template=", "--initial-branch=main"]).arg(&tmp);
    run(init).await?;
    for (key, value) in [("core.hooksPath", "/dev/null"), ("http.receivepack", "true")] {
        let mut config = git(repos);
        config.arg("-C").arg(&tmp).args(["config", key, value]);
        run(config).await?;
    }
    if let Err(e) = tokio::fs::rename(&tmp, &path).await {
        let _ = tokio::fs::remove_dir_all(&tmp).await;
        // Another request may have just made it.
        if !tokio::fs::try_exists(path.join("HEAD")).await? {
            return Err(e).context("creating the repository");
        }
    }
    tracing::info!("git: created a repository for {slug}");
    Ok(path)
}

/// Point HEAD at a branch that exists, so a clone checks something out whatever the first pushed
/// branch was called.
async fn fix_head(repos: &FsPath, path: &FsPath) -> anyhow::Result<()> {
    let repo = |args: &[&str]| {
        let mut cmd = git(repos);
        cmd.arg("-C").arg(path).args(args);
        run(cmd)
    };
    if repo(&["rev-parse", "--verify", "--quiet", "HEAD"]).await.is_ok() {
        return Ok(());
    }
    let branches = repo(&["for-each-ref", "--format=%(refname)", "refs/heads"]).await?;
    let branches: Vec<&str> = branches.lines().collect();
    let pick = ["refs/heads/main", "refs/heads/master"].into_iter().find(|b| branches.contains(b)).or(branches.first().copied());
    if let Some(branch) = pick {
        repo(&["symbolic-ref", "HEAD", branch]).await?;
    }
    Ok(())
}

#[derive(Deserialize)]
struct RefsQuery {
    #[serde(default)]
    service: String,
}

async fn info_refs(State(st): State<AppState>, Path(repo): Path<String>, Query(q): Query<RefsQuery>, req: Request) -> Result<Response, Reject> {
    if q.service != "git-upload-pack" && q.service != "git-receive-pack" {
        return Err(Reject::new(StatusCode::FORBIDDEN, "update git: this server needs the smart HTTP protocol"));
    }
    backend(&st, &repo, "info/refs", &format!("service={}", q.service), req).await
}

async fn upload_pack(State(st): State<AppState>, Path(repo): Path<String>, req: Request) -> Result<Response, Reject> {
    backend(&st, &repo, "git-upload-pack", "", req).await
}

async fn receive_pack(State(st): State<AppState>, Path(repo): Path<String>, req: Request) -> Result<Response, Reject> {
    backend(&st, &repo, "git-receive-pack", "", req).await
}

/// Run `git http-backend` (a CGI program) for this request, streaming both ways.
async fn backend(st: &AppState, repo: &str, endpoint: &str, query: &str, req: Request) -> Result<Response, Reject> {
    let (parts, body) = req.into_parts();
    let source = authorize(st, &parts.headers, repo).await?;
    let repos = repos_dir(st)?;
    let path = ensure_repo(st, &repos, &source.slug).await?;
    if query == "service=git-upload-pack" {
        fix_head(&repos, &path).await?;
    }

    let header = |name: HeaderName| parts.headers.get(name).and_then(|v| v.to_str().ok());
    let mut cmd = git(&repos);
    cmd.arg("http-backend")
        .env("GIT_PROJECT_ROOT", &repos)
        .env("GIT_HTTP_EXPORT_ALL", "1")
        .env("PATH_INFO", format!("/{}.git/{endpoint}", source.slug))
        .env("QUERY_STRING", query)
        .env("REQUEST_METHOD", parts.method.as_str())
        .env("REMOTE_USER", &source.username)
        .env("CONTENT_TYPE", header(CONTENT_TYPE).unwrap_or_default())
        .stdout(Stdio::piped())
        .stdin(if parts.method == Method::POST { Stdio::piped() } else { Stdio::null() });
    if let Some(encoding) = header(CONTENT_ENCODING) {
        cmd.env("HTTP_CONTENT_ENCODING", encoding);
    }
    if let Some(length) = header(CONTENT_LENGTH) {
        cmd.env("CONTENT_LENGTH", length);
    }
    if let Some(protocol) = header(HeaderName::from_static("git-protocol")) {
        cmd.env("GIT_PROTOCOL", protocol);
    }
    let mut child = cmd.spawn().context("starting git http-backend")?;

    if let Some(mut stdin) = child.stdin.take() {
        let mut body = body.into_data_stream();
        tokio::spawn(async move {
            // Cut short (the client went away, or git stopped reading): git sees the end of its
            // input, and refuses an incomplete push.
            while let Some(Ok(data)) = body.next().await {
                if stdin.write_all(&data).await.is_err() {
                    break;
                }
            }
        });
    }

    let mut out = BufReader::new(child.stdout.take().context("git http-backend has no output")?);
    let mut status = StatusCode::OK;
    let mut headers = HeaderMap::new();
    loop {
        let mut line = String::new();
        if out.read_line(&mut line).await? == 0 {
            return Err(anyhow!("git http-backend exited without answering").into());
        }
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else { continue };
        let value = value.trim();
        if name.eq_ignore_ascii_case("status") {
            let code = value.split(' ').next().unwrap_or_default();
            status = StatusCode::from_bytes(code.as_bytes()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        } else if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(value)) {
            headers.insert(name, value);
        }
    }
    Ok((status, headers, Body::from_stream(output(out, child))).into_response())
}

/// The rest of a process's output. Dropping the stream (the client went away) stops the process.
fn output(out: BufReader<ChildStdout>, child: Child) -> impl futures::Stream<Item = std::io::Result<Bytes>> {
    futures::stream::try_unfold((out, child), |(mut out, mut child)| async move {
        let mut buf = Vec::with_capacity(64 * 1024);
        if out.read_buf(&mut buf).await? == 0 {
            let _ = child.wait().await;
            return Ok(None);
        }
        Ok(Some((Bytes::from(buf), (out, child))))
    })
}

// ---- large files (Git LFS) ------------------------------------------------------------------

#[derive(Deserialize)]
struct Batch {
    operation: String,
    #[serde(default)]
    hash_algo: Option<String>,
    objects: Vec<BatchObject>,
}

#[derive(Deserialize)]
struct BatchObject {
    oid: String,
    size: u64,
}

fn object_path(st: &AppState, slug: &str, oid: &str) -> PathBuf {
    st.config.data_dir.join("lfs").join(slug).join(&oid[..2]).join(&oid[2..4]).join(oid)
}

fn check_oid(oid: &str) -> Result<(), Reject> {
    if is_valid_hash(oid) {
        Ok(())
    } else {
        Err(Reject::new(StatusCode::UNPROCESSABLE_ENTITY, "object ids are 64 lowercase hex characters"))
    }
}

/// The address the client reached this server at, for links in replies.
fn base_url(headers: &HeaderMap, tls: bool) -> Result<String, Reject> {
    let get = |name: HeaderName| headers.get(name).and_then(|v| v.to_str().ok());
    let host = get(HeaderName::from_static("x-forwarded-host"))
        .or_else(|| get(HOST))
        .ok_or_else(|| Reject::new(StatusCode::BAD_REQUEST, "no Host header"))?;
    let https = tls || get(HeaderName::from_static("x-forwarded-proto")) == Some("https");
    Ok(format!("{}://{host}", if https { "https" } else { "http" }))
}

async fn lfs_batch(
    State(st): State<AppState>,
    Path(repo): Path<String>,
    tls: Option<Extension<OverTls>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    match batch(&st, &repo, tls.is_some(), &headers, &body).await {
        Ok(reply) => ([(CONTENT_TYPE, LFS_TYPE)], reply.to_string()).into_response(),
        Err(e) => e.lfs(),
    }
}

async fn batch(st: &AppState, repo: &str, tls: bool, headers: &HeaderMap, body: &[u8]) -> Result<Value, Reject> {
    let source = authorize(st, headers, repo).await?;
    let req: Batch = serde_json::from_slice(body).map_err(|e| Reject::new(StatusCode::UNPROCESSABLE_ENTITY, format!("bad request: {e}")))?;
    if req.hash_algo.is_some_and(|h| h != "sha256") {
        return Err(Reject::new(StatusCode::CONFLICT, "only sha256 is supported"));
    }
    if req.objects.len() > MAX_BATCH {
        return Err(Reject::new(StatusCode::PAYLOAD_TOO_LARGE, "too many objects in one request"));
    }
    let uploading = match req.operation.as_str() {
        "upload" => true,
        "download" => false,
        _ => return Err(Reject::new(StatusCode::UNPROCESSABLE_ENTITY, "operation must be upload or download")),
    };
    let base = base_url(headers, tls)?;
    let mut objects = Vec::with_capacity(req.objects.len());
    for o in req.objects {
        let mut entry = json!({ "oid": o.oid, "size": o.size });
        if !is_valid_hash(&o.oid) {
            entry["error"] = json!({ "code": 422, "message": "object ids are 64 lowercase hex characters" });
            objects.push(entry);
            continue;
        }
        let stored = tokio::fs::try_exists(object_path(st, &source.slug, &o.oid)).await?;
        if !uploading && !stored {
            entry["error"] = json!({ "code": 404, "message": "not on the server" });
        } else if uploading != stored {
            // Already stored objects get no upload action: there's nothing to send.
            let mut action = json!({ "href": format!("{base}/git/{}.git/info/lfs/objects/{}", source.slug, o.oid) });
            // The same credentials again, so git-lfs doesn't have to look them up per file.
            if let Some(auth) = headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()) {
                action["header"] = json!({ "Authorization": auth });
                entry["authenticated"] = true.into();
            }
            entry["actions"] = json!({ (if uploading { "upload" } else { "download" }): action });
        }
        objects.push(entry);
    }
    Ok(json!({ "transfer": "basic", "objects": objects, "hash_algo": "sha256" }))
}

async fn lfs_download(State(st): State<AppState>, Path((repo, oid)): Path<(String, String)>, req: Request) -> Response {
    let headers = req.headers().clone();
    let find = async {
        let source = authorize(&st, &headers, &repo).await?;
        check_oid(&oid)?;
        let path = object_path(&st, &source.slug, &oid);
        match tokio::fs::try_exists(&path).await? {
            true => Ok(path),
            false => Err(Reject::new(StatusCode::NOT_FOUND, "not on the server")),
        }
    };
    let path = match find.await {
        Ok(p) => p,
        Err(e) => return e.lfs(),
    };
    // Handles Range, which is how git-lfs resumes downloads.
    match ServeFile::new(path).try_call(req).await {
        Ok(resp) => resp.map(Body::new),
        Err(e) => Reject::from(e).lfs(),
    }
}

async fn lfs_upload(State(st): State<AppState>, Path((repo, oid)): Path<(String, String)>, req: Request) -> Response {
    match store_object(&st, &repo, &oid, req).await {
        Ok(()) => StatusCode::OK.into_response(),
        Err(e) => e.lfs(),
    }
}

/// Deletes the file when dropped, unless it has been moved away.
struct TempFile(PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

async fn store_object(st: &AppState, repo: &str, oid: &str, req: Request) -> Result<(), Reject> {
    let source = authorize(st, req.headers(), repo).await?;
    check_oid(oid)?;
    let tmp = TempFile(st.storage.tmp_path(&format!("lfs-{oid}")));
    let mut file = tokio::fs::File::create(&tmp.0).await?;
    let mut hash = Sha256::new();
    let mut body = req.into_body().into_data_stream();
    while let Some(data) = body.next().await {
        let data = data.map_err(|e| Reject::new(StatusCode::BAD_REQUEST, format!("the upload was cut short: {e}")))?;
        hash.update(&data);
        file.write_all(&data).await?;
    }
    file.sync_all().await?;
    drop(file);
    let got: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if got != oid {
        return Err(Reject::new(StatusCode::UNPROCESSABLE_ENTITY, "the upload doesn't match its object id"));
    }
    let dest = object_path(st, &source.slug, oid);
    tokio::fs::create_dir_all(dest.parent().context("no parent folder")?).await?;
    tokio::fs::rename(&tmp.0, &dest).await?;
    Ok(())
}
