/**
 * Call once in the main process, before creating windows. Pages can then use
 * `condensate-multiplayer` with no other setup.
 */
export declare function setupCondensate(options?: {
  /** The session your windows use, if not the default one. */
  session?: unknown;
}): void;
