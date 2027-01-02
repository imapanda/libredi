import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/*
 * The Grafana dashboards, as code: `pnpm --filter @libredi/contracts generate:dashboards` writes the
 * JSON files of infra/observability/grafana from this one. Three of them answer the questions of who
 * operates Libredi (is traffic flowing, what is stuck and where, how is each partner doing), two more
 * show what is behind (the services, the storage and PostgreSQL). Every query reads a metric of
 * contracts/metrics/metrics.json by labels it has, or a test fails (dashboards.test.ts), and
 * promtool checks its PromQL (scripts/check-observability.sh), one query on one line.
 */

/** A query, and what names its series: text, and `{{label}}` for a label the query keeps. */
type Query = readonly [expression: string, legend: string];
/** The colour of a value from a threshold up; the first has none. */
type Steps = readonly (readonly [color: "green" | "orange" | "red", from: number | null])[];

/** Width, of 24, and height. */
interface Size {
  readonly w: number;
  readonly h?: number;
}

interface Options extends Size {
  /** A unit of Grafana: `short` for a count, `s`, `bytes`, `percentunit`, `reqps`. */
  readonly unit: string;
  readonly steps?: Steps;
  /** From 0 to 1: an axis that always shows the whole. */
  readonly share?: boolean;
}

/** A column of a table: its name, the query that fills it, and how a cell is read. */
interface Column {
  readonly name: string;
  readonly expression: string;
  readonly unit: string;
  readonly steps?: Steps;
}

export type Panel =
  | { readonly kind: "row"; readonly title: string }
  | {
      readonly kind: "stat" | "graph";
      readonly title: string;
      readonly description: string;
      readonly queries: readonly Query[];
      readonly options: Options;
    }
  | {
      readonly kind: "table";
      readonly title: string;
      readonly description: string;
      readonly by: readonly string[];
      readonly columns: readonly Column[];
      readonly options: Size;
    };

/** A variable above the panels, from the values of a label. */
interface Variable {
  readonly name: string;
  readonly label: string;
  readonly query: string;
}

export interface Dashboard {
  readonly uid: string;
  readonly title: string;
  readonly description: string;
  readonly from: string;
  readonly variables?: readonly Variable[];
  readonly panels: readonly Panel[];
}

const dashboard = (value: Dashboard): Dashboard => value;
const row = (title: string): Panel => ({ kind: "row", title });
/** One number, now. */
const stat = (
  title: string,
  description: string,
  queries: readonly Query[],
  options: Options,
): Panel => ({ kind: "stat", title, description, queries, options });
/** Lines over time. */
const graph = (
  title: string,
  description: string,
  queries: readonly Query[],
  options: Options,
): Panel => ({ kind: "graph", title, description, queries, options });
/** A line for each thing (an endpoint), a column for each query, now. */
const table = (
  title: string,
  description: string,
  by: readonly string[],
  columns: readonly Column[],
  options: Size,
): Panel => ({ kind: "table", title, description, by, columns, options });

const ENVIRONMENT: Variable = {
  name: "environment",
  label: "Environment",
  query: "label_values(libredi_messages_in_state, environment)",
};
const IN = 'environment=~"$environment"';
const HOUR = 3600;
const DAY = 24 * HOUR;
/** Green until it is late, as the alert says. */
const late = (orange: number, red: number): Steps => [
  ["green", null],
  ["orange", orange],
  ["red", red],
];
/** Any is a problem. */
const NONE: Steps = [
  ["green", null],
  ["red", 1],
];

