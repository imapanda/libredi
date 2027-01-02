import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  type RouterHistory,
} from "@tanstack/react-router";
import { ErrorPage } from "./ErrorPage.tsx";
import { Layout } from "./Layout.tsx";
import { DashboardPage } from "./routes/DashboardPage.tsx";
import { MessagesPage } from "./routes/MessagesPage.tsx";
import { NotFoundPage } from "./routes/NotFoundPage.tsx";
import { environmentSearch, messagesSearch, parseSearch, stringifySearch } from "./search.ts";

/*
 * The dashboard, the list of messages and what every page shares come first; each other page is
 * loaded when it is opened, or a little before, when its link is pointed at or has the focus. A
 * page whose file is gone (the console was upgraded meanwhile) reloads the console once, and so does
 * a part of a page loaded in the same way.
 */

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
  component: lazyRouteComponent(() => import("./routes/MessagePage.tsx"), "MessagePage"),
});
const partnersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/partners",
  component: lazyRouteComponent(() => import("./routes/PartnersPage.tsx"), "PartnersPage"),
});
const endpointsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/endpoints",
  component: lazyRouteComponent(() => import("./routes/EndpointsPage.tsx"), "EndpointsPage"),
});
const flowsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/flows",
  component: lazyRouteComponent(() => import("./routes/FlowsPage.tsx"), "FlowsPage"),
});
const alertsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/alerts",
  validateSearch: environmentSearch,
  component: lazyRouteComponent(() => import("./routes/AlertsPage.tsx"), "AlertsPage"),
});
const samplesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/samples",
  component: lazyRouteComponent(() => import("./routes/SamplePage.tsx"), "SamplePage"),
});
const auditRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/audit",
  component: lazyRouteComponent(() => import("./routes/AuditPage.tsx"), "AuditPage"),
});
const promotionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/flows/$id/promotion",
  component: lazyRouteComponent(() => import("./routes/PromotionPage.tsx"), "PromotionPage"),
});
const usageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/usage",
  component: lazyRouteComponent(() => import("./routes/UsagePage.tsx"), "UsagePage"),
});
const tokensRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/tokens",
  component: lazyRouteComponent(() => import("./routes/TokensPage.tsx"), "TokensPage"),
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
  component: lazyRouteComponent(() => import("./routes/AboutPage.tsx"), "AboutPage"),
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
    defaultPreload: "intent",
    defaultErrorComponent: ErrorPage,
    ...(history === undefined ? {} : { history }),
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
