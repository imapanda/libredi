import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { remoteContextOf, runWithContext, type TraceContext } from "./context.ts";
import { createLogger, errorFields, type Logger } from "./log.ts";
import {
  defaultRegistry,
  METRICS_CONTENT_TYPE,
  type Registry,
  registerProcessMetrics,
} from "./metrics.ts";
import { createOtlpHttpExporter } from "./otlp.ts";
import { getTracer, registerTracingMetrics, setTracer, Tracer } from "./tracing.ts";

/** What is worth watching about the HTTP side of a service, by method, route and status. */
export interface HttpObservation {
  readonly registry?: Registry;
  readonly tracer?: Tracer;
  /**
   * The paths the service serves, which label its metrics and name its spans. Any other path is
   * `other`: a label must never be made of what a client sends.
   */
  readonly routes?: readonly string[];
}

const HEALTH = "/healthz";

/** The routes that services named for their requests: see {@link nameRoute}. */
const namedRoutes = new WeakMap<IncomingMessage, string>();

/**
 * Names the route of a request, for its metrics and its span, when the service knows it by a
 * pattern (`/messages/:id`) that the path alone does not say. The pattern is the one the service
 * declares, **never the path**: a label is never made of what a client sends.
 */
export function nameRoute(request: IncomingMessage, pattern: string): void {
  namedRoutes.set(request, pattern);
}

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

/**
 * The label sets a count of requests keeps: some 50 routes of the api, a method or two each, a dozen
 * statuses. Every label is one the code declares.
 */
const MOST_REQUEST_SERIES = 5000;

const httpMetrics = new WeakMap<Registry, ReturnType<typeof createHttpMetrics>>();

function createHttpMetrics(registry: Registry) {
  return {
    requests: registry
      .counter(
        "libredi_http_requests_total",
        "HTTP requests answered, by method, route and status.",
        ["method", "route", "status"],
      )
      .atMost(MOST_REQUEST_SERIES),
    durations: registry.histogram(
      "libredi_http_request_duration_seconds",
      "Time to answer an HTTP request, by method and route.",
      ["method", "route"],
    ),
    inFlight: registry.gauge("libredi_http_requests_in_flight", "HTTP requests being handled."),
    dropped: registry.counter(
      "libredi_http_connections_dropped_total",
      "Connections closed as they came, because the server had as many as it may have.",
    ),
  };
}

/** The HTTP metrics of a registry, registered the first time. */
function httpMetricsOf(registry: Registry) {
  let metrics = httpMetrics.get(registry);
  if (metrics === undefined) {
    metrics = createHttpMetrics(registry);
    httpMetrics.set(registry, metrics);
  }
  return metrics;
}

/**
 * Registers the metrics that every service has: its process, its HTTP requests, its spans. Done by
 * `runService` at start, so that they are there before the first request.
 */
export function registerServiceMetrics(registry: Registry = defaultRegistry): void {
  registerProcessMetrics(registry);
  httpMetricsOf(registry);
  registerTracingMetrics(registry);
}

/**
 * Starts the count of an answer at 0, for the answers that a dashboard or an alert counts: Prometheus
 * sees no increase in a series that starts at 1, so that the first request after each start was missed.
 */
export function countFromZero(
  answer: { readonly method: string; readonly route: string; readonly status: string },
  registry: Registry = defaultRegistry,
): void {
  httpMetricsOf(registry).requests.inc(answer, 0);
}

/**
 * Runs `handle` for a request inside its trace context and records it: a server span (not for the
 * probes of the health check), the number of requests and their duration by route and status, and
 * the requests in flight. The context is the one of the `traceparent` header, if there is a valid
 * one, and carries the message and correlation ids of the `baggage` header.
 */