/** Is traffic flowing? */
export const FLOW: Dashboard = dashboard({
  uid: "libredi-flow",
  title: "Libredi: is traffic flowing?",
  description:
    "What comes in, what goes out, how long the steps take, and whether the whole chain works. A quiet day is compared with the same hours of the week before.",
  from: "now-24h",
  variables: [ENVIRONMENT],
  panels: [
    row("Now"),
    stat(
      "Files recorded, last hour",
      "By the intake of the api, however they came: uploads to the api, polls, the SFTP gateway. A file sent twice with the same key counts once.",
      [
        [
          'sum(increase(libredi_http_requests_total{service="api", method="POST", route=~"/messages|/messages/archived", status="201"}[1h]))',
          "",
        ],
      ],
      { w: 4, h: 5, unit: "short" },
    ),
    stat(
      "Files delivered, last hour",
      "To the partners and to the ERP, by the connectors.",
      [[`sum(increase(libredi_connector_files_delivered_total{${IN}}[1h]))`, ""]],
      { w: 4, h: 5, unit: "short" },
    ),
    stat(
      "Failed messages",
      "Waiting for a person. Of the last 9 days: not those replayed, nor those whose alert was acknowledged.",
      [[`sum(max by (environment) (libredi_messages_failed_unhandled{${IN}}))`, ""]],
      { w: 4, h: 5, unit: "short", steps: NONE },
    ),
    stat(
      "Longest wait of a job",
      "Of a job that is ready, in any queue, and that nobody takes. Alert past 10 minutes.",
      [
        [
          'max(libredi_queue_oldest_message_age_seconds or libredi_postgres_queue_oldest_message_age_seconds{queue!~".+_dlq"})',
          "",
        ],
      ],
      { w: 4, h: 5, unit: "s", steps: late(120, 600) },
    ),
    stat(
      "Since the last probe",
      "Since one last went through. Every 15 minutes, scripts/probe.sh sends an order through the whole chain: no data when it is not set up. Alert past 30 minutes.",
      [["time() - max(libredi_probe_last_success_timestamp_seconds)", ""]],
      { w: 4, h: 5, unit: "s", steps: late(20 * 60, 30 * 60) },
    ),
    stat(
      "Alerts that fire",
      "In Prometheus, the watchdog apart, those that Alertmanager holds for their cause included.",
      [['count(ALERTS{alertstate="firing", alertname!="LibrediWatchdog"}) or vector(0)', ""]],
      { w: 4, h: 5, unit: "short", steps: NONE },
    ),
    row("In and out"),
    graph(
      "Files recorded per minute, and a week before",
      "By the intake of the api. The two lines apart: a partner who stopped sending, or a busier day.",
      [
        [
          'sum(rate(libredi_http_requests_total{service="api", method="POST", route=~"/messages|/messages/archived", status="201"}[30m])) * 60',
          "now",
        ],
        [
          'sum(rate(libredi_http_requests_total{service="api", method="POST", route=~"/messages|/messages/archived", status="201"}[30m] offset 1w)) * 60',
          "a week before",
        ],
      ],
      { w: 12, unit: "short" },
    ),
    graph(
      "Files delivered per minute, and a week before",
      "By the connectors, in the environments chosen above.",
      [
        [`sum(rate(libredi_connector_files_delivered_total{${IN}}[30m])) * 60`, "now"],
        [
          `sum(rate(libredi_connector_files_delivered_total{${IN}}[30m] offset 1w)) * 60`,
          "a week before",
        ],
      ],
      { w: 12, unit: "short" },
    ),
    graph(
      "Files received per minute, by how they came",
      "Uploads are posted to the api; the others come through the connectors: polls of the partners' servers and mailboxes, the SFTP gateway.",
      [
        [
          'sum by (route) (rate(libredi_http_requests_total{service="api", method="POST", route=~"/messages|/messages/archived", status="201"}[5m])) * 60',
          "{{route}}",
        ],
      ],
      { w: 12, unit: "short" },
    ),
    graph(
      "Attempts that failed per minute",
      "Polls and deliveries that ended with an error, and files the api refused.",
      [
        [`sum(rate(libredi_connector_poll_errors_total{${IN}}[5m])) * 60`, "polls"],
        [`sum(rate(libredi_connector_delivery_errors_total{${IN}}[5m])) * 60`, "deliveries"],
        [
          'sum(rate(libredi_http_requests_total{service="api", method="POST", route=~"/messages|/messages/archived", status=~"4.."}[5m])) * 60',
          "files refused",
        ],
      ],
      { w: 12, unit: "short" },
    ),
    row("How long it takes"),
    graph(
      "Jobs done per minute",
      "By type: a message goes through each step once.",
      [
        [
          'sum by (type) (rate(libredi_jobs_total{outcome="succeeded", type!~"alerts.+|retention.+"}[5m])) * 60',
          "{{type}}",
        ],
      ],
      { w: 8, unit: "short" },
    ),
    graph(
      "Wait in the queue, 95th percentile",
      "From when a job is sent to when it is taken, its retries included.",
      [
        [
          "histogram_quantile(0.95, sum by (queue, le) (rate(libredi_job_wait_seconds_bucket[10m])))",
          "{{queue}}",
        ],
      ],
      { w: 8, unit: "s" },
    ),
    graph(
      "Time of a job, 95th percentile",
      "By type. The time to translate is in message.map.",
      [
        [
          "histogram_quantile(0.95, sum by (type, le) (rate(libredi_job_duration_seconds_bucket[10m])))",
          "{{type}}",
        ],
      ],
      { w: 8, unit: "s" },
    ),
    graph(
      "Time of a probe through the whole chain",
      "From the intake to the delivery of the order of scripts/probe.sh.",
      [["max(libredi_probe_duration_seconds)", "probe"]],
      { w: 24, unit: "s" },
    ),
  ],
});

