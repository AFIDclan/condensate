use std::collections::HashSet;

use axum::extract::{Path, Query, State};
use axum::Json;
use condensate_core::api::*;
use condensate_core::{platform, LaunchConfig, Manifest};
use serde::Deserialize;
use sqlx::{FromRow, SqlitePool};

use crate::auth::{AuthUser, TokenKind};
use crate::db::{is_unique_violation, now};
use crate::error::{bad_request, forbidden, not_found, ApiError, ApiResult};
use crate::state::AppState;

use super::accounts::USER_COLS;

/// SQL condition: the game `g` has at least one published version.
pub const HAS_VERSION: &str = "EXISTS (SELECT 1 FROM versions v0 WHERE v0.game_id = g.id)";

/// Extra positional parameters (?2, ?3, ...) for [`summaries_where`]. ?1 is always the caller.
pub enum Bind {
    Int(i64),
    Text(String),
}

/// SQL condition: user ?1 works on the game `g`, as its owner or a collaborator.
pub const WORKS_ON: &str =
    "(g.owner_id = ?1 OR EXISTS (SELECT 1 FROM game_collaborators gc WHERE gc.game_id = g.id AND gc.user_id = ?1))";

#[derive(FromRow)]
struct SummaryRow {
    works_on: bool,
    slug: String,
    title: String,
    summary: String,
    visibility: String,
    updated_at: i64,
    owner: String,
    latest_version: Option<String>,
    platforms: Option<String>,
    in_library: bool,
    cover_image: Option<String>,
    banner_image: Option<String>,
}

impl SummaryRow {
    fn into_summary(self) -> GameSummary {
        let mut platforms: Vec<String> = self
            .platforms
            .unwrap_or_default()
            .split(',')
            .filter(|p| !p.is_empty())
            .map(String::from)
            .collect();
        platforms.sort();
        GameSummary {
            slug: self.slug,
            title: self.title,
            summary: self.summary,
            owner: self.owner,
            visibility: self.visibility,
            latest_version: self.latest_version,
            platforms,
            updated_at: self.updated_at,
            in_library: self.in_library,
            cover: self.cover_image,
            banner: self.banner_image,
        }
    }
}

const SUMMARY_SELECT: &str = "SELECT (g.owner_id = ?1 OR EXISTS (SELECT 1 FROM game_collaborators gc
         WHERE gc.game_id = g.id AND gc.user_id = ?1)) AS works_on, g.slug, g.title, g.summary, g.visibility, g.updated_at, g.cover_image, g.banner_image,
       u.username AS owner,
       (SELECT v.version FROM versions v WHERE v.game_id = g.id ORDER BY v.id DESC LIMIT 1) AS latest_version,
       (SELECT group_concat(DISTINCT b.platform) FROM builds b JOIN versions v ON v.id = b.version_id
         WHERE v.game_id = g.id) AS platforms,
       EXISTS (SELECT 1 FROM library l WHERE l.game_id = g.id AND l.user_id = ?1) AS in_library
     FROM games g JOIN users u ON u.id = g.owner_id";

async fn summary_rows(db: &SqlitePool, user_id: i64, clause: &str, binds: Vec<Bind>) -> ApiResult<Vec<SummaryRow>> {
    let sql = format!("{SUMMARY_SELECT} WHERE {clause}");
    let mut q = sqlx::query_as::<_, SummaryRow>(&sql).bind(user_id);
    for b in binds {
        q = match b {
            Bind::Int(i) => q.bind(i),
            Bind::Text(s) => q.bind(s),
        };
    }
    Ok(q.fetch_all(db).await?)
}

/// Game summaries matching `clause` (which may end in ORDER BY / LIMIT).
pub async fn summaries_where(db: &SqlitePool, user_id: i64, clause: &str, binds: Vec<Bind>) -> ApiResult<Vec<GameSummary>> {
    Ok(summary_rows(db, user_id, clause, binds).await?.into_iter().map(SummaryRow::into_summary).collect())
}

/// A game and what the caller is to it.
#[derive(FromRow)]
pub struct GameRow {
    pub id: i64,
    pub slug: String,
    pub title: String,
    pub owner_id: i64,
    pub visibility: String,
    /// The caller is its owner or a collaborator.
    pub works_on: bool,
}

