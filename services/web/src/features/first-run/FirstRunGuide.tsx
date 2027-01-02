import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { BusyButton } from "../../focus.tsx";
import { useI18n } from "../../i18n/i18n.tsx";
import { ProblemMessage } from "../../ProblemMessage.tsx";
import { identifierProblem } from "../../routes/PartnersPage.tsx";
import { roleAllows, useMe, useSession } from "../../session.tsx";
import { readSetting, writeSetting } from "../../storage.ts";
import {
  canonicalJson,
  EXAMPLES,
  type ExampleFlow,
  exampleOf,
  readMapping,
  sentBy,
} from "./examples.ts";

type Identifier = Components["schemas"]["PartnerIdentifier"];
type Partner = Components["schemas"]["Partner"];
type Flow = Components["schemas"]["Flow"];

/** Set to "1" when an administrator hides the guide on this browser. */
export const HIDDEN_KEY = "libredi.firstRun.hidden";

const SCHEMES: readonly Identifier["scheme"][] = [
  "gln",
  "siret",
  "duns",
  "edifact",
  "x12",
  "other",
];

type StepState = "done" | "current" | "later" | "unavailable";

/** A partner of the name asked exists with other identifiers: the guide says it in words. */
class OtherPartner extends Error {
  override readonly name = "OtherPartner";
}

/**
 * The first-run guide of the dashboard: a partner, an endpoint, a flow from an example, a test
 * message, then promotion. For an administrator only, while not hidden. What is done is read from
 * the data of the test environment, never from a flag, so it is right after a reload.
 */
export function FirstRunGuide() {
  const me = useMe();
  const { t } = useI18n();
  const [hidden, setHidden] = useState(() => readSetting(HIDDEN_KEY) === "1");
  const showButton = useRef<HTMLButtonElement>(null);
  const guideHeading = useRef<HTMLHeadingElement>(null);
  const moved = useRef<"hide" | "show" | undefined>(undefined);
  useEffect(() => {
    if (moved.current === "hide") showButton.current?.focus();
    if (moved.current === "show") guideHeading.current?.focus();
    moved.current = undefined;
  }, [hidden]);

  if (!roleAllows(me.role, "admin") || !me.environments.includes("test")) return null;
  if (hidden) {
    return (
      <p>
        <button
          ref={showButton}
          type="button"
          onClick={() => {
            writeSetting(HIDDEN_KEY, undefined);
            moved.current = "show";
            setHidden(false);
          }}
        >
          {t("firstRun.show")}
        </button>
      </p>
    );
  }
  return (
    <GuideBody
      headingRef={guideHeading}
      onHide={() => {
        writeSetting(HIDDEN_KEY, "1");
        moved.current = "hide";
        setHidden(true);
      }}
    />
  );
}

