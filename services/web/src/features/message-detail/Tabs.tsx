import { type ReactNode, useId, useRef } from "react";

export interface Tab<Id extends string> {
  readonly id: Id;
  readonly label: string;
  readonly panel: ReactNode;
}

/** The id of the panel of a tab, for a control elsewhere on the page that moves to it. */
export const panelIdOf = (base: string, tab: string) => `${base}-panel-${tab}`;

/**
 * Tabs as the ARIA Authoring Practices describe them: one tab in the order of the keyboard, the
 * arrow keys, Home and End move between tabs and select the one they reach, and each panel is
 * labelled by its tab. Every panel stays rendered, hidden when not selected, so that what a person
 * opened in one is still open on coming back to it.
 */
export function Tabs<Id extends string>({
  label,
  tabs,
  selected,
  onSelect,
  baseId,
}: {
  label: string;
  tabs: readonly Tab<Id>[];
  selected: Id;
  onSelect: (id: Id) => void;
  /** The ids of the tabs and panels start with it; by default, one of React's. */
  baseId?: string;
}) {
  const generated = useId();
  const base = baseId ?? generated;
  const buttons = useRef(new Map<Id, HTMLButtonElement>());

  const move = (event: React.KeyboardEvent, index: number) => {
    const last = tabs.length - 1;
    const target =
      event.key === "ArrowRight"
        ? index === last
          ? 0
          : index + 1
        : event.key === "ArrowLeft"
          ? index === 0
            ? last
            : index - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : undefined;
    const tab = target === undefined ? undefined : tabs[target];
    if (tab === undefined) return;
    event.preventDefault();
    onSelect(tab.id);
    buttons.current.get(tab.id)?.focus();
  };

  return (
    <div className="tabs">
      <div role="tablist" aria-label={label} className="tab-list">
        {tabs.map((tab, index) => (
          <button
            key={tab.id}
            ref={(element) => {
              if (element === null) buttons.current.delete(tab.id);
              else buttons.current.set(tab.id, element);
            }}
            type="button"
            role="tab"
            id={`${base}-tab-${tab.id}`}
            aria-selected={tab.id === selected}
            aria-controls={panelIdOf(base, tab.id)}
            tabIndex={tab.id === selected ? 0 : -1}
            onClick={() => onSelect(tab.id)}
            onKeyDown={(event) => move(event, index)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {tabs.map((tab) => (
        <div
          key={tab.id}
          role="tabpanel"
          id={panelIdOf(base, tab.id)}
          aria-labelledby={`${base}-tab-${tab.id}`}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the ARIA practices put a panel in the order of the keyboard, so that its text is reached when it starts with no control.
          tabIndex={0}
          hidden={tab.id !== selected}
          className="tab-panel"
        >
          {tab.panel}
        </div>
      ))}
    </div>
  );
}
