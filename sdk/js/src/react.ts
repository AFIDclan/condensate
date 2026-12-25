import { createContext, createElement, ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Condensate, CondensateOptions } from "./index.js";
import type { Events, Friend, LobbySummary, Message, State } from "./types.js";

const Context = createContext<Condensate | null>(null);

export interface CondensateProviderProps extends CondensateOptions {
  /** Use this client instead of making one. You connect it yourself. */
  client?: Condensate;
  children?: ReactNode;
}

/** Connects to Condensate for the components inside. Put it around your game. */
export function CondensateProvider({ client: given, children, ...options }: CondensateProviderProps) {
  const [made] = useState(() => given ?? new Condensate(options));
  const client = given ?? made;
  useEffect(() => {
    if (given) return;
    client.connect().catch(() => {}); // `useCondensate().error` has it
    return () => client.disconnect();
  }, [client, given]);
  return createElement(Context.Provider, { value: client }, children);
}

/** The client itself, for calling from code that shouldn't re-render (a game loop, say). */
export function useCondensateClient(): Condensate {
  const client = useContext(Context);
  if (!client) throw new Error("Put <CondensateProvider> around the components that use Condensate.");
  return client;
}

type Actions = Pick<
  Condensate,
  "connect" | "createLobby" | "joinLobby" | "leaveLobby" | "invite" | "setLobbyData" | "kick" | "broadcast" | "send" | "setFeedback" | "takeScreenshot"
>;

/**
 * Who's playing, the lobby and its members, and everything you can do. Re-renders when any of it
 * changes (not on messages: see `useMessage`).
 */
export function useCondensate(): State & Actions & { client: Condensate } {
  const client = useCondensateClient();
  const state = useSyncExternalStore(
    useCallback((changed: () => void) => client.on("change", changed), [client]),
    () => client.state,
    () => client.state,
  );
  const actions = useMemo<Actions>(
    () => ({
      connect: client.connect.bind(client),
      createLobby: client.createLobby.bind(client),
      joinLobby: client.joinLobby.bind(client),
      leaveLobby: client.leaveLobby.bind(client),
      invite: client.invite.bind(client),
      setLobbyData: client.setLobbyData.bind(client),
      kick: client.kick.bind(client),
      broadcast: client.broadcast.bind(client),
      send: client.send.bind(client),
      setFeedback: client.setFeedback.bind(client),
      takeScreenshot: client.takeScreenshot.bind(client),
    }),
    [client],
  );
  return { ...state, ...actions, client };
}

/** Run `handler` on an event. It can use current props and state: it needs no dependency list. */
export function useCondensateEvent<K extends keyof Events>(event: K, handler: (value: Events[K]) => void): void {
  const client = useCondensateClient();
  const latest = useRef(handler);
  useLayoutEffect(() => {
    latest.current = handler;
  });
  useEffect(() => client.on(event, (value) => latest.current(value)), [client, event]);
}

/** Run `handler` on every message from another player. */
export function useMessage<T = any>(handler: (message: Message<T>) => void): void {
  useCondensateEvent("message", handler);
}

function usePolled<T>(load: (client: Condensate) => Promise<T[]>, seconds: number): [T[], () => void] {
  const client = useCondensateClient();
  const connected = useSyncExternalStore(
    useCallback((changed: () => void) => client.on("change", changed), [client]),
    () => client.state.status === "connected",
    () => false,
  );
  const [items, setItems] = useState<T[]>([]);
  const latest = useRef(0);
  const refresh = useCallback(() => {
    const mine = ++latest.current;
    load(client).then((r) => mine === latest.current && setItems(r), () => {});
  }, [client, load]);
  useEffect(() => {
    if (!connected) return setItems([]);
    refresh();
    const timer = setInterval(refresh, seconds * 1000);
    return () => {
      clearInterval(timer);
      latest.current++;
    };
  }, [connected, refresh, seconds]);
  return [items, refresh];
}

const loadLobbies = (c: Condensate): Promise<LobbySummary[]> => c.listLobbies();
const loadFriends = (c: Condensate): Promise<Friend[]> => c.listFriends();

/** Lobbies you can join, checked every few seconds, and a function that checks now. */
export function useLobbies(seconds = 5): [LobbySummary[], () => void] {
  return usePolled(loadLobbies, seconds);
}

/** Your friends and what they're doing, checked every few seconds, and a function that checks now. */
export function useFriends(seconds = 5): [Friend[], () => void] {
  return usePolled(loadFriends, seconds);
}