function GuideBody({
  headingRef,
  onHide,
}: {
  headingRef: React.RefObject<HTMLHeadingElement | null>;
  onHide: () => void;
}) {
  const { t } = useI18n();
  const { api } = useSession();
  const production = useMe().environments.includes("production");
  const titleId = useId();

  const partners = useQuery({
    queryKey: ["partners", "test"],
    queryFn: () => api.listPartners({ params: { environment: "test" } }),
  });
  const endpoints = useQuery({
    queryKey: ["endpoints", "test"],
    queryFn: () => api.listEndpoints({ params: { environment: "test" } }),
  });
  const flows = useQuery({
    queryKey: ["flows", "test"],
    queryFn: () => api.listFlows({ params: { environment: "test" } }),
  });
  const messages = useQuery({
    queryKey: ["messages", "first-run"],
    queryFn: () => api.listMessages({ query: { environment: "test", limit: "20" } }),
  });
  const productionFlows = useQuery({
    queryKey: ["flows", "production"],
    queryFn: () => api.listFlows({ params: { environment: "production" } }),
    enabled: production,
  });

  const headings = useRef<(HTMLHeadingElement | null)[]>([]);
  // The step that was current when an action succeeded: the focus moves once another one is.
  const focusFrom = useRef<number | null>(null);
  const queries = [partners, endpoints, flows, messages, ...(production ? [productionFlows] : [])];
  const failed = queries.find((query) => query.isError);
  const loading = queries.some((query) => query.isPending);

  const testEndpoints = endpoints.data?.items ?? [];
  const recent = messages.data?.items ?? [];
  // A duplicate is not processed: what happened is told by the message it repeats (#666).
  const last = recent.find((message) => message.state !== "duplicate");
  const done = [
    (partners.data?.items.length ?? 0) > 0,
    // A flow needs both: the partner's endpoint and the ERP's (an endpoint of no partner).
    testEndpoints.some((endpoint) => endpoint.partnerId !== null) &&
      testEndpoints.some((endpoint) => endpoint.partnerId === null),
    (flows.data?.items.length ?? 0) > 0,
    // A message that went through, not one that failed: the flow works.
    recent.some((message) => message.state === "delivered" || message.state === "acknowledged"),
    !production || (productionFlows.data?.items.length ?? 0) > 0,
  ];
  const current = loading ? -2 : done.indexOf(false);
  const stateOf = (index: number): StepState =>
    index === 4 && !production
      ? "unavailable"
      : done[index] === true
        ? "done"
        : index === current
          ? "current"
          : "later";

  // After an action succeeds, the focus goes to the heading of the step that is now current.
  useEffect(() => {
    if (focusFrom.current === null || loading || current === focusFrom.current) return;
    focusFrom.current = null;
    if (current >= 0) headings.current[current]?.focus();
    else headingRef.current?.focus();
  }, [current, loading, headingRef]);
  // The steps fold once the last is done, however late that is known: what had the focus in them is
  // gone, and the browser gave it to the document.
  const before = useRef(current);
  useEffect(() => {
    if (before.current >= 0 && current === -1 && document.activeElement === document.body) {
      headingRef.current?.focus({ preventScroll: true });
    }
    before.current = current;
  }, [current, headingRef]);
  const progressed = () => {
    const from = current;
    focusFrom.current = from;
    // Not later than this: a change that a refetch brings much later must not take the focus.
    setTimeout(() => {
      if (focusFrom.current === from) focusFrom.current = null;
    }, 5000);
  };

  const testPartners = partners.data?.items ?? [];
  const testFlows = flows.data?.items ?? [];
  // The flow the last steps talk about: the one made from an example, else the first.
  const target: Flow | undefined =
    testFlows.find((flow) => EXAMPLES.some((example) => example.flowName === flow.name)) ??
    testFlows[0];
  // A flow that did not come from an example has no file of ours to send.
  const targetExample = EXAMPLES.find((example) => example.flowName === target?.name);

  const heading = (index: number, key: Parameters<typeof t>[0]) => (
    <h3
      ref={(element) => {
        headings.current[index] = element;
      }}
      tabIndex={-1}
    >
      {t(key)}
    </h3>
  );
  const statusWord = (state: StepState) => (
    <p className="hint">
      <strong>
        {t(
          state === "done"
            ? "firstRun.status.done"
            : state === "current"
              ? "firstRun.status.current"
              : state === "unavailable"
                ? "firstRun.status.unavailable"
                : "firstRun.status.later",
        )}
      </strong>
    </p>
  );
  const item = (index: number, key: Parameters<typeof t>[0], body: ReactNode) => {
    const state = stateOf(index);
    return (
      <li key={key} aria-current={state === "current" ? "step" : undefined}>
        {heading(index, key)}
        {statusWord(state)}
        {state === "later" && <p className="hint">{t("firstRun.later")}</p>}
        {body}
      </li>
    );
  };

  const steps = (
    <ol className="plain">
      {item(
        0,
        "firstRun.partner.title",
        <PartnerStep
          state={stateOf(0)}
          production={production}
          count={testPartners.length}
          onProgress={progressed}
        />,
      )}
      {item(1, "firstRun.endpoint.title", <EndpointStep state={stateOf(1)} />)}
      {item(
        2,
        "firstRun.flow.title",
        <FlowStep
          state={stateOf(2)}
          partners={testPartners}
          endpoints={endpoints.data?.items ?? []}
          flowCount={testFlows.length}
          onProgress={progressed}
        />,
      )}
      {item(
        3,
        "firstRun.message.title",
        <MessageStep
          state={stateOf(3)}
          flow={target}
          example={targetExample}
          partner={testPartners.find((partner) => partner.id === target?.partnerId)}
          endpoints={testEndpoints}
          firstMessageId={
            recent.find((m) => m.state === "delivered" || m.state === "acknowledged")?.id ??
            last?.id ??
            recent[0]?.duplicateOf ??
            undefined
          }
          lastFailed={last?.state === "failed" ? last.id : undefined}
          onProgress={progressed}
        />,
      )}
      {item(4, "firstRun.promotion.title", <PromotionStep state={stateOf(4)} flow={target} />)}
    </ol>
  );
  return (
    <section aria-labelledby={titleId}>
      <h2 id={titleId} ref={headingRef} tabIndex={-1}>
        {t("firstRun.title")}
      </h2>
      {current !== -1 && <p>{t("firstRun.intro")}</p>}
      {loading && !failed && <p role="status">{t("firstRun.loading")}</p>}
      {failed !== undefined && <ProblemMessage error={failed.error} message="firstRun.error" />}
      {current === -1 && !loading && <p role="status">{t("firstRun.allDone")}</p>}
      {!loading &&
        failed === undefined &&
        (current === -1 ? (
          // Out of the way of what is below it: the steps are there for whoever wants them again.
          <details>
            <summary>{t("firstRun.steps")}</summary>
            {steps}
          </details>
        ) : (
          steps
        ))}
      <p>
        <button type="button" className="secondary" onClick={onHide}>
          {t("firstRun.hide")}
        </button>
      </p>
    </section>
  );
}

