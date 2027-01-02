import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";

/*
 * The Helm chart of infra/helm/libredi is compose.yaml on Kubernetes: the same services, variables,
 * limits and hardening, and the same rules of who talks to whom. These tests render it with the
 * values of infra/helm/tests and compare. They need Helm, whose path scripts/check-helm.sh gives
 * in LIBREDI_HELM_BIN after it has downloaded it; without it they are skipped.
 */
const helm = process.env["LIBREDI_HELM_BIN"] ?? "";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const chart = join(root, "infra/helm/libredi");
const sets = join(root, "infra/helm/tests");

interface KubernetesObject {
  apiVersion: string;
  kind: string;
  metadata: { name: string; labels?: Labels; annotations?: Record<string, string> };
  data?: Record<string, string>;
  // biome-ignore lint/suspicious/noExplicitAny: the objects of a dozen kinds, read by path
  spec?: any;
}
type Labels = Record<string, string>;
interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: {
    secretKeyRef?: { name: string; key: string; optional?: boolean };
    resourceFieldRef?: { resource: string };
  };
}
interface Probe {
  httpGet?: { path: string };
  exec?: { command: string[] };
  periodSeconds?: number;
  failureThreshold?: number;
}
interface Container {
  name: string;
  image: string;
  command?: string[];
  env?: EnvVar[];
  ports?: { name: string; containerPort: number }[];
  resources?: Record<"requests" | "limits", Record<"cpu" | "memory", string | number>>;
  securityContext?: Record<string, unknown>;
  volumeMounts?: { name: string; mountPath: string; readOnly?: boolean }[];
  livenessProbe?: Probe;
  readinessProbe?: Probe;
  startupProbe?: Probe;
}
interface PodSpec {
  containers: Container[];
  initContainers?: Container[];
  securityContext: Record<string, unknown>;
  volumes?: (Record<string, unknown> & { name: string })[];
  automountServiceAccountToken?: boolean;
  enableServiceLinks?: boolean;
  [key: string]: unknown;
}

