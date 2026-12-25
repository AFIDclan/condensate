/** Anything `JSON.stringify` can write, or raw bytes. */
export type Payload = unknown;

export interface User {
  username: string;
  displayName: string;
}

export interface Member extends User {
  /** 1 is the host; everyone else gets 2, 3, ... in the order they joined. */
  id: number;
  isHost: boolean;
  isMe: boolean;
  /** Connected to voice chat, which the Condensate app runs. */
  voice: boolean;
}

export type LobbyData = Record<string, unknown>;

export interface Lobby {
  id: string;
  members: Member[];
  maxMembers: number;
  inviteOnly: boolean;
  /** Set by the host with `setLobbyData`; everyone can read it. */
  data: LobbyData;
}

export interface LobbySummary {
  id: string;
  host: User;
  members: number;
  maxMembers: number;
  data: LobbyData;
}

export interface Friend extends User {
  status: "online" | "in_game" | "offline";
  /** Id of the game they're playing, if any. */
  game: string | null;
  /** A lobby of theirs in this game that you can join, if any. */
  lobby: string | null;
}

export interface Message<T = any> {
  /** The sender's member id. */
  from: number;
  /** The sender, unless they have already left. */
  member: Member | undefined;
  /** What they sent. Raw bytes arrive as a `Uint8Array`. */
  data: T;
  channel: number;
}

export interface SendOptions {
  /**
   * Default true: always arrives, in order. False suits things sent many times a second, like
   * positions: a late or lost message is skipped instead of holding up newer ones.
   */
  reliable?: boolean;
  /** 0-255. Unreliable messages are only ordered within their channel. */
  channel?: number;
}

export type Status = "disconnected" | "connecting" | "connected";

/** Everything about the current connection. Replaced, never changed in place. */
export interface State {
  status: Status;
  user: User | null;
  lobby: Lobby | null;
  /** You in the lobby. */
  me: Member | null;
  isHost: boolean;
  /** A feedback recording is running: voice chat and screenshots go to the developer. */
  recording: boolean;
  /** Why connecting failed or the connection was lost. */
  error: string | null;
}

export interface Events {
  /** Anything in `state` changed. */
  change: State;
  connected: User;
  disconnected: string;
  lobbyJoined: Lobby;
  /** `left`, `host_left`, `kicked` or `disconnected`. */
  lobbyLeft: string;
  memberJoined: Member;
  memberLeft: Member;
  lobbyData: LobbyData;
  message: Message;
  /** The player clicked Join on a friend, or accepted an invite, in Condensate (a lobby id). */
  joinRequested: string;
  recording: { on: boolean; by: string };
  screenshot: void;
  /** Something went wrong outside of a call you made. */
  error: Error;
}