function PartnerStep({
  state,
  production,
  count,
  onProgress,
}: {
  state: StepState;
  production: boolean;
  count: number;
  onProgress: () => void;
}) {
  const { t } = useI18n();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  const [name, setName] = useState("");
  const [test, setTest] = useState<Identifier>({ scheme: "gln", qualifier: "14", value: "" });
  const [alsoProduction, setAlsoProduction] = useState(false);
  const [live, setLive] = useState<Identifier>({ scheme: "gln", qualifier: "14", value: "" });
  const [invalid, setInvalid] = useState<ReturnType<typeof identifierProblem>>();
  const [status, setStatus] = useState("");

  const save = useMutation({
    mutationFn: async () => {
      setStatus("");
      const named = name.trim();
      // A partner of that name already made (by an earlier try) is kept, not made twice; one
      // with other identifiers is another partner, which the guide does not take for this one.
      const ensure = async (environment: "test" | "production", identifier: Identifier) => {
        const found = (await api.listPartners({ params: { environment } })).items.find(
          (partner) => partner.name === named,
        );
        if (found === undefined) {
          return api.createPartner({
            params: { environment },
            body: { name: named, identifiers: [identifier] },
          });
        }
        const same = found.identifiers.some(
          (known) =>
            known.scheme === identifier.scheme &&
            known.qualifier === identifier.qualifier &&
            known.value === identifier.value.trim(),
        );
        if (!same) {
          throw new OtherPartner(
            t("firstRun.partner.otherIdentifiers", {
              name: named,
              environment: t(`environment.${environment}`),
            }),
          );
        }
        return found;
      };
      // Production first: the test partner marks the step done and closes the form, so a refusal
      // in production must come while the form is still there to try again.
      if (alsoProduction) await ensure("production", live);
      const created = await ensure("test", test);
      onProgress();
      await queryClient.invalidateQueries({ queryKey: ["partners"] });
      setStatus(
        t(alsoProduction ? "firstRun.partner.createdBoth" : "firstRun.partner.createdTest", {
          name: created.name,
        }),
      );
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const problem = [test, ...(alsoProduction ? [live] : [])]
      .map(identifierProblem)
      .find((found) => found !== undefined);
    setInvalid(problem);
    if (problem === undefined) save.mutate();
  };

  const identifierFields = (
    prefix: string,
    legend: Parameters<typeof t>[0],
    value: Identifier,
    set: (next: Identifier) => void,
  ) => (
    <fieldset>
      <legend>{t(legend)}</legend>
      <div className="row">
        <label>
          {t("partners.identifier.scheme")}
          <select
            id={`${prefix}-scheme`}
            value={value.scheme}
            onChange={(event) =>
              set({ ...value, scheme: event.target.value as Identifier["scheme"] })
            }
          >
            {SCHEMES.map((scheme) => (
              <option key={scheme} value={scheme}>
                {t(`partners.scheme.${scheme}`)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("partners.identifier.qualifier")}
          <input
            maxLength={4}
            value={value.qualifier}
            onChange={(event) => set({ ...value, qualifier: event.target.value })}
          />
        </label>
        <label>
          {t("partners.identifier.value")}
          <input
            required
            maxLength={35}
            value={value.value}
            onChange={(event) => set({ ...value, value: event.target.value.trim() })}
          />
        </label>
      </div>
    </fieldset>
  );

  return (
    <>
      <p>{t("firstRun.partner.text")}</p>
      {state === "done" && (
        <p>
          {t("firstRun.partner.done", { count })}{" "}
          <Link to="/partners">{t("firstRun.partner.link")}</Link>
        </p>
      )}
      {state === "current" && (
        <form onSubmit={submit}>
          <label htmlFor={`${id}-name`}>{t("partners.column.name")}</label>
          <input
            id={`${id}-name`}
            required
            maxLength={200}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          {identifierFields(`${id}-test`, "firstRun.partner.testIdentifier", test, setTest)}
          {production && (
            <>
              <label className="inline">
                <input
                  type="checkbox"
                  checked={alsoProduction}
                  onChange={(event) => setAlsoProduction(event.target.checked)}
                />
                {t("firstRun.partner.alsoProduction")}
              </label>
              {alsoProduction &&
                identifierFields(
                  `${id}-live`,
                  "firstRun.partner.productionIdentifier",
                  live,
                  setLive,
                )}
            </>
          )}
          {invalid !== undefined && <p role="alert">{t(invalid)}</p>}
          <BusyButton type="submit" busy={save.isPending}>
            {t("firstRun.partner.create")}
          </BusyButton>
        </form>
      )}
      {save.isError &&
        (save.error instanceof OtherPartner ? (
          <p role="alert">{save.error.message}</p>
        ) : (
          <ProblemMessage error={save.error} message="partners.saveError" />
        ))}
      <p role="status">{status}</p>
    </>
  );
}

function EndpointStep({ state }: { state: StepState }) {
  const { t } = useI18n();
  return (
    <>
      <ul>
        <li>{t("firstRun.endpoint.sftpFolder")}</li>
        <li>{t("firstRun.endpoint.remote")}</li>
        <li>{t("firstRun.endpoint.erp")}</li>
      </ul>
      <p>{t("firstRun.endpoint.settings")}</p>
      {state === "done" && (
        <p>
          {t("firstRun.endpoint.done")} <Link to="/endpoints">{t("firstRun.endpoint.link")}</Link>
        </p>
      )}
      {state === "current" && (
        <p>
          <Link to="/endpoints">{t("firstRun.endpoint.add")}</Link>
        </p>
      )}
    </>
  );
}

function FlowStep({
  state,
  partners,
  endpoints,
  flowCount,
  onProgress,
}: {
  state: StepState;
  partners: Partner[];
  endpoints: Components["schemas"]["Endpoint"][];
  flowCount: number;
  onProgress: () => void;
}) {
  const { t } = useI18n();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  const [exampleId, setExampleId] = useState<ExampleFlow["id"]>("orders-to-csv");
  const [partnerId, setPartnerId] = useState("");
  const [partnerEndpointId, setPartnerEndpointId] = useState<string | undefined>();
  const [erpEndpointId, setErpEndpointId] = useState<string | undefined>();
  const [status, setStatus] = useState("");
  const example = exampleOf(exampleId);
  const chosenPartner = partnerId === "" ? (partners[0]?.id ?? "") : partnerId;
  const ofPartner = endpoints.filter((endpoint) => endpoint.partnerId === chosenPartner);
  // The ERP's endpoints are those of no partner: the folder it reads, or writes.
  const ofErp = endpoints.filter((endpoint) => endpoint.partnerId === null);
  const pick = (chosen: string | undefined, among: typeof endpoints) =>
    chosen !== undefined && (chosen === "" || among.some((e) => e.id === chosen))
      ? chosen
      : (among[0]?.id ?? "");
  const chosenPartnerEndpoint = pick(partnerEndpointId, ofPartner);
  const chosenErpEndpoint = pick(erpEndpointId, ofErp);
  const inbound = example.direction !== "outbound";
  // The worker delivers to the destination (#478): the ERP's endpoint for an inbound flow, the
  // partner's for an outbound one. It is required. So is the ERP's endpoint of an outbound flow, its
  // source: a file of the ERP finds its flow by the endpoint it came through. A partner's file finds
  // its partner's only inbound flow without one.
  const destination = inbound ? chosenErpEndpoint : chosenPartnerEndpoint;
  const source = inbound ? chosenPartnerEndpoint : chosenErpEndpoint;

  const create = useMutation({
    mutationFn: async () => {
      setStatus("");
      const known = await api.listMappings();
      const steps: NonNullable<Components["schemas"]["NewFlow"]["mappings"]>[number][] = [];
      for (const file of example.mappings) {
        const { name, document } = readMapping(file.text);
        const mapping =
          known.items.find((candidate) => candidate.name === name) ??
          (await api.createMapping({ body: { name } }));
        let version: number | null = mapping.latestVersion;
        if (version !== null) {
          const latest = await api.getMappingVersion({
            params: { id: mapping.id, version: String(version) },
          });
          if (canonicalJson(latest.document) !== canonicalJson(document)) version = null;
        }
        if (version === null) {
          version = (
            await api.createMappingVersion({ params: { id: mapping.id }, body: { document } })
          ).version;
        }
        steps.push({ mappingId: mapping.id, version });
      }
      // What `libredi flow import` sends: the settings of the example (its ERP format and
      // envelope), its endpoints and its chain.
      const fields = {
        name: example.flowName,
        sourceEndpointId: source === "" ? null : source,
        destinationEndpointId: destination,
        settings: { ...example.settings },
        mappings: steps as Components["schemas"]["NewFlow"]["mappings"],
      };
      // One flow handles a message of a partner in an environment: a click again after a lost
      // answer, or an example made before, updates that flow instead of asking for a second.
      const existing = (await api.listFlows({ params: { environment: "test" } })).items.find(
        (flow) =>
          flow.partnerId === chosenPartner &&
          flow.direction === example.direction &&
          flow.messageType === example.messageType &&
          flow.messageVersion === example.messageVersion &&
          flow.associationCode === example.associationCode,
      );
      if (existing !== undefined) {
        return api.updateFlow({ params: { environment: "test", id: existing.id }, body: fields });
      }
      return api.createFlow({
        params: { environment: "test" },
        body: {
          ...fields,
          partnerId: chosenPartner,
          direction: example.direction,
          syntax: "edifact",
          messageType: example.messageType,
          messageVersion: example.messageVersion,
          ...(example.associationCode === "" ? {} : { associationCode: example.associationCode }),
        },
      });
    },
    onSuccess: async (flow) => {
      onProgress();
      await queryClient.invalidateQueries({ queryKey: ["flows"] });
      await queryClient.invalidateQueries({ queryKey: ["mappings"] });
      setStatus(t("firstRun.flow.created", { name: flow.name }));
    },
  });

  return (
    <>
      <p>{t("firstRun.flow.text")}</p>
      {state === "done" && (
        <p>
          {t("firstRun.flow.done", { count: flowCount })}{" "}
          <Link to="/flows">{t("firstRun.flow.link")}</Link>
        </p>
      )}
      {state === "current" && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            create.mutate();
          }}
        >
          <label htmlFor={`${id}-example`}>{t("firstRun.flow.example")}</label>
          <select
            id={`${id}-example`}
            value={exampleId}
            onChange={(event) => setExampleId(event.target.value as ExampleFlow["id"])}
          >
            {EXAMPLES.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {t(`firstRun.example.${candidate.id}`)}
              </option>
            ))}
          </select>
          <p className="hint">{t(`firstRun.example.${example.id}.text`)}</p>
          <label htmlFor={`${id}-partner`}>{t("flows.column.partner")}</label>
          <select
            id={`${id}-partner`}
            required
            value={chosenPartner}
            onChange={(event) => setPartnerId(event.target.value)}
          >
            {partners.map((partner) => (
              <option key={partner.id} value={partner.id}>
                {partner.name}
              </option>
            ))}
          </select>
          <label htmlFor={`${id}-partner-endpoint`}>
            {t(inbound ? "firstRun.flow.partnerSource" : "firstRun.flow.partnerDestination")}
          </label>
          <select
            id={`${id}-partner-endpoint`}
            required={!inbound}
            value={chosenPartnerEndpoint}
            onChange={(event) => setPartnerEndpointId(event.target.value)}
          >
            {inbound && <option value="">{t("flows.noEndpoint")}</option>}
            {ofPartner.map((endpoint) => (
              <option key={endpoint.id} value={endpoint.id}>
                {endpoint.name}
              </option>
            ))}
          </select>
          <label htmlFor={`${id}-erp-endpoint`}>
            {t(inbound ? "firstRun.flow.erpDestination" : "firstRun.flow.erpSource")}
          </label>
          <select
            id={`${id}-erp-endpoint`}
            required
            value={chosenErpEndpoint}
            onChange={(event) => setErpEndpointId(event.target.value)}
          >
            {ofErp.map((endpoint) => (
              <option key={endpoint.id} value={endpoint.id}>
                {endpoint.name}
              </option>
            ))}
          </select>
          {(destination === "" || chosenErpEndpoint === "") && (
            <p role="alert">
              {t(
                chosenErpEndpoint === ""
                  ? inbound
                    ? "firstRun.flow.needsErp"
                    : "firstRun.flow.needsErpSource"
                  : "firstRun.flow.needsPartnerEndpoint",
              )}{" "}
              <Link to="/endpoints">{t("firstRun.endpoint.add")}</Link>
            </p>
          )}
          <p className="hint">{t("firstRun.flow.settings")}</p>
          <BusyButton
            type="submit"
            busy={create.isPending}
            disabled={chosenPartner === "" || destination === "" || chosenErpEndpoint === ""}
          >
            {t("firstRun.flow.create")}
          </BusyButton>
        </form>
      )}
      {create.isError && <ProblemMessage error={create.error} message="flows.saveError" />}
      <p role="status">{status}</p>
    </>
  );
}

