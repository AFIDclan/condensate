-- People who work on a game with its owner: they can publish, edit the store page, read feedback
-- recordings, and pull and push the source. Only the owner can add people.
CREATE TABLE game_collaborators (
    game_id  INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (game_id, user_id)
);
CREATE INDEX game_collaborators_user ON game_collaborators(user_id);
