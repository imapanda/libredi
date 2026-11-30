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
export type SessionStatus = "anonymous" | "restoring" | "signed-in";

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
}

const SessionContext = createContext<Session | undefined>(undefined);

export function storedToken(): string | undefined {
  return readSetting(TOKEN_KEY, "session") ?? readSetting(TOKEN_KEY, "local");
}

export interface SessionProviderProps {
  readonly children: ReactNode;
  /** Base URL of the api: /api behind the proxy. */
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  /** The token record of an already signed-in user, read before the first render. */
  readonly initialMe?: ApiToken;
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

  const api = useMemo(
    () =>
      createApiClient({ baseUrl, token: () => token, ...(fetch === undefined ? {} : { fetch }) }),
    [baseUrl, fetch, token],
  );

  const signOut = useCallback(() => {
    writeSetting(TOKEN_KEY, undefined, "session");
    writeSetting(TOKEN_KEY, undefined, "local");
    setToken(undefined);
    setMe(undefined);
  }, []);

  const expire = useCallback(() => {
    signOut();
    setEnded("expired");
  }, [signOut]);

  // A token saved by an earlier visit: check it is still valid before showing anything.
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
        else signOut();
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, token, me, expire, signOut]);

  const signIn = useCallback(
    async (candidate: string, remember: boolean) => {
      const probe = createApiClient({
        baseUrl,
        token: candidate,
        ...(fetch === undefined ? {} : { fetch }),
      });
      const record = await probe.getCurrentToken();
      signOut();
      writeSetting(TOKEN_KEY, candidate, remember ? "local" : "session");
      setToken(candidate);
      setMe(record);
      setEnded(undefined);
    },
    [baseUrl, fetch, signOut],
  );

  const status: SessionStatus =
    me !== undefined ? "signed-in" : token !== undefined ? "restoring" : "anonymous";
  const value = useMemo<Session>(
    () => ({ api, status, ended, me, signIn, signOut, expire }),
    [api, status, ended, me, signIn, signOut, expire],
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