export function observeRequest(
  options: HttpObservation,
  request: IncomingMessage,
  response: ServerResponse,
  handle: () => Promise<void> | void,
): Promise<void> {
  const registry = options.registry ?? defaultRegistry;
  const tracer = options.tracer ?? getTracer();
  const { requests, durations, inFlight } = httpMetricsOf(registry);

  const path = (request.url ?? "").split("?", 1)[0] ?? "";
  const declared = path === HEALTH || options.routes?.includes(path) ? path : "other";
  // A client chooses the method it sends: only the standard ones are labels.
  const method = METHODS.has(request.method ?? "") ? (request.method as string) : "other";
  const remote = remoteContextOf(request.headers);
  const timer = process.hrtime.bigint();
  inFlight.inc();

  const span =
    path === HEALTH
      ? undefined
      : tracer.startSpan(`${method} ${declared}`, {
          kind: "server",
          attributes: { "http.request.method": method, "http.route": declared },
          ...(remote.parent === undefined ? {} : { parent: remote.parent }),
          ...(remote.messageId === undefined ? {} : { messageId: remote.messageId }),
          ...(remote.correlationId === undefined ? {} : { correlationId: remote.correlationId }),
        });
  // The health check has no span, and still no trace of its own to put in a log line.
  const context: TraceContext | undefined = span?.context;

  const done = new Promise<void>((resolve) => {
    response.once("close", () => {
      const route = namedRoutes.get(request) ?? declared;
      const aborted = !response.writableFinished;
      const status = aborted ? "aborted" : String(response.statusCode);
      requests.inc({ method, route, status });
      durations.observe({ method, route }, Number(process.hrtime.bigint() - timer) / 1e9);
      inFlight.dec();
      span?.setAttribute("http.route", route);
      span?.setAttribute("http.response.status_code", response.statusCode);
      if (aborted || response.statusCode >= 500) span?.setError(undefined, `HTTP ${status}`);
      span?.end();
      resolve();
    });
  });

  const run = context === undefined ? handle : () => runWithContext(context, handle);
  return Promise.resolve(run()).then(() => done);
}

/**
 * Makes a server observe its requests: whatever its `request` listeners are (the health server of
 * this package, or a server of the service's own), each one now runs inside {@link observeRequest}.
 * Call it once, before the server listens.
 */
export function instrumentServer(server: Server, options: HttpObservation = {}): void {
  const listeners = server.listeners("request") as ((
    request: IncomingMessage,
    response: ServerResponse,
  ) => unknown)[];
  server.removeAllListeners("request");
  const { dropped } = httpMetricsOf(options.registry ?? defaultRegistry);
  dropped.inc(undefined, 0);
  server.on("drop", () => dropped.inc());
  server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    void observeRequest(options, request, response, () => {
      for (const listener of listeners) listener.call(server, request, response);
    });
  });
}

/**
 * Serves the metrics of a registry at `/metrics`, on a port of its own. It is not a route of the
 * service: the service's port is behind the reverse proxy, and metrics are for whoever scrapes the
 * internal network.
 */
export function createMetricsServer(registry: Registry = defaultRegistry): Server {
  const server = createServer((request, response) => {
    const path = (request.url ?? "").split("?", 1)[0];
    if (path !== "/metrics") {
      response.writeHead(404, { "content-type": "text/plain" }).end("not found\n");
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { allow: "GET, HEAD", "content-type": "text/plain" }).end();
      return;
    }
    const body = registry.render();
    response.writeHead(200, {
      "content-type": METRICS_CONTENT_TYPE,
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
    });
    response.end(request.method === "HEAD" ? undefined : body);
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  return server;
}

/** The port of METRICS_PORT; none, when it is not set. A wrong value stops the service at start. */
export function readMetricsPort(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env["METRICS_PORT"];
  if (raw === undefined || raw === "") return undefined;
  const port = /^\d{1,5}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`METRICS_PORT must be an integer between 1 and 65535, got "${raw}"`);
  }
  return port;
}

function ratio(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const value = /^(0|1|0?\.\d+|1\.0+)$/.test(raw) ? Number(raw) : Number.NaN;
  if (Number.isNaN(value)) {
    throw new Error(`OTEL_TRACES_SAMPLER_ARG must be a number from 0 to 1, got "${raw}"`);
  }
  return value;
}