impl GameRow {
    /// Private games look missing to everyone but the people who work on them (and admins).
    pub fn visible_to(&self, is_admin: bool) -> bool {
        visible(&self.visibility, self.works_on, is_admin)
    }

    /// Publishing, editing and reading feedback: for the owner and collaborators.
    fn require_work(&self, user: &AuthUser, message: &str) -> ApiResult<()> {
        if self.works_on && user.in_scope(self.id) {
            Ok(())
        } else {
            Err(forbidden(message))
        }
    }
}

fn visible(visibility: &str, works_on: bool, is_admin: bool) -> bool {
    visibility != "private" || works_on || is_admin
}

/// Look a game up for a user, whether or not they may see it.
pub async fn find_game(db: &SqlitePool, slug: &str, user_id: i64) -> sqlx::Result<Option<GameRow>> {
    sqlx::query_as(&format!("SELECT g.id, g.slug, g.title, g.owner_id, g.visibility, {WORKS_ON} AS works_on FROM games g WHERE g.slug = ?2"))
        .bind(user_id)
        .bind(slug)
        .fetch_optional(db)
        .await
}

async fn load_game(db: &SqlitePool, slug: &str, user: &AuthUser) -> ApiResult<GameRow> {
    find_game(db, slug, user.id).await?.filter(|g| g.visible_to(user.is_admin)).ok_or_else(|| not_found(format!("no game called {slug}")))
}

async fn game_detail(db: &SqlitePool, user: &AuthUser, slug: &str) -> ApiResult<GameDetail> {
    let row = summary_rows(db, user.id, "g.slug = ?2", vec![Bind::Text(slug.into())])
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| not_found(format!("no game called {slug}")))?;
    if !visible(&row.visibility, row.works_on, user.is_admin) {
        return Err(not_found(format!("no game called {slug}")));
    }
    let (description, screenshots): (String, String) = sqlx::query_as("SELECT description, screenshots FROM games WHERE slug = ?")
        .bind(slug)
        .fetch_one(db)
        .await?;
    let screenshots = serde_json::from_str(&screenshots).unwrap_or_default();
    let versions = version_list(db, slug, 50).await?;
    Ok(GameDetail { summary: row.into_summary(), description, versions, screenshots })
}

async fn version_list(db: &SqlitePool, slug: &str, limit: i64) -> ApiResult<Vec<VersionInfo>> {
    let rows: Vec<(String, String, i64, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT v.version, v.changelog, v.created_at, u.username,
                (SELECT group_concat(platform) FROM builds WHERE version_id = v.id)
         FROM versions v
         JOIN games g ON g.id = v.game_id
         LEFT JOIN users u ON u.id = v.published_by
         WHERE g.slug = ? ORDER BY v.id DESC LIMIT ?",
    )
    .bind(slug)
    .bind(limit)
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(version, changelog, created_at, published_by, platforms)| {
            let mut platforms: Vec<String> =
                platforms.unwrap_or_default().split(',').filter(|p| !p.is_empty()).map(String::from).collect();
            platforms.sort();
            VersionInfo { version, changelog, created_at, published_by, platforms }
        })
        .collect())
}

// ---- validation -----------------------------------------------------------------------------

fn validate_slug(slug: &str) -> ApiResult<()> {
    let ok = (2..=40).contains(&slug.len())
        && slug.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !slug.starts_with('-')
        && !slug.ends_with('-');
    if ok {
        Ok(())
    } else {
        Err(bad_request("game id must be 2-40 characters of a-z, 0-9 and -, like my-cool-game"))
    }
}

fn validate_visibility(v: &str) -> ApiResult<()> {
    match v {
        "public" | "unlisted" | "private" => Ok(()),
        _ => Err(bad_request("visibility must be public, unlisted or private")),
    }
}

fn check_len(field: &str, value: &str, min: usize, max: usize) -> ApiResult<()> {
    let n = value.chars().count();
    if n < min || n > max {
        return Err(bad_request(format!("{field} must be {min}-{max} characters")));
    }
    Ok(())
}

