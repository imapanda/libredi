import {
  createRootRoute,
  createRoute,
  createRouter,
  type RouterHistory,
} from "@tanstack/react-router";
import { Layout } from "./Layout.tsx";
import { DashboardPage } from "./routes/DashboardPage.tsx";
import { NotFoundPage } from "./routes/NotFoundPage.tsx";
import { TokensPage } from "./routes/TokensPage.tsx";

const rootRoute = createRootRoute({ component: Layout, notFoundComponent: NotFoundPage });
const dashboardRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: DashboardPage,
});
const tokensRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/tokens",
  component: TokensPage,
});

const routeTree = rootRoute.addChildren([dashboardRoute, tokensRoute]);

/** Code-based routes: no file-based route generation step to keep in sync. */
export function createAppRouter(history?: RouterHistory) {
  return createRouter({ routeTree, ...(history === undefined ? {} : { history }) });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