/** What is stuck, and where? */
export const STUCK: Dashboard = dashboard({
  uid: "libredi-stuck",
  title: "Libredi: what is stuck, and where?",
  description:
    "From top to bottom, the way of a message: files that did not become messages, messages in a step, queues, acknowledgements. Each panel has its alert, and the runbook says what to do.",
  from: "now-6h",
  variables: [ENVIRONMENT],
  panels: [
    row("Files that did not become messages"),
    graph(
      "Endpoints that no poll reads, longest first",
      "Since a poll last went through: the ten longest. Alert past an hour, or three intervals.",
      [
        [
          `topk(10, time() - max by (endpoint, environment) (libredi_connector_last_poll_timestamp_seconds{${IN}}))`,
          "{{endpoint}} ({{environment}})",
        ],
      ],
      { w: 12, unit: "s" },
    ),
    graph(
      "Files set aside, last day",
      "By endpoint and reason, the ten worst: nothing takes them again unless a person does.",
      [
        [
          `topk(10, sum by (endpoint, environment, code) (increase(libredi_connector_files_quarantined_total{${IN}}[1d])) > 0)`,
          "{{endpoint}} ({{environment}}) {{code}}",
        ],
      ],
      { w: 12, unit: "short" },
    ),
    stat(
      "Files the api refuses for the connectors",
      "In the last half hour: for their token, or for what connectors.json says, not for the file. They wait at their source, and each poll counts them again.",
      [
        [
          `sum by (environment) (increase(libredi_connector_intake_refusals_total{${IN}}[30m]))`,
          "{{environment}}",
        ],
      ],
      { w: 6, h: 5, unit: "short", steps: NONE },
    ),
    stat(
      "Since the SFTP gateway last answered",
      "A sweep that read the folder of a user: alert past 30 minutes. No data without the gateway.",
      [["time() - max(libredi_sftp_gateway_last_sweep_timestamp_seconds)", ""]],
      { w: 6, h: 5, unit: "s", steps: late(900, 1800) },
    ),
    stat(
      "Files left in the SFTP gateway",
      "For more than a day, in an in folder.",
      [["max(libredi_sftp_gateway_files_left)", ""]],
      { w: 6, h: 5, unit: "short", steps: NONE },
    ),
    stat(
      "Mails not authenticated, last day",
      "In the name of a partner, without a valid DMARC or DKIM: in the error mailbox.",
      [
        [
          `sum(increase(libredi_connector_mails_refused_total{code="SENDER_NOT_AUTHENTICATED", ${IN}}[1d]))`,
          "",
        ],
      ],
      { w: 6, h: 5, unit: "short", steps: NONE },
    ),
    row("Messages"),
    graph(
      "Messages in each step",
      "Now: a step whose number grows is the one that is stuck.",
      [
        [
          `sum by (state) (max by (environment, state) (libredi_messages_in_state{state=~"received|parsed|validated|mapped", ${IN}}))`,
          "{{state}}",
        ],
      ],
      { w: 12, unit: "short" },
    ),
    graph(
      "Oldest message in each step",
      "Since it entered it. Alert past an hour.",
      [[`max by (state) (libredi_message_oldest_in_progress_seconds{${IN}})`, "{{state}}"]],
      { w: 12, unit: "s" },
    ),
    stat(
      "Failed messages that wait for a person",
      "By environment: read their explanation in the console.",
      [[`max by (environment) (libredi_messages_failed_unhandled{${IN}})`, "{{environment}}"]],
      { w: 8, h: 5, unit: "short", steps: NONE },
    ),
    stat(
      "Acknowledgements awaited",
      "Interchanges delivered to a partner, without their CONTRL yet.",
      [[`sum(max by (environment) (libredi_acknowledgements_awaited{${IN}}))`, ""]],
      { w: 8, h: 5, unit: "short" },
    ),
    stat(
      "Oldest acknowledgement awaited",
      "Alert past a day.",
      [[`max(libredi_acknowledgement_oldest_wait_seconds{${IN}})`, ""]],
      { w: 8, h: 5, unit: "s", steps: late(DAY / 2, DAY) },
    ),
    row("Queues"),
    graph(
      "Jobs ready, by queue",
      "That a consumer can take now.",
      [["max by (queue) (libredi_queue_depth)", "{{queue}}"]],
      { w: 8, unit: "short" },
    ),
    graph(
      "Longest wait of a job that is ready",
      "Nobody takes it: no consumer, or too few. Alert past 10 minutes.",
      [["max by (queue) (libredi_queue_oldest_message_age_seconds)", "{{queue}}"]],
      { w: 8, unit: "s" },
    ),
    graph(
      "Jobs in each queue, those between two tries included",
      "From scripts/check-postgres.sh: far above the jobs ready, something they need is down.",
      [['max by (queue) (libredi_postgres_queue_length{queue!~".+_dlq"})', "{{queue}}"]],
      { w: 8, unit: "short" },
    ),
    graph(
      "Dead letters",
      "Jobs given up on, which wait for a person.",
      [['max by (queue) (libredi_postgres_queue_length{queue=~".+_dlq"})', "{{queue}}"]],
      { w: 12, unit: "short" },
    ),
    graph(
      "Jobs that failed per minute",
      "Tried again, or given up on, by type.",
      [
        [
          'sum by (type, outcome) (rate(libredi_jobs_total{outcome=~"retried|dead_lettered"}[5m])) * 60 > 0',
          "{{type}} {{outcome}}",
        ],
      ],
      { w: 12, unit: "short" },
    ),
    row("Who is told"),
    graph(
      "In-app alerts per hour",
      "Emails and webhooks for messages that need a person: handed to the connectors, or not.",
      [
        [
          `sum by (environment, outcome) (increase(libredi_alerts_total{${IN}}[1h]))`,
          "{{environment}} {{outcome}}",
        ],
      ],
      { w: 8, unit: "short" },
    ),
    stat(
      "Since the worker last looked for incidents",
      "Every minute; alert past 10.",
      [
        [
          `time() - max by (environment) (libredi_alert_sweep_timestamp_seconds{${IN}})`,
          "{{environment}}",
        ],
      ],
      { w: 8, unit: "s", steps: late(180, 600) },
    ),
    graph(
      "Alerts that did not leave",
      "In-app alerts that the connectors could not deliver, and those of Alertmanager.",
      [
        ["sum(increase(libredi_alert_deliveries_failed_total[1h]))", "in-app"],
        [
          "sum by (integration) (increase(alertmanager_notifications_failed_total[1h]))",
          "Alertmanager, {{integration}}",
        ],
      ],
      { w: 8, unit: "short" },
    ),
  ],
});

