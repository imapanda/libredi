import {
  createRootRoute,
  createRoute,
  createRouter,
  type RouterHistory,
} from "@tanstack/react-router";
import { Layout } from "./Layout.tsx";
import { AlertsPage } from "./routes/AlertsPage.tsx";
import { AuditPage } from "./routes/AuditPage.tsx";
import { DashboardPage } from "./routes/DashboardPage.tsx";
import { EndpointsPage } from "./routes/EndpointsPage.tsx";
import { FlowsPage } from "./routes/FlowsPage.tsx";
import { MessagesPage } from "./routes/MessagesPage.tsx";
import { NotFoundPage } from "./routes/NotFoundPage.tsx";
import { PartnersPage } from "./routes/PartnersPage.tsx";
import { TokensPage } from "./routes/TokensPage.tsx";

const rootRoute = createRootRoute({ component: Layout, notFoundComponent: NotFoundPage });
const dashboardRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: DashboardPage,
});
const messagesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/messages",
  component: MessagesPage,
});
const partnersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/partners",
  component: PartnersPage,
});
const endpointsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/endpoints",
  component: EndpointsPage,
});
const flowsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/flows",
  component: FlowsPage,
});
const alertsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/alerts",
  component: AlertsPage,
});
const auditRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/audit",
  component: AuditPage,
});
const tokensRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/tokens",
  component: TokensPage,
});

const routeTree = rootRoute.addChildren([
  dashboardRoute,
  messagesRoute,
  partnersRoute,
  endpointsRoute,
  flowsRoute,
  alertsRoute,
  auditRoute,
  tokensRoute,
]);

/** Code-based routes: no file-based route generation step to keep in sync. */
export function createAppRouter(history?: RouterHistory) {
  return createRouter({ routeTree, ...(history === undefined ? {} : { history }) });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
