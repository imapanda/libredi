import { ApiError, createApiClient, type LibrediApi } from "@libredi/api-client";
import type { Components } from "@libredi/contracts/api";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { READ_AGAIN_MS } from "./recovery.ts";
import { forgetOrders } from "./replay-keys.ts";
import { readSetting, writeSetting } from "./storage.ts";

export type ApiToken = Components["schemas"]["ApiToken"];
export type Role = Components["schemas"]["Role"];

const ROLES: readonly Role[] = ["viewer", "operator", "admin"];
const TOKEN_KEY = "libredi.token";

export function roleAllows(granted: Role, required: Role): boolean {
  return ROLES.indexOf(granted) >= ROLES.indexOf(required);
}

/**
 * The signed-in state. The token is kept in sessionStorage (gone when the tab closes), or in
 * localStorage when the user asks to stay signed in. The api only knows bearer tokens, so there
 * is no cookie, and therefore no cross-site request forgery to defend against.
 */
export type SessionStatus = "anonymous" | "restoring" | "unreachable" | "signed-in";

export interface Session {
  readonly api: LibrediApi;
  readonly status: SessionStatus;
  /** Why the last session ended, to tell the user on the sign-in page. */
  readonly ended: "expired" | undefined;
  /** The caller's token record, once signed in. */
  readonly me: ApiToken | undefined;
  readonly signIn: (token: string, remember: boolean) => Promise<void>;
  readonly signOut: () => void;
  /** Ends the session because the api refused the token (revoked or expired meanwhile). */
  readonly expire: () => void;
  /** Checks a saved token again, after the api could not be reached. */
  readonly retry: () => void;
}

const SessionContext = createContext<Session | undefined>(undefined);

/** A token kept on the device, with the date it expires: it is forgotten at that date. */
interface RememberedToken {
  readonly token: string;
  readonly expiresAt: string;
}

/** Remembered tokens are kept at most this long, even when the token itself lives longer. */
const REMEMBER_MAX_MS = 30 * 24 * 60 * 60 * 1000;

function rememberedToken(now: number): string | undefined {
  const raw = readSetting(TOKEN_KEY, "local");
  if (raw === undefined) return undefined;
  try {
    const saved = JSON.parse(raw) as Partial<RememberedToken>;
    const expires = Date.parse(saved.expiresAt ?? "");
    if (typeof saved.token === "string" && expires > now) return saved.token;
  } catch {
    // Not what this version writes: forget it.
  }
  writeSetting(TOKEN_KEY, undefined, "local");
  return undefined;
}

/** The token of this tab (sessionStorage), else one remembered on the device and not expired. */
export function storedToken(now: number = Date.now()): string | undefined {
  return readSetting(TOKEN_KEY, "session") ?? rememberedToken(now);
}

/** When a remembered token is forgotten: its expiry, but never more than 30 days from now. */
export function rememberUntil(record: ApiToken, now: number = Date.now()): string {
  const cap = now + REMEMBER_MAX_MS;
  const expires = record.expiresAt === null ? cap : Math.min(Date.parse(record.expiresAt), cap);
  return new Date(expires).toISOString();
}

export interface SessionProviderProps {
  readonly children: ReactNode;
  /** Base URL of the api: /api behind the proxy. */
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  /** The token record of an already signed-in user, read before the first render. */
  readonly initialMe?: ApiToken;
}

/**
 * Says `Libredi-Client: console` on every call, so that the audit log shows what came from the
 * console. Informative only: the token is what proves who.
 */
export function consoleFetch(base: typeof fetch = globalThis.fetch): typeof fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("libredi-client", "console");
    return base(input, { ...init, headers });
  };
}