const ENDPOINT = `endpoint=~"$endpoint", ${IN}`;
const BY = ["endpoint", "environment"] as const;
const byEndpoint = (expression: string) => `max by (${BY.join(", ")}) (${expression})`;
const lastDay = (metric: string) =>
  `sum by (${BY.join(", ")}) (increase(${metric}{${ENDPOINT}}[1d]))`;

/** How is each partner doing? */
export const PARTNERS: Dashboard = dashboard({
  uid: "libredi-partners",
  title: "Libredi: how is each partner doing?",
  description:
    "Each endpoint of the connectors, by its name in connectors.json: a partner's server or mailbox, a folder of the ERP. Sort a column to find the worst, and choose one above to see its day.",
  from: "now-24h",
  variables: [
    ENVIRONMENT,
    {
      name: "endpoint",
      label: "Endpoint",
      query:
        'label_values({__name__=~"libredi_connector_files_(received|delivered)_total", environment=~"$environment"}, endpoint)',
    },
  ],
  panels: [
    row("What they send us"),
    table(
      "Endpoints that are polled",
      "Sort a column to find the worst. Off: the connectors stopped polling it, until a person looks.",
      BY,
      [
        {
          name: "Since the last poll",
          expression: `time() - ${byEndpoint(`libredi_connector_last_poll_timestamp_seconds{${ENDPOINT}}`)}`,
          unit: "s",
          steps: late(HOUR / 2, HOUR),
        },
        {
          name: "Files received, last day",
          expression: lastDay("libredi_connector_files_received_total"),
          unit: "short",
        },
        {
          name: "Polls that failed, last day",
          expression: lastDay("libredi_connector_poll_errors_total"),
          unit: "short",
        },
        {
          name: "Files set aside, last day",
          expression: lastDay("libredi_connector_files_quarantined_total"),
          unit: "short",
          steps: NONE,
        },
        {
          name: "Off",
          expression: byEndpoint(`libredi_connector_endpoint_disabled{${ENDPOINT}}`),
          unit: "short",
          steps: NONE,
        },
      ],
      { w: 24, h: 10 },
    ),
    row("What we send them"),
    table(
      "Endpoints that files are delivered to",
      "The last day of each.",
      BY,
      [
        {
          name: "Files delivered, last day",
          expression: lastDay("libredi_connector_files_delivered_total"),
          unit: "short",
        },
        {
          name: "Attempts that failed, last day",
          expression: lastDay("libredi_connector_delivery_errors_total"),
          unit: "short",
        },
      ],
      { w: 12, h: 10 },
    ),
    table(
      "Certificates and host keys",
      "How long before the certificate of each endpoint expires, and whether the connectors refuse its server. An SFTP server has a host key, and no date.",
      BY,
      [
        {
          name: "Expires in",
          expression: `${byEndpoint(`libredi_connector_certificate_expiry_timestamp_seconds{${ENDPOINT}}`)} - time()`,
          unit: "s",
          steps: [
            ["red", null],
            ["orange", 10 * DAY],
            ["green", 30 * DAY],
          ],
        },
        {
          name: "Refused",
          expression: byEndpoint(`libredi_connector_endpoint_untrusted{${ENDPOINT}}`),
          unit: "short",
          steps: NONE,
        },
      ],
      { w: 12, h: 10 },
    ),
    row("The day of the endpoints chosen above"),
    graph(
      "Files received per hour",
      "The ten busiest of those chosen.",
      [
        [
          `topk(10, sum by (endpoint, environment) (increase(libredi_connector_files_received_total{${ENDPOINT}}[1h])))`,
          "{{endpoint}} ({{environment}})",
        ],
      ],
      { w: 12, unit: "short" },
    ),
    graph(
      "Files delivered per hour",
      "The ten busiest of those chosen.",
      [
        [
          `topk(10, sum by (endpoint, environment) (increase(libredi_connector_files_delivered_total{${ENDPOINT}}[1h])))`,
          "{{endpoint}} ({{environment}})",
        ],
      ],
      { w: 12, unit: "short" },
    ),
    graph(
      "Polls that failed per hour",
      "The ten worst of those chosen.",
      [
        [
          `topk(10, sum by (endpoint, environment) (increase(libredi_connector_poll_errors_total{${ENDPOINT}}[1h])) > 0)`,
          "{{endpoint}} ({{environment}})",
        ],
      ],
      { w: 12, unit: "short" },
    ),
    graph(
      "Attempts to deliver that failed per hour",
      "The ten worst of those chosen.",
      [
        [
          `topk(10, sum by (endpoint, environment) (increase(libredi_connector_delivery_errors_total{${ENDPOINT}}[1h])) > 0)`,
          "{{endpoint}} ({{environment}})",
        ],
      ],
      { w: 12, unit: "short" },
    ),
  ],
});