fn validate_version(v: &str) -> ApiResult<()> {
    let ok = (1..=32).contains(&v.len())
        && v.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'+' | b'-'));
    if ok {
        Ok(())
    } else {
        Err(bad_request("version must be 1-32 characters of letters, numbers and . _ + -"))
    }
}

/// `0.4.2` -> `0.4.3`; `7` -> `8`; nothing published yet -> `0.1.0`.
fn next_version(latest: Option<&str>) -> ApiResult<String> {
    let Some(latest) = latest else { return Ok("0.1.0".into()) };
    let (head, last) = match latest.rsplit_once('.') {
        Some((h, l)) => (Some(h), l),
        None => (None, latest),
    };
    let n: u64 = last.parse().map_err(|_| {
        bad_request(format!("can't auto-increment version {latest:?}; pass a version explicitly"))
    })?;
    Ok(match head {
        Some(h) => format!("{h}.{}", n + 1),
        None => (n + 1).to_string(),
    })
}

// ---- handlers -------------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct SearchQuery {
    q: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
}

pub async fn search(
    State(st): State<AppState>,
    user: AuthUser,
    Query(p): Query<SearchQuery>,
) -> ApiResult<Json<Vec<GameSummary>>> {
    let pattern = format!("%{}%", escape_like(p.q.as_deref().unwrap_or("").trim()));
    let clause = format!(
        "(g.visibility = 'public' OR {WORKS_ON})
         AND ({WORKS_ON} OR {HAS_VERSION})
         AND (g.title LIKE ?2 ESCAPE '\\' OR g.slug LIKE ?2 ESCAPE '\\' OR g.summary LIKE ?2 ESCAPE '\\')
         ORDER BY g.updated_at DESC LIMIT ?3 OFFSET ?4"
    );
    let binds = vec![
        Bind::Text(pattern),
        Bind::Int(p.limit.unwrap_or(50).clamp(1, 200)),
        Bind::Int(p.offset.unwrap_or(0).max(0)),
    ];
    Ok(Json(summaries_where(&st.db, user.id, &clause, binds).await?))
}

pub async fn create(
    State(st): State<AppState>,
    user: AuthUser,
    Json(req): Json<CreateGameRequest>,
) -> ApiResult<Json<GameDetail>> {
    if user.kind == TokenKind::Publish && user.game_scope.is_some() {
        return Err(forbidden("this token can only publish one specific game"));
    }
    validate_slug(&req.slug)?;
    check_len("title", req.title.trim(), 1, 80)?;
    let summary = req.summary.unwrap_or_default();
    check_len("summary", &summary, 0, 200)?;
    let description = req.description.unwrap_or_default();
    check_len("description", &description, 0, 20_000)?;
    let visibility = req.visibility.unwrap_or_else(|| "public".into());
    validate_visibility(&visibility)?;

    let t = now();
    let mut tx = st.db.begin().await?;
    let game_id: i64 = sqlx::query_scalar(
        "INSERT INTO games (slug, title, owner_id, summary, description, visibility, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
    )
    .bind(&req.slug)
    .bind(req.title.trim())
    .bind(user.id)
    .bind(summary.trim())
    .bind(description.trim())
    .bind(&visibility)
    .bind(t)
    .bind(t)
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| {
        if is_unique_violation(&e) {
            ApiError::Conflict(format!("a game called {} already exists", req.slug))
        } else {
            e.into()
        }
    })?;
    sqlx::query("INSERT INTO library (user_id, game_id, added_at) VALUES (?, ?, ?)")
        .bind(user.id)
        .bind(game_id)
        .bind(t)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(game_detail(&st.db, &user, &req.slug).await?))
}

pub async fn detail(
    State(st): State<AppState>,
    user: AuthUser,
    Path(slug): Path<String>,
) -> ApiResult<Json<GameDetail>> {
    Ok(Json(game_detail(&st.db, &user, &slug).await?))
}

/// Screenshots on one store page.
pub const MAX_SCREENSHOTS: usize = 40;