export function SessionProvider({
  children,
  baseUrl = "/api",
  fetch,
  initialMe,
}: SessionProviderProps) {
  const [token, setToken] = useState<string | undefined>(() => storedToken());
  const [me, setMe] = useState<ApiToken | undefined>(initialMe);
  const [ended, setEnded] = useState<"expired" | undefined>(undefined);
  const [unreachable, setUnreachable] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const api = useMemo(
    () => createApiClient({ baseUrl, token: () => token, fetch: consoleFetch(fetch) }),
    [baseUrl, fetch, token],
  );

  const signOut = useCallback(() => {
    // A tab with a token of its own leaves the one of the device to the tabs that have it.
    const own = readSetting(TOKEN_KEY, "session") !== undefined;
    writeSetting(TOKEN_KEY, undefined, own ? "session" : "local");
    forgetOrders();
    setToken(undefined);
    setMe(undefined);
    setUnreachable(false);
  }, []);

  // Signing out forgets the token of the device: the other tabs that had it from there are signed
  // out too. Not by a sign-in, which writes another token at once, nor a tab that has its own.
  useEffect(() => {
    const forgotten = (event: StorageEvent) => {
      if (event.key !== TOKEN_KEY || event.newValue !== null) return;
      if (readSetting(TOKEN_KEY, "local") !== undefined) return;
      if (readSetting(TOKEN_KEY, "session") !== undefined) return;
      setToken(undefined);
      setMe(undefined);
      setUnreachable(false);
    };
    globalThis.addEventListener("storage", forgotten);
    return () => globalThis.removeEventListener("storage", forgotten);
  }, []);

  const expire = useCallback(() => {
    signOut();
    setEnded("expired");
  }, [signOut]);

  // A token saved by an earlier visit: check it is still valid before showing anything. Only an
  // explicit 401 ends the session; a network error keeps the token and offers to try again.
  useEffect(() => {
    if (token === undefined || me !== undefined) return;
    let cancelled = false;
    api.getCurrentToken().then(
      (record) => {
        if (!cancelled) setMe(record);
      },
      (error: unknown) => {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 401) expire();
        else setUnreachable(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, token, me, expire, attempt]);

  // Asked again until the api answers: a console left open signs itself in once it is back. The page
  // stays as it is meanwhile, and the focus where it was.
  useEffect(() => {
    if (!unreachable) return;
    const timer = setInterval(() => setAttempt((count) => count + 1), READ_AGAIN_MS);
    return () => clearInterval(timer);
  }, [unreachable]);

  const retry = useCallback(() => {
    setUnreachable(false); // the page says that it is trying
    setAttempt((count) => count + 1);
  }, []);

  const signIn = useCallback(
    async (candidate: string, remember: boolean) => {
      const probe = createApiClient({
        baseUrl,
        token: candidate,
        ...(fetch === undefined ? {} : { fetch }),
      });
      const record = await probe.getCurrentToken();
      if (remember) {
        const saved: RememberedToken = { token: candidate, expiresAt: rememberUntil(record) };
        writeSetting(TOKEN_KEY, undefined, "session");
        writeSetting(TOKEN_KEY, JSON.stringify(saved), "local");
      } else {
        writeSetting(TOKEN_KEY, candidate, "session");
      }
      setToken(candidate);
      setMe(record);
      setEnded(undefined);
    },
    [baseUrl, fetch],
  );

  const status: SessionStatus =
    me !== undefined
      ? "signed-in"
      : token === undefined
        ? "anonymous"
        : unreachable
          ? "unreachable"
          : "restoring";
  const value = useMemo<Session>(
    () => ({ api, status, ended, me, signIn, signOut, expire, retry }),
    [api, status, ended, me, signIn, signOut, expire, retry],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): Session {
  const context = useContext(SessionContext);
  if (context === undefined) throw new Error("useSession must be used inside <SessionProvider>");
  return context;
}

/** The signed-in token; only for pages behind the sign-in guard. */
export function useMe(): ApiToken {
  const { me } = useSession();
  if (me === undefined) throw new Error("useMe needs a signed-in session");
  return me;
}