/** Are the services up, how fast they answer, what they use. */
export const SERVICES: Dashboard = dashboard({
  uid: "libredi-services",
  title: "Libredi: services",
  description: "Are the services up, how fast they answer, what they use.",
  from: "now-6h",
  panels: [
    row("Are the services up?"),
    stat(
      "Replicas up",
      "Replicas that answer the scrape of Prometheus, by service.",
      [['sum by (service) (up{job="libredi"})', "{{service}}"]],
      {
        w: 24,
        unit: "short",
        steps: [
          ["red", null],
          ["green", 1],
        ],
      },
    ),
    row("HTTP"),
    graph(
      "Requests per second",
      "By service, every route included.",
      [["sum by (service) (rate(libredi_http_requests_total[5m]))", "{{service}}"]],
      { w: 6, unit: "reqps" },
    ),
    graph(
      "Server errors",
      "Share of answers with a 5xx status, by service.",
      [
        [
          'sum by (service) (rate(libredi_http_requests_total{status=~"5.."}[5m])) / sum by (service) (rate(libredi_http_requests_total[5m]))',
          "{{service}}",
        ],
      ],
      { w: 6, unit: "percentunit" },
    ),
    graph(
      "Latency, 95th percentile",
      "By service.",
      [
        [
          "histogram_quantile(0.95, sum by (service, le) (rate(libredi_http_request_duration_seconds_bucket[5m])))",
          "{{service}}",
        ],
      ],
      { w: 6, unit: "s" },
    ),
    graph(
      "Requests in flight",
      "Requests being handled, by service.",
      [["sum by (service) (libredi_http_requests_in_flight)", "{{service}}"]],
      { w: 6, unit: "short" },
    ),
    graph(
      "Routes that fail",
      "Requests answered with a 5xx per minute, by service and route, the ten worst.",
      [
        [
          'topk(10, sum by (service, route) (rate(libredi_http_requests_total{status=~"5.."}[5m])) * 60 > 0)',
          "{{service}} {{route}}",
        ],
      ],
      { w: 12, unit: "short" },
    ),
    graph(
      "Slowest routes, 95th percentile",
      "By service and route, the ten slowest, health checks apart.",
      [
        [
          'topk(10, histogram_quantile(0.95, sum by (service, route, le) (rate(libredi_http_request_duration_seconds_bucket{route!="/healthz"}[5m]))))',
          "{{service}} {{route}}",
        ],
      ],
      { w: 12, unit: "s" },
    ),
    row("Resources"),
    graph(
      "CPU",
      "CPU time per second of each replica: 1 is one core in full use.",
      [['rate(process_cpu_seconds_total{job="libredi"}[5m])', "{{service}} {{instance}}"]],
      { w: 6, unit: "short" },
    ),
    graph(
      "Memory",
      "Resident memory of each replica.",
      [['process_resident_memory_bytes{job="libredi"}', "{{service}} {{instance}}"]],
      { w: 6, unit: "bytes" },
    ),
    graph(
      "Heap",
      "JavaScript heap in use, by replica: a heap that only grows is a leak.",
      [['nodejs_heap_used_bytes{job="libredi"}', "{{service}} {{instance}}"]],
      { w: 6, unit: "bytes" },
    ),
    graph(
      "Event loop lag, 99th percentile",
      "A lag that grows means a replica is overloaded.",
      [['nodejs_eventloop_lag_seconds{job="libredi"}', "{{service}} {{instance}}"]],
      { w: 6, unit: "s" },
    ),
    row("Traces"),
    graph(
      "Spans per minute",
      "Sent to the collector, and lost (an export that failed or a full queue).",
      [
        ["sum by (service) (rate(tracing_spans_exported_total[5m])) * 60", "exported {{service}}"],
        ["sum by (service) (rate(tracing_spans_dropped_total[5m])) * 60", "dropped {{service}}"],
      ],
      { w: 24, unit: "short" },
    ),
  ],
});

