pub mod accounts;
mod chunks;
pub mod games;
pub mod images;
pub mod social;

use axum::extract::{DefaultBodyLimit, State};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use condensate_core::api::ServerInfo;
use axum::http::header::CACHE_CONTROL;
use axum::http::HeaderValue;
use tower_http::services::ServeDir;
use tower_http::set_header::SetResponseHeader;
use tower_http::trace::TraceLayer;

use crate::error::ApiResult;
use crate::state::AppState;

pub fn router(state: AppState) -> Router {
    let api = Router::new()
        .route("/server", get(server_info))
        // accounts
        .route("/auth/register", post(accounts::register))
        .route("/auth/login", post(accounts::login))
        .route("/auth/reset-password", post(accounts::reset_password))
        .route("/auth/logout", post(accounts::logout))
        .route("/me", get(accounts::me).patch(accounts::update_me))
        .route("/me/password", post(accounts::change_password))
        .route("/users/{username}", get(accounts::profile))
        .route("/invites", get(accounts::list_invites).post(accounts::create_invite))
        .route("/tokens", get(accounts::list_tokens).post(accounts::create_token))
        .route("/tokens/{id}", delete(accounts::revoke_token))
        // games
        .route("/games", get(games::search).post(games::create))
        .route("/games/{slug}", get(games::detail).patch(games::update))
        .route("/games/{slug}/versions", get(games::versions).post(games::publish))
        .route("/games/{slug}/builds/{platform}", get(games::latest_build))
        .route("/library", get(games::library))
        .route("/library/{slug}", put(games::library_add).delete(games::library_remove))
        .route("/me/games", get(games::my_games))
        .route("/games/{slug}/versions/{version}", delete(games::delete_version))
        .route("/games/{slug}/collaborators", get(games::collaborators))
        .route("/games/{slug}/collaborators/{username}", put(games::add_collaborator).delete(games::remove_collaborator))
        .route("/games/{slug}/playtime", post(games::report_playtime))
        // images
        .route("/images", put(images::upload))
        // social
        .route("/users", get(social::search_users))
        .route("/friends", get(social::list_friends))
        .route("/friends/{username}", put(social::add_friend).delete(social::remove_friend))
        .route("/conversations", get(social::conversations))
        .route("/messages/{username}", get(social::history).post(social::send))
        .route("/messages/{username}/read", post(social::mark_read))
        .route("/ws", get(crate::hub::ws))
        .route("/play", get(crate::play::ws))
        // feedback recordings
        .route("/games/{slug}/feedback", get(crate::feedback::list))
        .route("/feedback/{id}", get(crate::feedback::get).delete(crate::feedback::delete))
        .route("/feedback/{id}/transcript", get(crate::feedback::transcript))
        .route("/feedback/{id}/transcribe", post(crate::feedback::retranscribe))
        .route("/feedback/{id}/shots", post(crate::feedback::upload_shot))
        .route("/feedback/{id}/files/{file}", get(crate::feedback::file))
        // chunks
        .route("/chunks/missing", post(chunks::missing))
        .route("/chunks/{hash}", get(chunks::download).put(chunks::upload));

    // Public files such as the app installer: <data>/downloads/*, no login needed.
    // "no-cache": a browser asks whether its copy is still current before using it, so a
    // replaced installer or page is never served stale.
    let downloads = SetResponseHeader::overriding(
        ServeDir::new(state.config.data_dir.join("downloads")),
        CACHE_CONTROL,
        HeaderValue::from_static("no-cache"),
    );

    Router::new()
        .route("/", get(|| async { "Condensate server\n" }))
        .nest_service("/download", downloads)
        .route("/images/{id}", get(images::serve))
        .nest("/git", crate::git::router())
        .nest("/api/v1", api)
        .layer(DefaultBodyLimit::max(64 * 1024 * 1024))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn server_info(State(st): State<AppState>) -> ApiResult<Json<ServerInfo>> {
    Ok(Json(ServerInfo {
        name: st.config.name.clone(),
        server_version: env!("CARGO_PKG_VERSION").into(),
        direct_url: st.direct.url().filter(|_| st.direct.cert.is_some()),
        direct_cert: st.direct.cert.clone(),
        needs_invite: true,
    }))
}