pub async fn update(
    State(st): State<AppState>,
    user: AuthUser,
    Path(slug): Path<String>,
    Json(req): Json<UpdateGameRequest>,
) -> ApiResult<Json<GameDetail>> {
    let game = load_game(&st.db, &slug, &user).await?;
    game.require_work(&user, "only the game's owner and collaborators can edit it")?;
    if let Some(v) = &req.title {
        check_len("title", v.trim(), 1, 80)?;
    }
    if let Some(v) = &req.summary {
        check_len("summary", v, 0, 200)?;
    }
    if let Some(v) = &req.description {
        check_len("description", v, 0, 20_000)?;
    }
    if let Some(v) = &req.visibility {
        validate_visibility(v)?;
    }
    for (column, value) in [("cover_image", &req.cover_image), ("banner_image", &req.banner_image)] {
        if let Some(v) = value {
            let id = super::images::check_id(&st, v).await?;
            sqlx::query(&format!("UPDATE games SET {column} = ? WHERE id = ?")).bind(id).bind(game.id).execute(&st.db).await?;
        }
    }
    if let Some(list) = &req.screenshots {
        if list.len() > MAX_SCREENSHOTS {
            return Err(bad_request(format!("a game can have at most {MAX_SCREENSHOTS} screenshots")));
        }
        let mut ids: Vec<String> = Vec::with_capacity(list.len());
        for v in list {
            let id = super::images::check_id(&st, v).await?.ok_or_else(|| bad_request("empty screenshot id"))?;
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        sqlx::query("UPDATE games SET screenshots = ? WHERE id = ?")
            .bind(serde_json::to_string(&ids).map_err(anyhow::Error::from)?)
            .bind(game.id)
            .execute(&st.db)
            .await?;
    }
    sqlx::query(
        "UPDATE games SET title = COALESCE(?, title), summary = COALESCE(?, summary),
         description = COALESCE(?, description), visibility = COALESCE(?, visibility), updated_at = ?
         WHERE id = ?",
    )
    .bind(req.title.as_deref().map(str::trim))
    .bind(req.summary.as_deref().map(str::trim))
    .bind(req.description.as_deref().map(str::trim))
    .bind(req.visibility)
    .bind(now())
    .bind(game.id)
    .execute(&st.db)
    .await?;
    Ok(Json(game_detail(&st.db, &user, &slug).await?))
}

pub async fn versions(
    State(st): State<AppState>,
    user: AuthUser,
    Path(slug): Path<String>,
) -> ApiResult<Json<Vec<VersionInfo>>> {
    load_game(&st.db, &slug, &user).await?;
    Ok(Json(version_list(&st.db, &slug, 500).await?))
}

pub async fn publish(
    State(st): State<AppState>,
    user: AuthUser,
    Path(slug): Path<String>,
    Json(req): Json<PublishRequest>,
) -> ApiResult<Json<PublishResponse>> {
    let game = load_game(&st.db, &slug, &user).await?;
    game.require_work(&user, "you can't publish this game")?;
    let changelog = req.changelog.trim();
    check_len("changelog", changelog, 1, 10_000)?;
    if req.builds.is_empty() {
        return Err(bad_request("a version needs at least one build"));
    }

    let mut platforms = HashSet::new();
    let mut hashes = HashSet::new();
    for b in &req.builds {
        if !platform::is_known(&b.platform) {
            return Err(bad_request(format!("unknown platform {:?} (expected one of {:?})", b.platform, platform::ALL)));
        }
        if !platforms.insert(b.platform.as_str()) {
            return Err(bad_request(format!("two builds for {}", b.platform)));
        }
        b.manifest.validate().map_err(|e| bad_request(format!("{} manifest: {e}", b.platform)))?;
        b.launch.validate(&b.manifest).map_err(|e| bad_request(format!("{} launch: {e}", b.platform)))?;
        hashes.extend(b.manifest.files.iter().flat_map(|f| f.chunks.iter().map(|c| c.hash.as_str())));
    }
    let mut missing = 0usize;
    for h in &hashes {
        if !st.storage.has_chunk(h).await {
            missing += 1;
        }
    }
    if missing > 0 {
        return Err(bad_request(format!("{missing} chunks have not been uploaded yet")));
    }

    let mut tx = st.db.begin().await?;
    let version = match req.version.as_deref().map(str::trim) {
        Some(v) => {
            validate_version(v)?;
            v.to_string()
        }
        None => {
            let latest: Option<String> =
                sqlx::query_scalar("SELECT version FROM versions WHERE game_id = ? ORDER BY id DESC LIMIT 1")
                    .bind(game.id)
                    .fetch_optional(&mut *tx)
                    .await?;
            next_version(latest.as_deref())?
        }
    };
    let t = now();
    let version_id: i64 = sqlx::query_scalar(
        "INSERT INTO versions (game_id, version, changelog, published_by, created_at)
         VALUES (?, ?, ?, ?, ?) RETURNING id",
    )
    .bind(game.id)
    .bind(&version)
    .bind(changelog)
    .bind(user.id)
    .bind(t)
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| {
        if is_unique_violation(&e) {
            ApiError::Conflict(format!("version {version} already exists"))
        } else {
            e.into()
        }
    })?;
    for b in &req.builds {
        sqlx::query(
            "INSERT INTO builds (version_id, platform, manifest, manifest_hash, total_size, file_count, launch)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(version_id)
        .bind(&b.platform)
        .bind(serde_json::to_string(&b.manifest).map_err(anyhow::Error::from)?)
        .bind(b.manifest.hash())
        .bind(b.manifest.total_size() as i64)
        .bind(b.manifest.files.len() as i64)
        .bind(serde_json::to_string(&b.launch).map_err(anyhow::Error::from)?)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query("UPDATE games SET updated_at = ? WHERE id = ?").bind(t).bind(game.id).execute(&mut *tx).await?;
    tx.commit().await?;

    tracing::info!(game = %slug, %version, by = %user.username, "published");
    Ok(Json(PublishResponse { version, created_at: t }))
}

#[derive(FromRow)]
struct BuildRow {
    version: String,
    changelog: String,
    created_at: i64,
    manifest: String,
    manifest_hash: String,
    total_size: i64,
    launch: String,
}

/// Newest build of a game for one platform. A version that only shipped Windows doesn't hide
/// the previous Linux build.
pub async fn latest_build(
    State(st): State<AppState>,
    user: AuthUser,
    Path((slug, platform)): Path<(String, String)>,
) -> ApiResult<Json<BuildInfo>> {
    let game = load_game(&st.db, &slug, &user).await?;
    let row: BuildRow = sqlx::query_as(
        "SELECT v.version, v.changelog, v.created_at, b.manifest, b.manifest_hash, b.total_size, b.launch
         FROM builds b JOIN versions v ON v.id = b.version_id
         WHERE v.game_id = ? AND b.platform = ? ORDER BY v.id DESC LIMIT 1",
    )
    .bind(game.id)
    .bind(&platform)
    .fetch_optional(&st.db)
    .await?
    .ok_or_else(|| not_found(format!("{slug} has no {platform} build")))?;
    let manifest: Manifest = serde_json::from_str(&row.manifest).map_err(anyhow::Error::from)?;
    let launch: LaunchConfig = serde_json::from_str(&row.launch).map_err(anyhow::Error::from)?;
    Ok(Json(BuildInfo {
        game: slug,
        version: row.version,
        platform,
        changelog: row.changelog,
        created_at: row.created_at,
        manifest_hash: row.manifest_hash,
        total_size: row.total_size as u64,
        launch,
        manifest,
    }))
}

// ---- library --------------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct LibraryQuery {
    platform: Option<String>,
}

pub async fn library(
    State(st): State<AppState>,
    user: AuthUser,
    Query(p): Query<LibraryQuery>,
) -> ApiResult<Json<Vec<LibraryEntry>>> {
    let games = summaries_where(
        &st.db,
        user.id,
        &format!(
            "EXISTS (SELECT 1 FROM library l2 WHERE l2.game_id = g.id AND l2.user_id = ?1)
             AND (g.visibility != 'private' OR {WORKS_ON})
             ORDER BY g.title COLLATE NOCASE"
        ),
        vec![],
    )
    .await?;
    let mut out = Vec::with_capacity(games.len());
    for game in games {
        let latest = match &p.platform {
            Some(platform) => sqlx::query_as::<_, (String, String, i64, i64)>(
                "SELECT v.version, b.manifest_hash, b.total_size, v.created_at
                 FROM builds b JOIN versions v ON v.id = b.version_id JOIN games g ON g.id = v.game_id
                 WHERE g.slug = ? AND b.platform = ? ORDER BY v.id DESC LIMIT 1",
            )
            .bind(&game.slug)
            .bind(platform)
            .fetch_optional(&st.db)
            .await?
            .map(|(version, manifest_hash, total_size, created_at)| LatestBuild {
                version,
                manifest_hash,
                total_size: total_size as u64,
                created_at,
            }),
            None => None,
        };
        let played: Option<(i64, Option<i64>)> = sqlx::query_as(
            "SELECT p.seconds, p.last_played_at FROM playtime p JOIN games g ON g.id = p.game_id WHERE p.user_id = ? AND g.slug = ?",
        )
        .bind(user.id)
        .bind(&game.slug)
        .fetch_optional(&st.db)
        .await?;
        let (playtime_seconds, last_played_at) = played.unwrap_or((0, None));
        out.push(LibraryEntry { game, latest, playtime_seconds, last_played_at });
    }
    Ok(Json(out))
}

pub async fn library_add(
    State(st): State<AppState>,
    user: AuthUser,
    Path(slug): Path<String>,
) -> ApiResult<Json<OkResponse>> {
    user.require_session()?;
    let game = load_game(&st.db, &slug, &user).await?;
    sqlx::query("INSERT OR IGNORE INTO library (user_id, game_id, added_at) VALUES (?, ?, ?)")
        .bind(user.id)
        .bind(game.id)
        .bind(now())
        .execute(&st.db)
        .await?;
    Ok(Json(OkResponse { ok: true }))
}

pub async fn library_remove(
    State(st): State<AppState>,
    user: AuthUser,
    Path(slug): Path<String>,
) -> ApiResult<Json<OkResponse>> {
    user.require_session()?;
    let game = load_game(&st.db, &slug, &user).await?;
    sqlx::query("DELETE FROM library WHERE user_id = ? AND game_id = ?")
        .bind(user.id)
        .bind(game.id)
        .execute(&st.db)
        .await?;
    Ok(Json(OkResponse { ok: true }))
}

/// All games you own or collaborate on, including unreleased and private ones.
pub async fn my_games(State(st): State<AppState>, user: AuthUser) -> ApiResult<Json<Vec<GameSummary>>> {
    Ok(Json(summaries_where(&st.db, user.id, &format!("{WORKS_ON} ORDER BY g.updated_at DESC"), vec![]).await?))
}

pub async fn delete_version(
    State(st): State<AppState>,
    user: AuthUser,
    Path((slug, version)): Path<(String, String)>,
) -> ApiResult<Json<OkResponse>> {
    let game = load_game(&st.db, &slug, &user).await?;
    game.require_work(&user, "only the game's owner and collaborators can delete versions")?;
    let res = sqlx::query("DELETE FROM versions WHERE game_id = ? AND version = ?").bind(game.id).bind(&version).execute(&st.db).await?;
    if res.rows_affected() == 0 {
        return Err(not_found(format!("{slug} has no version {version}")));
    }
    tracing::info!(game = %slug, %version, by = %user.username, "deleted version");
    Ok(Json(OkResponse { ok: true }))
}

// ---- collaborators --------------------------------------------------------------------------

async fn collaborator_list(db: &SqlitePool, game: &GameRow, user: &AuthUser) -> ApiResult<Collaborators> {
    let owner: super::accounts::UserRow = sqlx::query_as(&format!("SELECT {USER_COLS} FROM users WHERE id = ?")).bind(game.owner_id).fetch_one(db).await?;
    let rows: Vec<super::accounts::UserRow> = sqlx::query_as(&format!(
        "SELECT {USER_COLS} FROM users WHERE id IN (SELECT user_id FROM game_collaborators WHERE game_id = ?)
         ORDER BY display_name COLLATE NOCASE"
    ))
    .bind(game.id)
    .fetch_all(db)
    .await?;
    Ok(Collaborators {
        owner: owner.into(),
        collaborators: rows.into_iter().map(Into::into).collect(),
        can_manage: game.owner_id == user.id,
    })
}

/// `GET /games/{slug}/collaborators`: who works on the game, for the people who do.
pub async fn collaborators(State(st): State<AppState>, user: AuthUser, Path(slug): Path<String>) -> ApiResult<Json<Collaborators>> {
    let game = load_game(&st.db, &slug, &user).await?;
    game.require_work(&user, "only the game's owner and collaborators can see who works on it")?;
    Ok(Json(collaborator_list(&st.db, &game, &user).await?))
}

async fn user_id(db: &SqlitePool, username: &str) -> ApiResult<i64> {
    sqlx::query_scalar("SELECT id FROM users WHERE username = ?")
        .bind(username)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| not_found(format!("no user called {username}")))
}