/** Storage, backups and PostgreSQL, from the scripts of cron. */
export const HOST: Dashboard = dashboard({
  uid: "libredi-host",
  title: "Libredi: storage, backups and PostgreSQL",
  description:
    "The machine that runs Libredi: its volumes and disks, its backups, PostgreSQL and the pgmq queues, from scripts/check-storage.sh, backup.sh, verify-backup.sh and check-postgres.sh through node_exporter (job libredi-host).",
  from: "now-24h",
  panels: [
    row("Storage"),
    graph(
      "Volumes used",
      "Space used of the file system of each volume of Libredi (scripts/check-storage.sh); alerts at 80 % and 90 %.",
      [
        [
          "max by (volume) (libredi_storage_used_bytes / (libredi_storage_used_bytes + libredi_storage_free_bytes))",
          "{{volume}}",
        ],
      ],
      {
        w: 12,
        unit: "percentunit",
        steps: [
          ["green", null],
          ["orange", 0.8],
          ["red", 0.9],
        ],
        share: true,
      },
    ),
    graph(
      "Files used",
      "Inodes used of the file system of each volume: the archive is one file per object.",
      [
        [
          "max by (volume) (libredi_storage_used_files / (libredi_storage_used_files + libredi_storage_free_files))",
          "{{volume}}",
        ],
      ],
      {
        w: 12,
        unit: "percentunit",
        steps: [
          ["green", null],
          ["orange", 0.8],
          ["red", 0.9],
        ],
        share: true,
      },
    ),
    graph(
      "Free space",
      "Space left for the services, by volume.",
      [["max by (volume) (libredi_storage_free_bytes)", "{{volume}}"]],
      { w: 12, unit: "bytes" },
    ),
    graph(
      "Disks of the machine",
      "Used, from node_exporter: Docker's images, build cache and logs share them.",
      [
        [
          'max by (mountpoint) (1 - node_filesystem_avail_bytes{fstype!~"tmpfs|overlay|squashfs|nsfs|ramfs|iso9660|erofs|udf|fuse.*"} / node_filesystem_size_bytes{fstype!~"tmpfs|overlay|squashfs|nsfs|ramfs|iso9660|erofs|udf|fuse.*"})',
          "{{mountpoint}}",
        ],
      ],
      {
        w: 12,
        unit: "percentunit",
        steps: [
          ["green", null],
          ["orange", 0.8],
          ["red", 0.9],
        ],
        share: true,
      },
    ),
    row("Backups"),
    stat(
      "Last backup",
      "Since the last backup of scripts/backup.sh ended; alert after 26 hours.",
      [["time() - max(libredi_backup_last_success_timestamp_seconds)", ""]],
      {
        w: 8,
        h: 5,
        unit: "s",
        steps: [
          ["green", null],
          ["red", 93600],
        ],
      },
    ),
    stat(
      "Last check of a backup",
      "Since scripts/verify-backup.sh last restored a backup; alert after 8 days.",
      [["time() - max(libredi_backup_last_verified_timestamp_seconds)", ""]],
      {
        w: 8,
        h: 5,
        unit: "s",
        steps: [
          ["green", null],
          ["red", 691200],
        ],
      },
    ),
    stat(
      "Size of the last backup",
      "As written, encrypted.",
      [["max(libredi_backup_last_size_bytes)", ""]],
      { w: 8, h: 5, unit: "bytes" },
    ),
    row("PostgreSQL"),
    stat(
      "PostgreSQL answers",
      "1 when scripts/check-postgres.sh could query it, every minute.",
      [["max(libredi_postgres_up)", ""]],
      {
        w: 6,
        h: 5,
        unit: "short",
        steps: [
          ["red", null],
          ["green", 1],
        ],
      },
    ),
    stat(
      "Transaction ids",
      "Age of the oldest frozen transaction id: wraparound at 2.1 billion, alert at 1 billion.",
      [["max(libredi_postgres_xid_age)", ""]],
      {
        w: 6,
        h: 5,
        unit: "short",
        steps: [
          ["green", null],
          ["orange", 500000000],
          ["red", 1000000000],
        ],
      },
    ),
    stat(
      "Inactive replication slots",
      "Libredi uses none: a slot left behind keeps every WAL file.",
      [["max(libredi_postgres_replication_slots_inactive)", ""]],
      {
        w: 6,
        h: 5,
        unit: "short",
        steps: [
          ["green", null],
          ["red", 1],
        ],
      },
    ),
    stat("WAL", "Size of the WAL folder.", [["max(libredi_postgres_wal_bytes)", ""]], {
      w: 6,
      h: 5,
      unit: "bytes",
    }),
    graph(
      "Connections",
      "By state, and the most clients may open.",
      [
        ["sum by (state) (libredi_postgres_connections)", "{{state}}"],
        ["max(libredi_postgres_connections_max)", "most"],
      ],
      { w: 12, unit: "short" },
    ),
    graph(
      "Longest transaction",
      "Running, and idle in a transaction; alerts at 15 and 5 minutes.",
      [
        ["max(libredi_postgres_longest_transaction_seconds)", "running"],
        ["max(libredi_postgres_longest_idle_in_transaction_seconds)", "idle in a transaction"],
      ],
      { w: 12, unit: "s" },
    ),
    graph(
      "Size of the databases",
      "Libredi's, the SFTP gateway's, PostgreSQL's own.",
      [["max by (database) (libredi_postgres_database_size_bytes)", "{{database}}"]],
      { w: 12, unit: "bytes" },
    ),
    graph(
      "Deadlocks per hour",
      "Each rolled a transaction back; its job is tried again.",
      [["sum by (database) (increase(libredi_postgres_deadlocks_total[1h]))", "{{database}}"]],
      { w: 12, unit: "short" },
    ),
    row("Queues (pgmq)"),
    graph(
      "Jobs waiting",
      "By queue, dead-letter queues included (they wait for a person).",
      [["max by (queue) (libredi_postgres_queue_length)", "{{queue}}"]],
      { w: 12, unit: "short" },
    ),
    graph(
      "Oldest job waiting",
      "By queue; alert past 10 minutes (not for dead letters).",
      [
        [
          'max by (queue) (libredi_postgres_queue_oldest_message_age_seconds{queue!~".+_dlq"})',
          "{{queue}}",
        ],
      ],
      { w: 12, unit: "s" },
    ),
  ],
});