/** helm template, with the values of files of infra/helm/tests and of an object over them. */
function template(files: readonly string[], values: object = {}): KubernetesObject[] {
  const folder = mkdtempSync(join(tmpdir(), "libredi-helm-"));
  try {
    const extra = join(folder, "values.json");
    writeFileSync(extra, JSON.stringify(values));
    const output = execFileSync(
      helm,
      [
        "template",
        "libredi",
        chart,
        "--namespace=edi",
        "--kube-version=1.38.0",
        ...files.map((file) => `--values=${join(sets, file)}`),
        `--values=${extra}`,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 },
    );
    return parseAllDocuments(output)
      .map((document) => {
        if (document.errors.length > 0) throw document.errors[0];
        return document.toJS() as KubernetesObject | null;
      })
      .filter((object) => object !== null);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** What helm says when it refuses values. */
function refusal(values: object, files: readonly string[] = ["minimal.yaml"]): string {
  try {
    template(files, values);
  } catch (error) {
    return String((error as { stderr?: string }).stderr);
  }
  return "accepted";
}

const ofKind = (objects: readonly KubernetesObject[], kind: string) =>
  objects.filter((object) => object.kind === kind);

interface Workload {
  component: string;
  kind: string;
  labels: Labels;
  pod: PodSpec;
}
function workloads(objects: readonly KubernetesObject[]): Workload[] {
  return objects
    .filter((object) => object.spec?.template?.spec !== undefined)
    .map((object) => ({
      component: object.metadata.labels?.["app.kubernetes.io/component"] ?? "",
      kind: object.kind,
      labels: object.spec.template.metadata.labels,
      pod: object.spec.template.spec,
    }));
}
const containersOf = (pod: PodSpec) => [...(pod.initContainers ?? []), ...pod.containers];

interface ComposeService {
  environment?: Record<string, string>;
  mem_limit?: string;
  stop_grace_period?: string;
  cpus?: number;
  networks?: string[];
  volumes?: (string | { target?: string })[];
  image?: string;
  healthcheck?: { test: string[] };
}
const compose = parse(readFileSync(join(root, "compose.yaml"), "utf8"), { merge: true }) as {
  services: Record<string, ComposeService>;
};

const MEBIBYTES: Record<string, number> = { Ki: 1 / 1024, Mi: 1, Gi: 1024, m: 1, g: 1024 };
function mebibytes(size: string | number | undefined): number {
  const match = /^(\d+)(Ki|Mi|Gi|m|g)$/.exec(String(size));
  const unit = MEBIBYTES[match?.[2] ?? ""];
  if (match === null || unit === undefined) throw new Error(`"${size}" is no size`);
  return Number(match[1]) * unit;
}
function cpus(quantity: string | number | undefined): number {
  const match = /^([\d.]+)(m?)$/.exec(String(quantity));
  if (match === null) throw new Error(`"${quantity}" is no number of CPUs`);
  return Number(match[1]) / (match[2] === "m" ? 1000 : 1);
}

/** Variables that only a Secret may give. */
const SECRET = /PASSWORD$|_TOKEN$|_SECRET$|PRIVATE_KEYS$/;

/*
 * What Kubernetes' "restricted" Pod Security Standard asks, and what compose.yaml adds to it. Each
 * problem starts with the rule it breaks, in brackets.
 */
function podProblems({ kind, pod }: Pick<Workload, "kind" | "pod">): string[] {
  const problems: string[] = [];
  const security = pod.securityContext as {
    runAsNonRoot?: boolean;
    runAsUser?: number;
    seccompProfile?: { type?: string };
    sysctls?: { name: string }[];
  };
  if (security.runAsNonRoot !== true) problems.push("[user] may run as root");
  if (!((security.runAsUser ?? 0) > 0)) problems.push("[user] names no user");
  if (security.seccompProfile?.type !== "RuntimeDefault") problems.push("[seccomp] no profile");
  for (const { name } of security.sysctls ?? []) {
    if (name !== "net.ipv4.ip_unprivileged_port_start") problems.push(`[sysctl] ${name}`);
  }
  for (const shared of ["hostNetwork", "hostPID", "hostIPC", "shareProcessNamespace"]) {
    if (pod[shared] !== undefined) problems.push(`[host] ${shared}`);
  }
  if (pod.automountServiceAccountToken !== false) problems.push("[token] is mounted");
  if (pod.enableServiceLinks !== false) problems.push("[links] adds variables for the Services");
  for (const volume of pod.volumes ?? []) {
    const type = Object.keys(volume).find((key) => key !== "name") ?? "";
    if (!["configMap", "secret", "persistentVolumeClaim", "emptyDir"].includes(type)) {
      problems.push(`[volumes] ${volume.name} is a ${type}`);
    }
    if (type === "emptyDir") {
      const empty = volume["emptyDir"] as { medium?: string; sizeLimit?: string };
      if (empty.medium !== "Memory" || empty.sizeLimit === undefined) {
        problems.push(`[volumes] ${volume.name} writes to the disk of the machine, or has no size`);
      }
    }
  }
  for (const container of containersOf(pod)) {
    const own = (container.securityContext ?? {}) as {
      capabilities?: { drop?: string[]; add?: string[] };
      [key: string]: unknown;
    };
    if (own["readOnlyRootFilesystem"] !== true) problems.push("[read-only] is writable");
    if (own["allowPrivilegeEscalation"] !== false) problems.push("[escalation] is allowed");
    if (own["privileged"] !== undefined) problems.push("[capabilities] says privileged");
    for (const key of ["runAsUser", "runAsNonRoot", "seccompProfile"]) {
      if (own[key] !== undefined) problems.push(`[user] the container changes ${key}`);
    }
    if (JSON.stringify(own.capabilities) !== '{"drop":["ALL"]}') {
      problems.push("[capabilities] keeps some");
    }
    if (!/^[a-z0-9][a-z0-9./:-]*@sha256:[0-9a-f]{64}$/.test(container.image)) {
      problems.push(`[image] ${container.image} is not named by digest`);
    }
    for (const which of ["requests", "limits"] as const) {
      const given = container.resources?.[which];
      if (given?.cpu === undefined || given.memory === undefined) {
        problems.push(`[resources] has no ${which}`);
      }
    }
    for (const { name, value } of container.env ?? []) {
      if (value !== undefined && SECRET.test(name)) problems.push(`[secrets] ${name} is written`);
      // A URL with a password in it, and not the name of the variable that holds it.
      if (/:\/\/[^/@]*:(?!\$\()[^/@]+@/.test(value ?? "")) {
        problems.push(`[secrets] ${name} holds a password`);
      }
    }
    if (kind === "Deployment") {
      for (const probe of ["startupProbe", "readinessProbe", "livenessProbe"] as const) {
        if (container[probe] === undefined) problems.push(`[health] has no ${probe}`);
      }
    }
  }
  return problems;
}

/* ------------------------------------------------------------------ the rules of the network --- */

interface Peer {
  podSelector?: { matchLabels?: Labels };
  namespaceSelector?: object;
  ipBlock?: { cidr: string; except?: string[] };
}
interface Rule {
  from?: Peer[];
  to?: Peer[];
  ports?: { protocol: string; port: number }[];
}
interface Policy {
  podSelector: { matchLabels: Labels };
  policyTypes: string[];
  ingress?: Rule[];
  egress?: Rule[];
}
const selects = (wanted: Labels | undefined, labels: Labels) =>
  Object.entries(wanted ?? {}).every(([key, value]) => labels[key] === value);

/** Whether the policies let `from` open a TCP connection to `to`, both ways of it looked at. */
function allowed(policies: readonly Policy[], from: Labels, to: Labels, port: number): boolean {
  const side = (pod: Labels, other: Labels, type: "Ingress" | "Egress"): boolean => {
    const applied = policies.filter(
      (policy) => policy.policyTypes.includes(type) && selects(policy.podSelector.matchLabels, pod),
    );
    if (applied.length === 0) return true;
    return applied.some((policy) =>
      ((type === "Ingress" ? policy.ingress : policy.egress) ?? []).some((rule) => {
        const peers = type === "Ingress" ? rule.from : rule.to;
        const ports = rule.ports;
        return (
          // No peer, or no port, is every one of them.
          (peers === undefined ||
            peers.length === 0 ||
            peers.some(
              (peer) =>
                peer.podSelector !== undefined &&
                peer.namespaceSelector === undefined &&
                selects(peer.podSelector.matchLabels, other),
            )) &&
          (ports === undefined || ports.some((p) => p.protocol === "TCP" && p.port === port))
        );
      }),
    );
  };
  return side(from, to, "Egress") && side(to, from, "Ingress");
}

describe.skipIf(helm === "")("the Helm chart", { timeout: 60_000 }, () => {
  const rendered = new Map<string, KubernetesObject[]>();
  const names = ["minimal", "full", "existing"] as const;
  const objects = (name: (typeof names)[number]) => rendered.get(name) ?? [];
  const env = (name: (typeof names)[number], component: string) =>
    workloads(objects(name)).find((w) => w.component === component)?.pod.containers[0]?.env ?? [];
  const labelsOf = (component: string): Labels => ({
    "app.kubernetes.io/name": "libredi",
    "app.kubernetes.io/instance": "libredi",
    "app.kubernetes.io/component": component,
  });

  beforeAll(() => {
    for (const name of names) rendered.set(name, template(["minimal.yaml", `${name}.yaml`]));
    // Helm starts three times: the limit of the tests above is not that of this step.
  }, 60_000);
  afterAll(() => rendered.clear());

  it("is tested with every set of values of infra/helm/tests", () => {
    expect(readdirSync(sets).sort()).toEqual(names.map((name) => `${name}.yaml`).sort());
  });

  describe.each(names)("with %s.yaml", (name) => {
    it("runs every container as compose.yaml does, and as the restricted standard asks", () => {
      const found = workloads(objects(name));
      expect(found.length).toBeGreaterThanOrEqual(8);
      for (const workload of found) {
        expect(podProblems(workload), workload.component).toEqual([]);
      }
    });

    it("holds no Secret, and no value that only a Secret may give", () => {
      expect(ofKind(objects(name), "Secret")).toEqual([]);
      const kinds = new Set(objects(name).map((object) => object.kind));
      // Nothing that gives rights on the cluster either.
      for (const kind of ["Role", "ClusterRole", "RoleBinding", "ClusterRoleBinding"]) {
        expect(kinds).not.toContain(kind);
      }
    });

    it("selects, in each Service, budget, autoscaler and policy, pods that exist", () => {
      const pods = workloads(objects(name)).map((workload) => workload.labels);
      const deployments = ofKind(objects(name), "Deployment").map((d) => d.metadata.name);
      for (const object of objects(name)) {
        const selector: Labels | undefined =
          object.kind === "Service"
            ? object.spec.selector
            : object.kind === "PodDisruptionBudget"
              ? object.spec.selector.matchLabels
              : object.kind === "NetworkPolicy"
                ? object.spec.podSelector.matchLabels
                : undefined;
        if (selector !== undefined) {
          expect(Object.keys(selector).length, object.metadata.name).toBeGreaterThan(0);
          expect(
            pods.some((labels) => selects(selector, labels)),
            `${object.kind} ${object.metadata.name}`,
          ).toBe(true);
        }
        const target = object.spec?.scaleTargetRef?.name;
        if (target !== undefined) expect(deployments).toContain(target);
      }
    });

    it("gives every Deployment a budget that lets a machine be drained", () => {
      const budgets = ofKind(objects(name), "PodDisruptionBudget");
      const deployments = ofKind(objects(name), "Deployment");
      expect(budgets.map((b) => b.metadata.name).sort()).toEqual(
        deployments.map((d) => d.metadata.name).sort(),
      );
      for (const budget of budgets) expect(budget.spec.maxUnavailable).toBe(1);
    });

    it("sends each request of the services to a Service of the chart, on its port", () => {
      const services = new Map(
        ofKind(objects(name), "Service").map((s) => [s.metadata.name, s.spec.ports]),
      );
      let calls = 0;
      for (const { pod } of workloads(objects(name))) {
        for (const { name: variable, value } of containersOf(pod).flatMap((c) => c.env ?? [])) {
          const url = /^http:\/\/([a-z0-9.-]+):(\d+)$/.exec(value ?? "");
          if (url === null) continue;
          calls += 1;
          const ports = (services.get(url[1] ?? "") ?? []) as { port: number }[];
          expect(
            ports.map((p) => p.port),
            `${variable} ${value}`,
          ).toContain(Number(url[2]));
        }
      }
      // The worker to the translator, the MCP server to the api, the api to the connectors.
      expect(calls).toBe(3);
    });
  });

  /* ---------------------------------------------------------------- the same as compose.yaml --- */

  // With the chart, TLS is the Ingress's, and PostgreSQL is the operator's.
  const NOT_IN_CHART = ["postgres", "proxy-tls"];
  const services = Object.keys(compose.services).filter((name) => !NOT_IN_CHART.includes(name));

  it("has the services of compose.yaml", () => {
    expect(
      workloads(objects("full"))
        .map((w) => w.component)
        .sort(),
    ).toEqual([...services].sort());
    // The SFTP gateway is off until it is asked for, as its profile of compose.yaml.
    expect(workloads(objects("minimal")).map((w) => w.component)).not.toContain("sftp-gateway");
  });

  it.each(services)("gives %s the limits of compose.yaml, and asks for less", (name) => {
    const own = workloads(objects("minimal")).concat(workloads(objects("full")));
    for (const { pod } of own.filter((w) => w.component === name)) {
      const resources = pod.containers[0]?.resources;
      expect(mebibytes(resources?.limits.memory)).toBe(
        mebibytes(compose.services[name]?.mem_limit),
      );
      expect(cpus(resources?.limits.cpu)).toBe(compose.services[name]?.cpus);
      expect(mebibytes(resources?.requests.memory)).toBeLessThanOrEqual(
        mebibytes(resources?.limits.memory),
      );
      expect(cpus(resources?.requests.cpu)).toBeLessThanOrEqual(cpus(resources?.limits.cpu));
    }
  });

  /** A variable of compose.yaml that the chart leaves to its values, and the value that sets it. */
  const settable = JSON.parse(readFileSync(join(chart, "values.schema.json"), "utf8")) as {
    properties: Record<
      string,
      { properties?: { env?: { propertyNames: { enum: string[] } } } } | undefined
    >;
  };
  it.each(services)("gives %s the variables of compose.yaml, or a value to set them", (name) => {
    const given = env("full", name).map((variable) => variable.name);
    const offered = settable.properties[name]?.properties?.env?.propertyNames.enum ?? [];
    const missing = Object.keys(compose.services[name]?.environment ?? {}).filter(
      (variable) => !given.includes(variable) && !offered.includes(variable),
    );
    expect(missing).toEqual([]);
  });

  it("gives the SFTP gateway the settings of compose.yaml", () => {
    const given = new Map(env("full", "sftp-gateway").map((v) => [v.name, v.value]));
    const own = ["HOST", "PORT", "PASSWORD", "SSLMODE"].map((n) => `SFTPGO_DATA_PROVIDER__${n}`);
    for (const [variable, value] of Object.entries(
      compose.services["sftp-gateway"]?.environment ?? {},
    )) {
      if (own.includes(variable)) continue;
      // The value, or the default of a variable of .env.
      expect(given.get(variable), variable).toBe(
        /^\$\{\w+:-([^}]*)\}$/.exec(String(value))?.[1] ?? String(value),
      );
    }
    const image = compose.services["sftp-gateway"]?.image ?? "";
    expect(
      workloads(objects("full")).find((w) => w.component === "sftp-gateway")?.pod.containers[0]
        ?.image,
    ).toBe(image.replace(/:[^:@]+@/, "@"));
  });

  it("creates the administrator of the SFTP gateway only when told to, and never offers to", () => {
    const gateway = (values: object) =>
      new Map(
        workloads(template(["minimal.yaml", "full.yaml"], { sftpGateway: values }))
          .find((w) => w.component === "sftp-gateway")
          ?.pod.containers[0]?.env?.map((v) => [v.name, v.value ?? v.valueFrom?.secretKeyRef?.key]),
      );
    const usual = gateway({});
    const once = gateway({ createAdministrator: true });
    expect(usual.get("SFTPGO_DATA_PROVIDER__CREATE_DEFAULT_ADMIN")).toBe("false");
    expect([...usual.keys()].filter((name) => name.startsWith("SFTPGO_DEFAULT_ADMIN"))).toEqual([]);
    expect(once.get("SFTPGO_DATA_PROVIDER__CREATE_DEFAULT_ADMIN")).toBe("true");
    expect(once.get("SFTPGO_DEFAULT_ADMIN_USERNAME")).toBe("admin");
    expect(once.get("SFTPGO_DEFAULT_ADMIN_PASSWORD")).toBe("SFTPGO_ADMIN_PASSWORD");
    // Its setup page makes an administrator of whoever posts it first (#611).
    for (const env of [usual, once]) {
      expect(env.get("SFTPGO_HTTPD__BINDINGS__0__ENABLE_WEB_ADMIN")).toBe("false");
    }
  });

  it("gives each secret to the services that have it in compose.yaml, and to no other", () => {
    const holders = (secret: string) =>
      workloads(objects("full"))
        .filter(({ pod }) =>
          containersOf(pod).some((c) =>
            (c.env ?? []).some((v) => v.valueFrom?.secretKeyRef?.key === secret),
          ),
        )
        .map((w) => w.component)
        .sort();
    const secrets = [
      "POSTGRES_PASSWORD",
      "LIBREDI_API_DB_PASSWORD",
      "LIBREDI_WORKER_DB_PASSWORD",
      "LIBREDI_CONNECTORS_DB_PASSWORD",
      "LIBREDI_ADMIN_TOKEN",
      "CONNECTORS_API_SECRET",
      "LIBREDI_SEAL_PRIVATE_KEYS",
      "LIBREDI_SEAL_PUBLIC_KEY",
      "SFTPGO_DB_PASSWORD",
    ];
    for (const secret of secrets) {
      const inCompose = Object.entries(compose.services)
        .filter(([name]) => services.includes(name))
        .filter(([, service]) =>
          Object.values(service.environment ?? {}).some((v) =>
            new RegExp(`\\$\\{${secret}[:}]`).test(String(v)),
          ),
        )
        .map(([name]) => name)
        .sort();
      expect(inCompose.length, secret).toBeGreaterThan(0);
      expect(holders(secret), secret).toEqual(inCompose);
    }
    // KEDA's login is no service of Compose: the job that creates it has its password, and no other.
    expect(holders("LIBREDI_AUTOSCALER_DB_PASSWORD")).toEqual(["migrate"]);
    secrets.push("LIBREDI_AUTOSCALER_DB_PASSWORD");
    // And every key that is read is one of those, so that the list stays whole.
    const read = workloads(objects("full"))
      .flatMap(({ pod }) => containersOf(pod).flatMap((c) => c.env ?? []))
      .flatMap((v) => v.valueFrom?.secretKeyRef?.key ?? []);
    expect([...new Set(read)].sort()).toEqual([...secrets].sort());
  });

  it("shares the archive, as one user, between the services that share it in compose.yaml", () => {
    const sharing = workloads(objects("full")).filter(({ pod }) =>
      containersOf(pod).some((c) =>
        (c.volumeMounts ?? []).some((m) => m.mountPath === "/var/lib/libredi/archive"),
      ),
    );
    const inCompose = Object.entries(compose.services)
      .filter(([, service]) =>
        (service.volumes ?? []).some(
          (v) => typeof v === "object" && v.target === "/var/lib/libredi/archive",
        ),
      )
      .map(([name]) => name);
    expect(sharing.map((w) => w.component).sort()).toEqual(inCompose.sort());
    for (const { pod } of sharing) {
      expect(pod.securityContext).toMatchObject({ runAsUser: 10001, fsGroup: 10001 });
    }
    const claim = ofKind(objects("full"), "PersistentVolumeClaim").find(
      (c) => c.metadata.name === "libredi-archive",
    );
    expect(claim?.spec.accessModes).toEqual(["ReadWriteMany"]);
    expect(claim?.metadata.annotations?.["helm.sh/resource-policy"]).toBe("keep");
  });

  it("sends documents only to a translator that can map them, and restarts none for its archive", () => {
    // docs/translator.md: /readyz looks at the archive and the workers, /healthz at the process.
    const translator = workloads(objects("minimal")).find((w) => w.component === "translator")?.pod
      .containers[0];
    expect(translator?.readinessProbe?.httpGet?.path).toBe("/readyz");
    expect(translator?.livenessProbe?.httpGet?.path).toBe("/healthz");
    // It makes its own pool from the limits of the container, CPU and memory.
    expect(translator?.env?.map((v) => v.name)).not.toContain("TRANSLATOR_POOL_SIZE");
  });

  it("tells the garbage collector of the connectors a limit under that of the container", () => {
    const given = env("minimal", "connectors").filter((v) => v.name === "GOMEMLIMIT");
    expect(given.map((v) => v.value)).toEqual([
      compose.services["connectors"]?.environment?.["GOMEMLIMIT"],
    ]);
    const limit = workloads(objects("minimal")).find((w) => w.component === "connectors")?.pod
      .containers[0]?.resources?.limits.memory;
    expect(mebibytes(given[0]?.value?.replace("MiB", "Mi"))).toBeLessThan(mebibytes(limit));
    // Another limit has another value, once: Kubernetes takes the last of two.
    const own = template(["minimal.yaml"], { connectors: { env: { GOMEMLIMIT: "400MiB" } } });
    expect(
      workloads(own)
        .find((w) => w.component === "connectors")
        ?.pod.containers[0]?.env?.filter((v) => v.name === "GOMEMLIMIT"),
    ).toEqual([{ name: "GOMEMLIMIT", value: "400MiB" }]);
  });

  it("takes a service as ready when it can work, and restarts it only when it does not answer", () => {
    const own = workloads(objects("full")).filter((w) => !/migrate|proxy|sftp/.test(w.component));
    expect(own).toHaveLength(6);
    // The time that a service waits for its database as it starts (packages/service-kit).
    const startup = readFileSync(join(root, "packages/service-kit/src/startup.ts"), "utf8");
    expect(startup).toContain("options.giveUpAfterMs ?? 5 * 60_000");
    for (const { component, pod } of own) {
      const { startupProbe, readinessProbe, livenessProbe } = pod.containers[0] ?? {};
      expect(readinessProbe?.httpGet?.path, component).toBe("/readyz");
      // A database that is down must not restart every replica.
      expect(livenessProbe?.httpGet?.path, component).toBe("/healthz");
      expect(startupProbe?.httpGet?.path, component).toBe("/healthz");
      const { periodSeconds = 0, failureThreshold = 0 } = startupProbe ?? {};
      expect(periodSeconds * failureThreshold, component).toBeGreaterThan(5 * 60);
    }
  });

  it("gives the api the address of its database", () => {
    const given = new Map(env("full", "api").map((v) => [v.name, v.value]));
    expect(given.get("PGHOST")).toBe("postgres.example.org");
    expect(given.get("PGPORT")).toBe("6432");
  });

  it("checks the certificate of PostgreSQL unless told otherwise", () => {
    const urls = (name: (typeof names)[number]) =>
      workloads(objects(name)).flatMap(({ component, pod }) =>
        containersOf(pod)
          .flatMap((c) => c.env ?? [])
          .filter((v) => v.name === "LIBREDI_DATABASE_URL")
          .map((v) => `${component} ${v.value}`),
      );
    expect(urls("minimal").sort()).toEqual([
      "api postgres://libredi_api_login:$(LIBREDI_API_DB_PASSWORD)@postgres.example.org:5432/libredi?sslmode=verify-full",
      "connectors postgres://libredi_connectors_login:$(LIBREDI_CONNECTORS_DB_PASSWORD)@postgres.example.org:5432/libredi?sslmode=verify-full",
      "migrate postgres://libredi:$(POSTGRES_PASSWORD)@postgres.example.org:5432/libredi?sslmode=verify-full",
      "worker postgres://libredi_worker_login:$(LIBREDI_WORKER_DB_PASSWORD)@postgres.example.org:5432/libredi?sslmode=verify-full",
    ]);
    for (const url of urls("full")) {
      expect(url).toMatch(/\?sslmode=verify-full&sslrootcert=\/etc\/libredi\/database\/ca\.crt$/);
    }
    for (const url of urls("existing")) expect(url).toMatch(/\?sslmode=disable$/);
    // $(NAME) is the value of a variable that is declared before the one that uses it.
    for (const component of ["api", "worker", "connectors", "migrate"]) {
      const order = env("minimal", component).map((v) => v.name);
      const password = order.findIndex((n) => n.endsWith("_PASSWORD"));
      expect(password).toBeGreaterThanOrEqual(0);
      expect(password).toBeLessThan(order.indexOf("LIBREDI_DATABASE_URL"));
    }
  });

  it("finds the authority of PostgreSQL where the URL says, in every pod that reads it", () => {
    for (const { component, pod } of workloads(objects("full"))) {
      const container = pod.containers[0];
      if (!(container?.env ?? []).some((v) => v.value?.includes("/etc/libredi/database/ca.crt"))) {
        continue;
      }
      const mount = container?.volumeMounts?.find((m) => m.mountPath === "/etc/libredi/database");
      const volume = pod.volumes?.find((v) => v.name === mount?.name);
      expect(volume?.["configMap"], component).toEqual({
        name: "postgres-ca",
        items: [{ key: "ca.crt", path: "ca.crt" }],
      });
    }
  });

  /* ------------------------------------------------------------------------------ the proxy --- */

  it("gives the proxy the files of infra/caddy, with the names of the chart behind it", () => {
    for (const [set, prefix] of [
      ["minimal", "libredi"],
      ["existing", "edi"],
    ] as const) {
      const config = ofKind(objects(set), "ConfigMap").find(
        (c) => c.metadata.name === `${prefix}-proxy`,
      );
      const headless = ofKind(objects(set), "Service")
        .filter((s) => s.spec.clusterIP === "None")
        .map((s) => s.metadata.name);
      const files = config?.data ?? {};
      expect(Object.keys(files).sort()).toEqual(["Caddyfile", "routes.caddy", "server.caddy"]);
      for (const [file, text] of Object.entries(files)) {
        const own = text.replace(/(?<=^\t+)import upstream (\S+)$/gm, (_line, upstream: string) => {
          // The pods, and not the address of the Service: Caddy goes on to the next one.
          expect(headless).toContain(upstream);
          return `import upstream ${upstream.slice(prefix.length + 1, -"-pods".length)}`;
        });
        expect(own.trimEnd(), file).toBe(
          readFileSync(join(root, "infra/caddy", file), "utf8").trimEnd(),
        );
      }
    }
  });

  it("asks the proxy from inside, as Compose does: it counts the connections of the machine", () => {
    const [cmd, ...check] = compose.services["proxy"]?.healthcheck?.test ?? [];
    expect(cmd).toBe("CMD");
    const proxy = workloads(objects("full")).find((w) => w.component === "proxy")?.pod
      .containers[0];
    for (const probe of [proxy?.startupProbe, proxy?.readinessProbe, proxy?.livenessProbe]) {
      expect(probe).toMatchObject({ exec: { command: check } });
      expect(probe).not.toHaveProperty("httpGet");
    }
    // The name in that address is one it answers to.
    const hosts = proxy?.env?.find((v) => v.name === "LIBREDI_HOSTS")?.value?.split(" ");
    expect(hosts).toContain(new URL(check.at(-1) ?? "").hostname);
  });

  it("restarts the pods that read a file when it changes, and only those", () => {
    const templates = (values: object) =>
      Object.fromEntries(
        ofKind(template(["minimal.yaml"], values), "Deployment").map((d) => [
          d.metadata.labels?.["app.kubernetes.io/component"],
          JSON.stringify(d.spec.template),
        ]),
      );
    const before = templates({});
    const restarted = (values: object) => {
      const after = templates(values);
      return Object.keys(before).filter((name) => before[name] !== after[name]);
    };
    const endpoints = [{ name: "a", kind: "folder", folder: { dir: "/srv/a" } }];
    expect(restarted({ connectors: { config: { endpoints } } })).toEqual(["connectors"]);
    expect(restarted({ worker: { retention: { schemaVersion: 1, environments: {} } } })).toEqual([
      "worker",
    ]);
    expect(restarted({ proxy: { hosts: ["other.example.org"] } })).toEqual(["proxy"]);
  });

  it("names, as forwarders, the pods of the proxy and of the MCP server", () => {
    const headless = ofKind(objects("minimal"), "Service").filter(
      (s) => s.spec.clusterIP === "None",
    );
    const forwarders = (component: string) =>
      env("minimal", component)
        .find((v) => v.name === "LIBREDI_TRUSTED_FORWARDERS")
        ?.value?.split(",")
        .map(
          (name) =>
            headless.find((s) => s.metadata.name === name)?.spec.selector[
              "app.kubernetes.io/component"
            ],
        );
    expect(forwarders("api")).toEqual(["proxy", "mcp"]);
    expect(forwarders("mcp")).toEqual(["proxy"]);
  });

  it("believes nobody about the client until something is named in front of the proxy", () => {
    const trusted = (name: (typeof names)[number]) =>
      env(name, "proxy").find((v) => v.name === "LIBREDI_TRUSTED_PROXIES")?.value;
    expect(trusted("minimal")).toBe("127.0.0.1/32");
    expect(trusted("full")).toBe("10.42.0.0/16");
  });

  /* ------------------------------------------------------------------------- the migrations --- */

  it("applies the migrations once, before an installation or an upgrade, never on a rollback", () => {
    const jobs = ofKind(objects("minimal"), "Job");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.metadata.annotations).toMatchObject({
      "helm.sh/hook": "pre-install,pre-upgrade",
      "helm.sh/hook-delete-policy": "before-hook-creation",
    });
    const pod = workloads(jobs)[0]?.pod;
    expect(pod?.["restartPolicy"]).toBe("Never");
    expect(pod?.containers[0]?.command).toEqual(["node", "dist/migrate.js"]);
    // The wait it accepts is the one of Compose, which leaves it to the runner.
    const wait = /MAX_WAIT_SECONDS = (\d+);/.exec(
      readFileSync(join(root, "packages/db/src/migrate.ts"), "utf8"),
    )?.[1];
    expect(pod?.containers[0]?.env).toContainEqual({
      name: "LIBREDI_MIGRATE_MAX_WAIT_SECONDS",
      value: wait,
    });
    // What it needs exists before the chart does: no object of the chart but its own policy.
    const made = objects("full")
      .filter((o) => o.metadata.annotations?.["helm.sh/hook"] === undefined)
      .map((o) => o.metadata.name);
    for (const volume of workloads(ofKind(objects("full"), "Job"))[0]?.pod.volumes ?? []) {
      const source = volume["configMap"] as { name: string } | undefined;
      if (source !== undefined) expect(made).not.toContain(source.name);
    }
    // Its policy is there first.
    const policy = ofKind(objects("minimal"), "NetworkPolicy").find(
      (p) => p.metadata.name === "libredi-migrate",
    );
    expect(Number(policy?.metadata.annotations?.["helm.sh/hook-weight"])).toBeLessThan(
      Number(jobs[0]?.metadata.annotations?.["helm.sh/hook-weight"]),
    );
  });

  /* ---------------------------------------------------------------------------- the network --- */

  const policies = (name: (typeof names)[number]) =>
    ofKind(objects(name), "NetworkPolicy").map((object) => object.spec as Policy);

  it("lets the services call each other as they do in Compose, and no other way", () => {
    const edges: string[] = [];
    for (const from of services) {
      for (const to of services) {
        if (from === to) continue;
        for (const port of [80, 2022, 8080, 9464]) {
          if (allowed(policies("full"), labelsOf(from), labelsOf(to), port)) {
            edges.push(`${from} -> ${to}:${port}`);
          }
        }
      }
    }
    expect(edges.sort()).toEqual([
      "api -> connectors:8080",
      "connectors -> api:8080",
      "connectors -> sftp-gateway:8080",
      "mcp -> api:8080",
      "proxy -> api:8080",
      "proxy -> mcp:8080",
      "proxy -> web:8080",
      "sftp-gateway -> connectors:8080",
      "worker -> translator:8080",
    ]);
    // Each of them shares a network in compose.yaml: the chart opens nothing that Compose closes.
    for (const edge of edges) {
      const [from = "", to = ""] = edge.replace(/:\d+$/, "").split(" -> ");
      const shared = (compose.services[from]?.networks ?? []).filter((n) =>
        (compose.services[to]?.networks ?? []).includes(n),
      );
      expect(shared.length, edge).toBeGreaterThan(0);
    }
  });

  it("refuses everything to and from a pod of the release that has no rule of its own", () => {
    const stranger = labelsOf("something-new");
    for (const name of ["minimal", "full"] as const) {
      for (const other of services) {
        expect(allowed(policies(name), stranger, labelsOf(other), 8080)).toBe(false);
        expect(allowed(policies(name), labelsOf(other), stranger, 8080)).toBe(false);
      }
    }
  });

  const egressOf = (name: (typeof names)[number], component: string) =>
    policies(name)
      .filter((p) => selects(p.podSelector.matchLabels, labelsOf(component)))
      .flatMap((p) => p.egress ?? []);

  it("lets only the connectors reach the Internet, and no private network they are not told", () => {
    // The guard of the service, which refuses the same networks (services/connectors).
    const guard = readFileSync(join(root, "services/connectors/internal/egress/egress.go"), "utf8");
    const refused = /var refused = mustPrefixes\(([\s\S]*?)^\)/m.exec(guard)?.[1] ?? "";
    const networks = [...refused.matchAll(/^\t"([^"]+)"/gm)].map((m) => m[1]);
    expect(networks.length).toBeGreaterThan(15);
    for (const component of services) {
      const blocks = egressOf("full", component).flatMap((rule) =>
        (rule.to ?? []).flatMap((peer) => peer.ipBlock ?? []),
      );
      if (component !== "connectors") {
        expect(blocks, component).toEqual([]);
        continue;
      }
      expect(blocks.map((b) => b.cidr)).toEqual(["0.0.0.0/0", "::/0", "10.30.0.0/24"]);
      // NAT64 gives an address to the private IPv4 networks too: the service looks inside it.
      expect(blocks.flatMap((b) => b.except ?? []).sort()).toEqual(
        [...networks, "64:ff9b::/96"].sort(),
      );
    }
  });

  it("gives the translator and the console no way out at all", () => {
    for (const component of ["translator", "web"]) {
      expect(egressOf("full", component)).toEqual([]);
    }
  });

  it("lets the services that have a login reach PostgreSQL, on its port", () => {
    const reaching = services.filter((component) =>
      egressOf("full", component).some((rule) => rule.ports?.some((p) => p.port === 6432)),
    );
    const inCompose = services.filter((name) =>
      Object.keys(compose.services[name]?.environment ?? {}).some(
        (v) => v === "LIBREDI_DATABASE_URL" || v === "SFTPGO_DATA_PROVIDER__HOST",
      ),
    );
    expect(reaching.sort()).toEqual(inCompose.sort());
  });

  it("writes no rule without a peer, which would accept everyone", () => {
    for (const name of names) {
      for (const policy of policies(name)) {
        for (const rule of policy.ingress ?? []) expect(rule.from?.length).toBeGreaterThan(0);
        for (const rule of policy.egress ?? []) expect(rule.to?.length).toBeGreaterThan(0);
        for (const rule of [...(policy.ingress ?? []), ...(policy.egress ?? [])]) {
          // Only the connectors choose their ports: partners have theirs.
          if (rule.ports === undefined) {
            expect(policy.podSelector.matchLabels["app.kubernetes.io/component"]).toBe(
              "connectors",
            );
          }
        }
      }
    }
    // Nobody is named in front of the proxy: nobody reaches it.
    const proxy = ofKind(objects("minimal"), "NetworkPolicy").find(
      (p) => p.metadata.name === "libredi-proxy",
    );
    expect(proxy?.spec.ingress).toBeUndefined();
    expect(ofKind(objects("existing"), "NetworkPolicy")).toEqual([]);
  });

  it("publishes nothing outside the cluster until it is asked to", () => {
    expect(ofKind(objects("minimal"), "Ingress")).toEqual([]);
    for (const service of ofKind(objects("minimal"), "Service")) {
      expect(service.spec.type, service.metadata.name).toBe("ClusterIP");
    }
    // The gateway keeps the address of the client, which it bans by, and never shows its REST API.
    const published = ofKind(objects("full"), "Service").filter((s) => s.spec.type !== "ClusterIP");
    expect(published.map((s) => s.metadata.name)).toEqual(["libredi-sftp"]);
    expect(published[0]?.spec).toMatchObject({
      externalTrafficPolicy: "Local",
      ports: [{ name: "sftp", port: 22, targetPort: "sftp" }],
    });
    const ingress = ofKind(objects("full"), "Ingress")[0];
    expect(ingress?.spec.tls[0].hosts).toEqual(["edi.example.org", "console.example.org"]);
  });

  /* ------------------------------------------------------------------------ the autoscaling --- */

  it("counts, for each consumer, the jobs that wait in the queues it consumes", () => {
    const scaled = ofKind(objects("full"), "ScaledObject");
    expect(scaled.map((s) => s.metadata.name)).toEqual(["libredi-worker", "libredi-connectors"]);
    const queues = scaled.map((s) => {
      const query: string = s.spec.triggers[0].metadata.query;
      // At most what the most replicas ask for, however long the queue.
      const { maxReplicaCount, minReplicaCount, triggers } = s.spec;
      const target = Number(triggers[0].metadata.targetQueryValue);
      // By the index of each kind of job (packages/db/src/autoscaler.test.ts looks at the plan).
      const counted = [...new Set([...query.matchAll(/pgmq\.q_(\w+)/g)].map((m) => m[1]))];
      const each = counted.flatMap((queue) =>
        ["IS NULL", "IS NOT NULL"].map(
          (read) =>
            `(SELECT vt FROM pgmq.q_${queue} WHERE last_read_at ${read} AND vt <= statement_timestamp() LIMIT ${maxReplicaCount * target})`,
        ),
      );
      expect(query).toBe(`SELECT count(*) FROM (${each.join(" UNION ALL ")}) AS waiting`);
      expect(minReplicaCount).toBeGreaterThanOrEqual(1);
      return counted;
    });
    expect(queues).toEqual([["messages", "worker_events"], ["connectors_deliver"]]);
    // The login that the migration job creates may read each of them (packages/db).
    const login = readFileSync(join(root, "packages/db/src/autoscaler.ts"), "utf8");
    expect(login).toContain('AUTOSCALER_ROLE = "libredi_autoscaler"');
    expect(scaled[0]?.spec.triggers[0].metadata.userName).toBe("libredi_autoscaler");
    const readable = /AUTOSCALER_QUEUES = \[([^\]]*)\]/.exec(login)?.[1] ?? "";
    expect([...readable.matchAll(/"(\w+)"/g)].map((m) => m[1]).sort()).toEqual(
      queues.flat().sort(),
    );
  });

  it("gives the migration job the password of that login only when something counts with it", () => {
    const given = (name: (typeof names)[number]) =>
      env(name, "migrate").some((v) => v.name === "LIBREDI_AUTOSCALER_DB_PASSWORD");
    expect([given("minimal"), given("full"), given("existing")]).toEqual([false, true, true]);
  });

  it("leaves the number of replicas to the autoscaler when there is one", () => {
    const fixed = (name: (typeof names)[number]) =>
      ofKind(objects(name), "Deployment")
        .filter((d) => d.spec.replicas !== undefined)
        .map((d) => d.metadata.labels?.["app.kubernetes.io/component"])
        .sort();
    expect(fixed("full")).toEqual(["mcp", "proxy", "sftp-gateway", "web"]);
    expect(fixed("existing")).toContain("worker");
    expect(ofKind(objects("minimal"), "ScaledObject")).toEqual([]);
    expect(ofKind(objects("minimal"), "HorizontalPodAutoscaler")).toEqual([]);
    expect(ofKind(objects("existing"), "TriggerAuthentication")).toHaveLength(1);
  });

  it("adds a replica before its CPU is at its limit, and takes them away slowly", () => {
    const scalers = ofKind(objects("full"), "HorizontalPodAutoscaler");
    expect(scalers.map((s) => s.metadata.name)).toEqual(["libredi-api", "libredi-translator"]);
    for (const scaler of scalers) {
      const component = scaler.metadata.labels?.["app.kubernetes.io/component"];
      const limit = workloads(objects("full")).find((w) => w.component === component)?.pod
        .containers[0]?.resources?.limits.cpu;
      // A value and not a share of the request, which an ordinary burst is many times over.
      const target = scaler.spec.metrics[0].resource.target;
      expect(target.type).toBe("AverageValue");
      expect(cpus(target.averageValue)).toBeLessThan(cpus(limit));
      expect(cpus(target.averageValue)).toBeGreaterThanOrEqual(cpus(limit) / 2);
    }
    const behaviors = scalers
      .map((s) => s.spec.behavior)
      .concat(
        ofKind(objects("full"), "ScaledObject").map(
          (s) => s.spec.advanced.horizontalPodAutoscalerConfig.behavior,
        ),
      );
    expect(behaviors).toHaveLength(4);
    for (const behavior of behaviors) {
      expect(behavior.scaleDown.policies).toEqual([{ type: "Pods", value: 1, periodSeconds: 60 }]);
    }
  });

  it("counts the connections as docs/operations.md does", () => {
    const operations = readFileSync(join(root, "docs/operations.md"), "utf8");
    expect(operations).toContain("`LIBREDI_WORKER_CONCURRENCY` + 8: 12 by default");
    expect(operations).toContain("2 fewer with `LIBREDI_WORKER_NOTIFY=off`");
    expect(operations).toContain("| An api replica | Up to 10,");
    expect(operations).toContain("The deliver concurrency + 4 (8 by default,");
    expect(operations).toContain(
      "2 for the stored secrets; and 1 for the leases of the endpoints it polls, however many: 11 by default",
    );
  });

  it("refuses more replicas than PostgreSQL has connections for", () => {
    // 200 less 3, for (n + 2) workers of 12, 4 apis of 10 and 4 connectors of 11.
    const workers = (replicas: number) => refusal({ worker: { replicas } });
    expect(workers(7)).toBe("accepted");
    expect(workers(8)).toMatch(/take 204 connections and PostgreSQL has 197/);
    // The most replicas of an autoscaler count, not those it starts with.
    const scaled = (values: object, maxConnections = 200) =>
      refusal({
        database: { maxConnections },
        worker: { autoscaling: { enabled: true, maxReplicas: 7 }, ...values },
      });
    expect(scaled({})).toBe("accepted");
    expect(scaled({}, 190)).toMatch(/take 193 connections and PostgreSQL has 187/);
    expect(scaled({ env: { LIBREDI_WORKER_CONCURRENCY: 8 } })).toMatch(/take 229 connections/);
    expect(
      scaled({ env: { LIBREDI_WORKER_CONCURRENCY: 4, LIBREDI_WORKER_NOTIFY: "off" } }, 178),
    ).toBe("accepted");
    // What the chart offers fits what it asks of PostgreSQL.
    const on = { autoscaling: { enabled: true } };
    expect(refusal({ api: on, worker: on, translator: on, connectors: on })).toBe("accepted");
  });

  it("refuses more replicas of a service than its login may open connections for", () => {
    // The share that the migration job gives each login (packages/db/src/logins.ts).
    const logins = readFileSync(join(root, "packages/db/src/logins.ts"), "utf8");
    expect(logins).toContain("export const LOGIN_SHARE = 75;");
    expect(logins).toContain("const FEWEST = 10;");
    const workers = (maxReplicas: number) =>
      refusal({
        database: { maxConnections: 500 },
        worker: { autoscaling: { enabled: true, maxReplicas } },
      });
    // (29 + 2) workers of 12 are the 372 of their login, and one more would still fit the 497.
    expect(workers(29)).toBe("accepted");
    expect(workers(30)).toMatch(/the worker takes 384 connections and its login may open 372/);
    const api = { replicas: 8, env: { LIBREDI_API_DATABASE_CONNECTIONS: 38 } };
    expect(refusal({ database: { maxConnections: 500 }, api })).toMatch(
      /the api takes 380 connections and its login may open 372/,
    );
  });

  /** The seconds of preStop, of the whole stop, and that a new pod waits before the next one. */
  const timing = (component: string) => {
    const spec = ofKind(objects("minimal"), "Deployment").find(
      (d) => d.metadata.labels?.["app.kubernetes.io/component"] === component,
    )?.spec;
    return {
      linger: spec.template.spec.containers[0].lifecycle.preStop.sleep.seconds as number,
      grace: spec.template.spec.terminationGracePeriodSeconds as number,
      settle: (spec.minReadySeconds ?? 0) as number,
    };
  };

  it("lets a pod serve until the proxy has forgotten it, then finish its requests", () => {
    // 30 s in the cache of the DNS, and the refresh of the "dynamic a" upstreams of infra/caddy.
    const routes = readFileSync(join(root, "infra/caddy/routes.caddy"), "utf8");
    const refresh = Number(/^\t\t\trefresh (\d+)s$/m.exec(routes)?.[1]);
    expect(refresh).toBeGreaterThan(0);
    for (const component of ["api", "mcp", "web"]) {
      expect(timing(component).linger, component).toBeGreaterThan(30 + refresh);
    }
    for (const component of services.filter((name) => !/migrate|sftp/.test(name))) {
      // What Docker gives it, which compose.test.ts compares with what it takes.
      const given = Number.parseInt(String(compose.services[component]?.stop_grace_period), 10);
      expect(given, component).toBeGreaterThan(0);
      expect(timing(component).grace, component).toBeGreaterThanOrEqual(
        timing(component).linger + given,
      );
    }
  });

  it("replaces the pods that hold connections one by one, as the count of them supposes", () => {
    for (const component of ["api", "worker", "connectors"]) {
      const { grace, settle } = timing(component);
      expect(settle, component).toBeGreaterThanOrEqual(grace);
    }
  });

  it("stops what uses the database for a maintenance, and runs no migration", () => {
    const stopped = template(["minimal.yaml", "full.yaml"], { maintenance: true });
    const replicas = Object.fromEntries(
      ofKind(stopped, "Deployment").map((d) => [
        d.metadata.labels?.["app.kubernetes.io/component"],
        d.spec.replicas,
      ]),
    );
    expect(replicas).toMatchObject({ api: 0, worker: 0, connectors: 0, proxy: 2, web: 2 });
    // Every service with a login of ours is one of those.
    const logins = workloads(stopped)
      .filter((w) =>
        (w.pod.containers[0]?.env ?? []).some((v) => v.name === "LIBREDI_DATABASE_URL"),
      )
      .map((w) => w.component);
    expect(logins.sort()).toEqual(["api", "connectors", "worker"]);
    // KEDA would start them again; a HorizontalPodAutoscaler leaves what has no replica alone.
    for (const object of ofKind(stopped, "ScaledObject")) {
      expect(object.metadata.annotations).toEqual({ "autoscaling.keda.sh/paused-replicas": "0" });
    }
    expect(ofKind(stopped, "Job")).toEqual([]);
    for (const object of ofKind(objects("full"), "ScaledObject")) {
      expect(object.metadata.annotations).toBeUndefined();
    }
  });

  /* ------------------------------------------------------------------- the values it refuses --- */

  it.each<[string, RegExp, object]>([
    ["no Secret", /existingSecret is empty/, { existingSecret: "" }],
    ["no database", /database\.host is empty/, { database: { host: "" } }],
    ["no host name", /proxy\.hosts is empty/, { proxy: { hosts: [] } }],
    ["no digest", /image\.digests\.web is empty/, { image: { digests: { web: "" } } }],
    ["a tag instead of a digest", /digests\/web/, { image: { digests: { web: "latest" } } }],
    [
      "nowhere for PostgreSQL",
      /networkPolicy\.database is empty/,
      { networkPolicy: { database: [] } },
    ],
    [
      "an Ingress that no controller is named for",
      /networkPolicy\.proxy is empty/,
      { ingress: { enabled: true, tlsSecret: "tls" }, proxy: { trustedProxies: "10.0.0.0/8" } },
    ],
    [
      "an Ingress without TLS",
      /ingress\.tlsSecret is empty/,
      {
        ingress: { enabled: true },
        networkPolicy: { proxy: [{ podSelector: {} }] },
        proxy: { trustedProxies: "10.0.0.0/8" },
      },
    ],
    [
      "someone in front of the proxy whose word on the client is not settled",
      /proxy\.trustedProxies is empty/,
      { networkPolicy: { proxy: [{ podSelector: {} }] } },
    ],
    ["metrics for nobody", /networkPolicy\.metrics is empty/, { metrics: { enabled: true } }],
    [
      "a secret among the settings",
      /invalid propertyName 'LIBREDI_ADMIN_TOKEN'/,
      { api: { env: { LIBREDI_ADMIN_TOKEN: "x" } } },
    ],
    ["a name it does not know", /sftp/, { sftp: { enabled: true } }],
    ["no replica", /replicas/, { worker: { replicas: 0 } }],
    ["a ban score that SFTPGo does not start with", /banScore/, { sftpGateway: { banScore: 3 } }],
    [
      "a scale to zero",
      /minReplicas/,
      { worker: { autoscaling: { enabled: true, minReplicas: 0 } } },
    ],
    [
      "a least above the most",
      /minReplicas is greater than maxReplicas/,
      { translator: { autoscaling: { enabled: true, minReplicas: 9 } } },
    ],
    [
      "migrations longer than their job",
      /maxWaitSeconds is not below migrate\.activeDeadlineSeconds/,
      { migrate: { maxWaitSeconds: 1800 } },
    ],
    ["TLS that checks nothing", /sslMode/, { database: { sslMode: "require" } }],
    [
      "a queue whose name is SQL",
      /queue/,
      { connectors: { config: { deliver: { queue: "a; DROP TABLE b" } } } },
    ],
    ["a container without limits", /limits/, { web: { resources: { limits: null } } }],
    [
      "a drop folder over a folder of the image",
      /mountPath/,
      { connectors: { dropFolders: [{ name: "a", existingClaim: "a", mountPath: "/etc/ssl" }] } },
    ],
  ])("refuses %s", (_label, message, values) => {
    expect(refusal(values)).toMatch(message);
  });

  /* ------------------------------------------------------------- the checks above can fail --- */

  describe("the check of a pod", () => {
    const good = () =>
      structuredClone(workloads(objects("full")).find((w) => w.component === "api")) as Workload;
    const broken = (change: (pod: PodSpec, container: Container) => void): string[] => {
      const workload = good();
      change(workload.pod, workload.pod.containers[0] as Container);
      return podProblems(workload);
    };
    it.each<[string, (pod: PodSpec, container: Container) => void]>([
      ["[user]", (pod) => Object.assign(pod.securityContext, { runAsNonRoot: false })],
      ["[user]", (pod) => Object.assign(pod.securityContext, { runAsUser: 0 })],
      ["[user]", (_pod, c) => Object.assign(c.securityContext ?? {}, { runAsUser: 0 })],
      ["[seccomp]", (pod) => Object.assign(pod.securityContext, { seccompProfile: undefined })],
      [
        "[sysctl]",
        (pod) => Object.assign(pod.securityContext, { sysctls: [{ name: "kernel.x" }] }),
      ],
      ["[host]", (pod) => Object.assign(pod, { hostNetwork: true })],
      ["[token]", (pod) => Object.assign(pod, { automountServiceAccountToken: undefined })],
      ["[links]", (pod) => Object.assign(pod, { enableServiceLinks: undefined })],
      ["[volumes]", (pod) => pod.volumes?.push({ name: "x", hostPath: { path: "/" } })],
      ["[volumes]", (pod) => pod.volumes?.push({ name: "x", emptyDir: {} })],
      [
        "[read-only]",
        (_pod, c) => Object.assign(c.securityContext ?? {}, { readOnlyRootFilesystem: false }),
      ],
      [
        "[escalation]",
        (_pod, c) => Object.assign(c.securityContext ?? {}, { allowPrivilegeEscalation: true }),
      ],
      [
        "[capabilities]",
        (_pod, c) =>
          Object.assign(c.securityContext ?? {}, {
            capabilities: { drop: ["ALL"], add: ["NET_RAW"] },
          }),
      ],
      ["[image]", (_pod, c) => Object.assign(c, { image: "libredi-api:latest" })],
      ["[image]", (_pod, c) => Object.assign(c, { image: "libredi-api:1.0.0" })],
      ["[resources]", (_pod, c) => Object.assign(c.resources ?? {}, { limits: { cpu: 1 } })],
      ["[secrets]", (_pod, c) => c.env?.push({ name: "LIBREDI_ADMIN_TOKEN", value: "x" })],
      ["[secrets]", (_pod, c) => c.env?.push({ name: "URL", value: "postgres://a:b@c/d" })],
      ["[health]", (_pod, c) => Object.assign(c, { livenessProbe: undefined })],
    ])("finds a %s problem", (rule, change) => {
      expect(podProblems(good())).toEqual([]);
      expect(broken(change).filter((p) => p.startsWith(rule))).not.toEqual([]);
    });
  });
});
