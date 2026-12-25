import { FormEvent, useState } from "react";
import { api, errorMessage } from "../api";
import { TitleBar } from "../titlebar";
import { Wordmark } from "../App";

const DEFAULT_SERVER = "https://oort-cloud.tail4b4a9d.ts.net";

export default function Login({ server: initialServer, onDone }: { server: string; onDone: () => void }) {
  const [mode, setMode] = useState<"login" | "register" | "reset">("login");
  const [server, setServer] = useState(initialServer || DEFAULT_SERVER);
  const [showServer, setShowServer] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [invite, setInvite] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === "login") await api.login(server, username, password);
      else if (mode === "reset") await api.resetPassword(server, invite, password);
      else await api.register(server, username, password, invite);
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <TitleBar />
      <form className="login-card" onSubmit={submit}>
        <Wordmark />
        <div className="segmented">
          <button type="button" className={mode === "login" ? "on" : ""} onClick={() => setMode("login")}>
            Log in
          </button>
          <button type="button" className={mode === "register" ? "on" : ""} onClick={() => setMode("register")}>
            Create account
          </button>
        </div>
        {mode === "reset" ? (
          <>
            <p className="login-note">
              Type the invite code you made your account with. The friend who invited you can find it on their Account
              page, beside your name.
            </p>
            <label className="field">
              Invite code
              <input value={invite} onChange={(e) => setInvite(e.target.value)} placeholder="XXXX-XXXX-XXXX" autoFocus required />
            </label>
          </>
        ) : (
          <label className="field">
            Username
            <input value={username} onChange={(e) => setUsername(e.target.value)} autoFocus autoComplete="username" required />
          </label>
        )}
        <label className="field">
          {mode === "reset" ? "New password" : "Password"}
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={mode === "login" ? "current-password" : "new-password"}
            minLength={mode === "login" ? undefined : 8}
            required
          />
        </label>
        {mode === "register" && (
          <label className="field">
            Invite code
            <input value={invite} onChange={(e) => setInvite(e.target.value)} placeholder="XXXX-XXXX-XXXX" required />
          </label>
        )}
        {showServer && (
          <label className="field">
            Server
            <input value={server} onChange={(e) => setServer(e.target.value)} required />
          </label>
        )}
        {error && <div className="error">{error}</div>}
        <button className="btn" disabled={busy}>
          <span>{busy ? "…" : mode === "login" ? "Log in" : mode === "reset" ? "Set new password" : "Create account"}</span>
        </button>
        {mode !== "register" && (
          <button
            type="button"
            className="server-link"
            onClick={() => {
              setMode(mode === "reset" ? "login" : "reset");
              setPassword("");
              setError(null);
            }}
          >
            {mode === "reset" ? "Back to log in" : "Forgot password?"}
          </button>
        )}
        {!showServer && (
          <button type="button" className="server-link" onClick={() => setShowServer(true)}>
            Server: {server.replace(/^https?:\/\//, "")}
          </button>
        )}
      </form>
    </div>
  );
}