export const DASHBOARDS: readonly Dashboard[] = [FLOW, STUCK, PARTNERS, SERVICES, HOST];

// biome-ignore lint/suspicious/noTemplateCurlyInString: the variable of the dashboard, which Grafana reads
const SOURCE = { type: "prometheus", uid: "${datasource}" };
const ref = (index: number) => String.fromCharCode("A".charCodeAt(0) + index);
/** Without steps, one colour: Grafana's own default turns red at 80, which is no limit of ours. */
const thresholds = (steps: Steps = [["green", null]]) => ({
  mode: "absolute",
  steps: steps.map(([color, value]) => ({ color, value })),
});

/** A count is whole: `increase` is not, since it fills in the edges of its range. */
const decimals = (unit: string) => (unit === "short" ? { decimals: 0 } : {});

/** Where the panels go: from left to right, a new line when one does not fit. */
function places(panels: readonly Panel[]) {
  let x = 0;
  let y = 0;
  let height = 0;
  return panels.map((panel) => {
    const [w, h] = panel.kind === "row" ? [24, 1] : [panel.options.w, panel.options.h ?? 8];
    if (x + w > 24 || panel.kind === "row") {
      y += height;
      x = 0;
      height = 0;
    }
    const place = { h, w, x, y };
    x += w;
    height = Math.max(height, h);
    return place;
  });
}

