import type { Components } from "@libredi/contracts/api";
import { Link } from "@tanstack/react-router";
import { useI18n } from "../../i18n/i18n.tsx";
import { useDetailText } from "./messages.ts";
import { type TimelineEvent, timelineOf } from "./timeline.ts";

type Message = Components["schemas"]["Message"];
type History = Components["schemas"]["MessageHistory"];

function Event({ event }: { event: TimelineEvent }) {
  const { t } = useI18n();
  const dt = useDetailText();
  switch (event.kind) {
    case "received":
      return (
        <p>
          <strong>{dt("detail.event.received")}</strong>
          {event.duplicate && ` ${dt("detail.event.duplicate")}`}
        </p>
      );
    case "move":
      return (
        <>
          <p>
            <strong>{t(`state.${event.to}`)}</strong>{" "}
            {dt("detail.event.from", { state: t(`state.${event.from}`) })},{" "}
            {dt("detail.event.by", { component: event.component })}
          </p>
          {event.mappingVersions.length > 0 && (
            <p>{dt("detail.event.versions", { versions: event.mappingVersions.join(", ") })}</p>
          )}
          {event.shadow && <p>{dt("detail.event.shadow")}</p>}
          {event.error !== null && (
            <p className="event-error">
              <span lang="en">{event.error.message}</span> (<code>{event.error.code}</code>)
            </p>
          )}
        </>
      );
    case "output":
      return (
        <p>
          {dt("detail.event.output", {
            version: String(event.version),
            files: event.files.join(", "),
          })}
        </p>
      );
    case "delivered":
      return <p>{dt("detail.event.delivered", { file: event.file })}</p>;
    case "replayed":
      return (
        <p>
          {dt("detail.event.replayed")}{" "}
          <Link to="/messages/$id" params={{ id: event.id }}>
            <code>{event.id}</code>
          </Link>{" "}
          ({t(`state.${event.state}`)})
        </p>
      );
  }
}

/** What happened to a message, oldest first, each event with its time. */
export function TimelinePanel({ message, history }: { message: Message; history: History }) {
  const { language } = useI18n();
  const dt = useDetailText();
  const dates = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "medium" });
  const events = timelineOf(message, history);
  return (
    <>
      <h2 className="visually-hidden">{dt("detail.tab.timeline")}</h2>
      <ol className="timeline">
        {events.map((event, index) => (
          <li key={index} className={`event event-${event.kind}`}>
            <time dateTime={event.at}>{dates.format(new Date(event.at))}</time>
            <Event event={event} />
          </li>
        ))}
      </ol>
      {history.transitionsTruncated && (
        <p className="hint">
          {dt("detail.timeline.truncated", { count: history.transitions.length })}
        </p>
      )}
      {history.transitions.length === 0 && message.state === "received" && (
        <p className="hint">{dt("detail.timeline.waiting")}</p>
      )}
    </>
  );
}
