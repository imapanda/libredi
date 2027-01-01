import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  type RouterHistory,
} from "@tanstack/react-router";
import { Layout } from "./Layout.tsx";
import { AboutPage } from "./routes/AboutPage.tsx";
import { AlertsPage } from "./routes/AlertsPage.tsx";
import { AuditPage } from "./routes/AuditPage.tsx";
import { DashboardPage } from "./routes/DashboardPage.tsx";
import { EndpointsPage } from "./routes/EndpointsPage.tsx";
import { FlowsPage } from "./routes/FlowsPage.tsx";
import { MessagePage } from "./routes/MessagePage.tsx";
import { MessagesPage } from "./routes/MessagesPage.tsx";
import { NotFoundPage } from "./routes/NotFoundPage.tsx";
import { PartnersPage } from "./routes/PartnersPage.tsx";
import { PromotionPage } from "./routes/PromotionPage.tsx";
import { SamplePage } from "./routes/SamplePage.tsx";
import { TokensPage } from "./routes/TokensPage.tsx";
import { UsagePage } from "./routes/UsagePage.tsx";
import { environmentSearch, messagesSearch, parseSearch, stringifySearch } from "./search.ts";

const rootRoute = createRootRoute({ component: Layout, notFoundComponent: NotFoundPage });
const dashboardRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: DashboardPage,
});
const messagesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/messages",
  validateSearch: messagesSearch,
  component: MessagesPage,
});
const messageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/messages/$id",
  component: MessagePage,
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
  validateSearch: environmentSearch,
  component: AlertsPage,
});
const samplesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/samples",
  component: SamplePage,
});
const auditRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/audit",
  component: AuditPage,
});
const promotionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/flows/$id/promotion",
  component: PromotionPage,
});
const usageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/usage",
  component: UsagePage,
});
const tokensRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/tokens",
  component: TokensPage,
});

const mappingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/mappings",
  // Loaded when first opened: it brings JSONata, YAML and the check of the mapping contract.
  component: lazyRouteComponent(
    () => import("./features/mappings/MappingEditorPage.tsx"),
    "MappingEditorPage",
  ),
});

const aboutRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/about",
  component: AboutPage,
});

const routeTree = rootRoute.addChildren([
  dashboardRoute,
  messagesRoute,
  messageRoute,
  partnersRoute,
  endpointsRoute,
  flowsRoute,
  promotionRoute,
  mappingsRoute,
  alertsRoute,
  samplesRoute,
  auditRoute,
  usageRoute,
  tokensRoute,
  aboutRoute,
]);

/** Code-based routes: no file-based route generation step to keep in sync. */
export function createAppRouter(history?: RouterHistory) {
  return createRouter({
    routeTree,
    parseSearch,
    stringifySearch,
    ...(history === undefined ? {} : { history }),
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