function MessageStep({
  state,
  flow,
  example,
  partner,
  endpoints,
  firstMessageId,
  lastFailed,
  onProgress,
}: {
  state: StepState;
  flow: Flow | undefined;
  example: ExampleFlow | undefined;
  partner: Partner | undefined;
  endpoints: Components["schemas"]["Endpoint"][];
  firstMessageId: string | undefined;
  /** The last test message, when it failed: the step says so and links to why. */
  lastFailed: string | undefined;
  onProgress: () => void;
}) {
  const { t } = useI18n();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState("");
  const [sent, setSent] = useState<string | undefined>();
  // The identifier the file names as its sender: the worker refuses any other than the partner's.
  const sender =
    partner?.identifiers.find(({ scheme }) => scheme === "gln" || scheme === "edifact") ??
    partner?.identifiers[0];
  // One key per intake, kept until it succeeds: a click again after a lost answer is the same
  // intake, not a second message. Another flow, example or sender is another intake.
  const key = useRef<string | null>(null);
  useEffect(() => {
    key.current = null;
  }, [flow?.id, example?.flowName, sender?.value, sender?.qualifier]);

  // A file sent to the intake is a partner's, inbound (#480): the partner of the flow. A file of
  // the ERP comes in through the ERP's endpoint that is the flow's source, which finds its flow: it
  // is never sent here as the partner's.
  const fromErp = example?.direction === "outbound";
  const inbound = example !== undefined && !fromErp;
  const source = endpoints.find((endpoint) => endpoint.id === flow?.sourceEndpointId);
  const send = useMutation({
    mutationFn: ({
      key: idempotencyKey,
      partnerId,
      file,
    }: {
      key: string;
      partnerId: string;
      file: ExampleFlow["fixture"];
    }) =>
      api.receiveMessage({
        query: { environment: "test", partnerId, fileName: file.fileName },
        headers: { "Idempotency-Key": idempotencyKey },
        body: new TextEncoder().encode(file.text),
      }),
    onSuccess: async (message, { file }) => {
      key.current = null;
      onProgress();
      setSent(message.duplicateOf ?? message.id);
      await queryClient.invalidateQueries({ queryKey: ["messages"] });
      setStatus(
        t(message.duplicateOf === null ? "firstRun.message.sent" : "firstRun.message.duplicate", {
          file: file.fileName,
        }),
      );
    },
  });
  const messageId = sent ?? firstMessageId;

  return (
    <>
      <p>{t(fromErp ? "firstRun.message.textErp" : "firstRun.message.text")}</p>
      {state === "current" && example === undefined && (
        <p className="hint">{t("firstRun.message.noExample")}</p>
      )}
      {state === "current" && example !== undefined && fromErp && (
        <>
          <p>
            {source === undefined ? (
              <>
                {t("firstRun.message.noSource")} <Link to="/flows">{t("firstRun.flow.link")}</Link>
              </>
            ) : (
              t("firstRun.message.putInto", {
                file: example.fixture.fileName,
                endpoint: source.name,
              })
            )}
          </p>
          <p>
            <a
              href={`data:text/csv;charset=utf-8,${encodeURIComponent(example.fixture.text)}`}
              download={example.fixture.fileName}
            >
              {t("firstRun.message.download", { file: example.fixture.fileName })}
            </a>
          </p>
        </>
      )}
      {state === "current" && inbound && partner !== undefined && sender === undefined && (
        <p>
          {t("firstRun.message.noIdentifier", { partner: partner.name })}{" "}
          <Link to="/partners">{t("firstRun.partner.link")}</Link>
        </p>
      )}
      {state === "current" && inbound && sender !== undefined && (
        <p>
          <BusyButton
            busy={send.isPending}
            disabled={flow === undefined}
            onClick={() => {
              if (flow === undefined) return;
              setStatus("");
              key.current ??= newKey();
              const { fileName, text } = example.fixture;
              send.mutate({
                key: key.current,
                partnerId: flow.partnerId,
                file: { fileName, text: sentBy(text, sender) },
              });
            }}
          >
            {t("firstRun.message.send", { file: example.fixture.fileName })}
          </BusyButton>{" "}
          {partner !== undefined && (
            <span className="hint">{t("firstRun.message.for", { partner: partner.name })}</span>
          )}
        </p>
      )}
      {send.isError && <ProblemMessage error={send.error} message="firstRun.message.error" />}
      <p role="status">{status}</p>
      {state !== "done" && lastFailed !== undefined && (
        <p>
          {t("firstRun.message.failed")}{" "}
          <Link to="/messages/$id" params={{ id: lastFailed }}>
            {t("firstRun.message.why")}
          </Link>
        </p>
      )}
      {messageId !== undefined && (state === "done" || sent !== undefined) && (
        <p>
          <Link to="/messages/$id" params={{ id: messageId }}>
            {t("firstRun.message.link")}
          </Link>
        </p>
      )}
    </>
  );
}

function PromotionStep({ state, flow }: { state: StepState; flow: Flow | undefined }) {
  const { t } = useI18n();
  if (state === "unavailable") return <p>{t("firstRun.promotion.unavailable")}</p>;
  return (
    <>
      <p>{t("firstRun.promotion.text")}</p>
      {state === "current" && flow !== undefined && (
        <p>
          <Link to="/flows/$id/promotion" params={{ id: flow.id }}>
            {t("firstRun.promotion.link")}
          </Link>
        </p>
      )}
      {state === "done" && (
        <p>
          {t("firstRun.promotion.done")} <Link to="/flows">{t("firstRun.promotion.flows")}</Link>
        </p>
      )}
    </>
  );
}

function newKey(): string {
  const random = globalThis.crypto?.randomUUID?.();
  return `first-run-${random ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
}
