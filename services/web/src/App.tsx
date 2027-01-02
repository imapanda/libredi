import { ApiError } from "@libredi/api-client";
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type RouterHistory, RouterProvider } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { I18nProvider, type Language, useI18n } from "./i18n/i18n.tsx";
import { LoginPage } from "./LoginPage.tsx";
import { readAgainAfter } from "./recovery.ts";
import { createAppRouter } from "./router.tsx";
import { rememberMessagesSearch } from "./search.ts";
import { type ApiToken, SessionProvider, useSession } from "./session.tsx";

export interface AppProps {
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly history?: RouterHistory;
  readonly language?: Language;
  readonly initialMe?: ApiToken;
}

/** Shows the sign-in page until a token is accepted, then the routed console. */
function Gate({ history }: { history: RouterHistory | undefined }) {
  const { status, expire, retry, signOut } = useSession();
  const { t } = useI18n();
  const [queryClient] = useState(() => {
    // A 401 anywhere means the token was revoked or expired meanwhile: back to sign-in.
    const onError = (error: unknown) => {
      if (error instanceof ApiError && error.status === 401) expire();
    };
    return new QueryClient({
      queryCache: new QueryCache({ onError }),
      mutationCache: new MutationCache({ onError }),
      defaultOptions: {
        queries: {
          // The client of the api makes a read again when that can help, and when the api says
          // (packages/api-client/src/retry.ts): once more here would multiply the calls.
          retry: false,
          // A page that could not be read because the api was not able to answer reads again by
          // itself: whoever left it open finds it up to date once the api is back.
          refetchInterval: (query) => readAgainAfter(query.state.error),
        },
      },
    });
  });
  const [router] = useState(() => createAppRouter(history));
  // Nothing fetched for one token may be shown to the next one.
  useEffect(() => {
    if (status !== "anonymous") return;
    queryClient.clear();
    rememberMessagesSearch({});
  }, [status, queryClient]);

  // Signed out, or the session ended: not the first page of a visit.
  const signedIn = useRef(false);
  useEffect(() => {
    if (status === "signed-in") signedIn.current = true;
  }, [status]);

  if (status === "anonymous") return <LoginPage returned={signedIn.current} />;
  if (status === "restoring") return <p role="status">{t("dashboard.loading")}</p>;
  if (status === "unreachable") {
    return (
      <main id="content" className="login">
        <p role="alert">{t("session.unreachable")}</p>
        <button type="button" onClick={retry}>
          {t("session.retry")}
        </button>{" "}
        <button type="button" onClick={signOut}>
          {t("nav.signOut")}
        </button>
      </main>
    );
  }
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}

export function App({ baseUrl, fetch, history, language, initialMe }: AppProps) {
  return (
    <I18nProvider {...(language === undefined ? {} : { language })}>
      <SessionProvider
        {...(baseUrl === undefined ? {} : { baseUrl })}
        {...(fetch === undefined ? {} : { fetch })}
        {...(initialMe === undefined ? {} : { initialMe })}
      >
        <Gate history={history} />
      </SessionProvider>
    </I18nProvider>
  );
}