function headersOf(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const pair of (raw ?? "").split(",")) {
    const equals = pair.indexOf("=");
    if (equals > 0) headers[pair.slice(0, equals).trim()] = pair.slice(equals + 1).trim();
  }
  return headers;
}

/**
 * The tracer that the standard OpenTelemetry variables ask for: spans go to the collector of
 * OTEL_EXPORTER_OTLP_ENDPOINT (or OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) as OTLP over HTTP with JSON;
 * OTEL_SERVICE_NAME names the service, OTEL_TRACES_SAMPLER_ARG is the share of new traces that are
 * recorded, OTEL_EXPORTER_OTLP_HEADERS are sent with each request, OTEL_SDK_DISABLED=true turns it
 * off. Without an endpoint no span is kept: the work still has its trace context, so the logs and
 * the calls to other services carry the ids.
 */
export function tracerFromEnv(
  service: string,
  env: NodeJS.ProcessEnv = process.env,
  registry?: Registry,
): Tracer {
  const sampleRatio = ratio(env["OTEL_TRACES_SAMPLER_ARG"]);
  const options = {
    ...(sampleRatio === undefined ? {} : { sampleRatio }),
    ...(registry === undefined ? {} : { registry }),
  };
  const endpoint = env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"] || env["OTEL_EXPORTER_OTLP_ENDPOINT"];
  if (env["OTEL_SDK_DISABLED"] === "true" || endpoint === undefined || endpoint === "") {
    return new Tracer(options);
  }
  const protocol = env["OTEL_EXPORTER_OTLP_PROTOCOL"];
  if (protocol !== undefined && protocol !== "" && protocol !== "http/json") {
    throw new Error(
      `OTEL_EXPORTER_OTLP_PROTOCOL must be http/json, the only one supported, got "${protocol}"`,
    );
  }
  if (!/^https?:\/\/[^\s]+$/.test(endpoint)) {
    throw new Error(`The OpenTelemetry endpoint must be an http or https URL, got "${endpoint}"`);
  }
  return new Tracer({
    ...options,
    exporter: createOtlpHttpExporter({
      endpoint,
      service: env["OTEL_SERVICE_NAME"] || service,
      headers: headersOf(env["OTEL_EXPORTER_OTLP_HEADERS"]),
    }),
  });
}

export interface Observability {
  readonly logger: Logger;
  readonly tracer: Tracer;
  readonly registry: Registry;
  /** Stops the metrics server, sends the spans that wait. Never throws. */
  stop(): Promise<void>;
}

/**
 * What `runService` sets up for a service: the process metrics, the tracer of the environment,
 * and, when METRICS_PORT is set, the metrics server. A failure of the metrics server is logged,
 * and does not stop the service.
 */
export async function startObservability(
  service: string,
  env: NodeJS.ProcessEnv = process.env,
  registry: Registry = defaultRegistry,
  /** The longest `stop` waits for the collector, in milliseconds. */
  stopTimeoutMs = 2000,
): Promise<Observability> {
  const logger = createLogger({ service });
  registerServiceMetrics(registry);
  const tracer = tracerFromEnv(service, env, registry);
  setTracer(tracer);
  const port = readMetricsPort(env);
  let metrics: Server | undefined;
  if (port !== undefined) {
    const server = createMetricsServer(registry);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "0.0.0.0", () => {
          server.off("error", reject);
          resolve();
        });
      });
      metrics = server;
      logger.info("serving metrics", { metricsPort: port });
    } catch (error) {
      logger.error("the metrics server did not start", {
        metricsPort: port,
        ...errorFields(error),
      });
    }
  }
  return {
    logger,
    tracer,
    registry,
    async stop() {
      if (metrics !== undefined) {
        const server = metrics;
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      }
      // A collector that does not answer must not hold up the end of a service.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        tracer.shutdown().catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, stopTimeoutMs);
        }),
      ]);
      clearTimeout(timer);
    },
  };
}