function renderPanel(panel: Panel, id: number, gridPos: ReturnType<typeof places>[number]) {
  if (panel.kind === "row") {
    return { type: "row", title: panel.title, id, collapsed: false, gridPos, panels: [] };
  }
  const { title, description } = panel;
  const common = { title, description, id, datasource: SOURCE, gridPos };
  if (panel.kind === "table") {
    return {
      type: "table",
      ...common,
      fieldConfig: {
        defaults: { custom: { filterable: true } },
        overrides: panel.columns.map((column) => ({
          matcher: { id: "byName", options: column.name },
          properties: [
            { id: "unit", value: column.unit },
            ...Object.entries(decimals(column.unit)).map(([id, value]) => ({ id, value })),
            ...(column.steps === undefined
              ? []
              : [
                  { id: "thresholds", value: thresholds(column.steps) },
                  { id: "custom.cellOptions", value: { type: "color-text" } },
                ]),
          ],
        })),
      },
      options: { showHeader: true, cellHeight: "sm" },
      targets: panel.columns.map((column, index) => ({
        expr: column.expression,
        format: "table",
        instant: true,
        range: false,
        datasource: SOURCE,
        refId: ref(index),
      })),
      // One line by endpoint, whatever the number of queries.
      transformations: [
        { id: "merge", options: {} },
        {
          id: "organize",
          options: {
            excludeByName: { Time: true },
            renameByName: Object.fromEntries(
              panel.columns.map((column, index) => [`Value #${ref(index)}`, column.name]),
            ),
          },
        },
      ],
    };
  }
  const { options } = panel;
  return {
    type: panel.kind === "stat" ? "stat" : "timeseries",
    ...common,
    fieldConfig: {
      defaults: {
        unit: options.unit,
        thresholds: thresholds(options.steps),
        ...(panel.kind === "stat" ? decimals(options.unit) : {}),
        ...(options.share === true ? { min: 0, max: 1 } : {}),
      },
      overrides: [],
    },
    options:
      panel.kind === "stat"
        ? { reduceOptions: { calcs: ["lastNotNull"], fields: "", values: false } }
        : { legend: { displayMode: "list", placement: "bottom", showLegend: true } },
    targets: panel.queries.map(([expr, legendFormat], index) => ({
      expr,
      legendFormat,
      datasource: SOURCE,
      refId: ref(index),
    })),
  };
}

/** The JSON that Grafana imports. */
export function renderDashboard(dashboard: Dashboard): string {
  const { uid, title, description, from, variables = [], panels } = dashboard;
  const place = places(panels);
  return `${JSON.stringify(
    {
      uid,
      title,
      description,
      tags: ["libredi"],
      timezone: "browser",
      schemaVersion: 39,
      version: 1,
      editable: true,
      refresh: "1m",
      time: { from, to: "now" },
      templating: {
        list: [
          {
            name: "datasource",
            label: "Prometheus",
            type: "datasource",
            query: "prometheus",
            current: {},
            hide: 0,
          },
          ...variables.map(({ name, label, query }) => ({
            name,
            label,
            type: "query",
            datasource: SOURCE,
            query: { query, refId: name },
            definition: query,
            includeAll: true,
            multi: true,
            allValue: ".+",
            current: {},
            refresh: 2,
            hide: 0,
          })),
        ],
      },
      annotations: { list: [] },
      panels: panels.map((panel, index) =>
        renderPanel(panel, index + 1, place[index] ?? { h: 1, w: 24, x: 0, y: 0 }),
      ),
    },
    null,
    2,
  )}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const dashboard of DASHBOARDS) {
    writeFileSync(
      fileURLToPath(
        new URL(`../../../infra/observability/grafana/${dashboard.uid}.json`, import.meta.url),
      ),
      renderDashboard(dashboard),
    );
  }
}