/// `PUT /games/{slug}/collaborators/{username}` (owner only).
pub async fn add_collaborator(
    State(st): State<AppState>,
    user: AuthUser,
    Path((slug, username)): Path<(String, String)>,
) -> ApiResult<Json<Collaborators>> {
    user.require_session()?;
    let game = load_game(&st.db, &slug, &user).await?;
    if game.owner_id != user.id {
        return Err(forbidden("only the game's owner can add collaborators"));
    }
    let target = user_id(&st.db, &username).await?;
    if target == game.owner_id {
        return Err(bad_request("you already own this game"));
    }
    sqlx::query("INSERT OR IGNORE INTO game_collaborators (game_id, user_id, added_at) VALUES (?, ?, ?)")
        .bind(game.id)
        .bind(target)
        .bind(now())
        .execute(&st.db)
        .await?;
    tracing::info!(game = %slug, collaborator = %username, by = %user.username, "added collaborator");
    Ok(Json(collaborator_list(&st.db, &game, &user).await?))
}

/// `DELETE /games/{slug}/collaborators/{username}`: the owner removes someone, or a collaborator
/// leaves. Their publish tokens for the game stop working too, because access is checked on
/// every request.
pub async fn remove_collaborator(
    State(st): State<AppState>,
    user: AuthUser,
    Path((slug, username)): Path<(String, String)>,
) -> ApiResult<Json<OkResponse>> {
    user.require_session()?;
    let game = load_game(&st.db, &slug, &user).await?;
    let target = user_id(&st.db, &username).await?;
    if game.owner_id != user.id && target != user.id {
        return Err(forbidden("only the game's owner can remove collaborators"));
    }
    let res = sqlx::query("DELETE FROM game_collaborators WHERE game_id = ? AND user_id = ?").bind(game.id).bind(target).execute(&st.db).await?;
    if res.rows_affected() == 0 {
        return Err(not_found(format!("{username} isn't a collaborator on {slug}")));
    }
    tracing::info!(game = %slug, collaborator = %username, by = %user.username, "removed collaborator");
    Ok(Json(OkResponse { ok: true }))
}

/// The client reports how long a play session lasted when the game exits.
pub async fn report_playtime(
    State(st): State<AppState>,
    user: AuthUser,
    Path(slug): Path<String>,
    Json(req): Json<PlaytimeReport>,
) -> ApiResult<Json<OkResponse>> {
    let game = load_game(&st.db, &slug, &user).await?;
    let seconds = req.seconds.clamp(0, 2 * 86400);
    sqlx::query(
        "INSERT INTO playtime (user_id, game_id, seconds, last_played_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (user_id, game_id) DO UPDATE SET seconds = seconds + ?3, last_played_at = ?4",
    )
    .bind(user.id)
    .bind(game.id)
    .bind(seconds)
    .bind(now())
    .execute(&st.db)
    .await?;
    Ok(Json(OkResponse { ok: true }))
}

#[cfg(test)]
mod tests {
    use super::next_version;

    #[test]
    fn bumps_versions() {
        assert_eq!(next_version(None).unwrap(), "0.1.0");
        assert_eq!(next_version(Some("0.4.9")).unwrap(), "0.4.10");
        assert_eq!(next_version(Some("7")).unwrap(), "8");
        assert!(next_version(Some("1.0-beta")).is_err());
    }
}
