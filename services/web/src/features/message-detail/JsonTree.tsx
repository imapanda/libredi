import { useMemo } from "react";
import { useDetailText } from "./messages.ts";

/** One entry of a JSON document as the tree shows it. */
export type TreeNode =
  | { readonly key: string; readonly kind: "value"; readonly text: string }
  | {
      readonly key: string;
      readonly kind: "object" | "array";
      readonly count: number;
      readonly children: readonly TreeNode[];
    };

/** Entries shown at most: a document past them is downloaded rather than displayed. */
export const MOST_NODES = 3000;

/**
 * The entries of a JSON value, depth first, as many as `limit`: the rest is cut, and `truncated`
 * says so. A value that is not an object or an array is one entry without a key.
 */
export function treeOf(
  value: unknown,
  limit = MOST_NODES,
): { nodes: TreeNode[]; truncated: boolean } {
  let left = limit;
  let truncated = false;
  const entriesOf = (item: object): [string, unknown][] =>
    Array.isArray(item)
      ? item.map((element, index): [string, unknown] => [String(index + 1), element])
      : Object.entries(item);
  const walk = (entries: [string, unknown][]): TreeNode[] => {
    const nodes: TreeNode[] = [];
    for (const [key, item] of entries) {
      if (left <= 0) {
        truncated = true;
        break;
      }
      left -= 1;
      if (item !== null && typeof item === "object") {
        const inner = entriesOf(item);
        nodes.push({
          key,
          kind: Array.isArray(item) ? "array" : "object",
          count: inner.length,
          children: walk(inner),
        });
      } else {
        nodes.push({ key, kind: "value", text: JSON.stringify(item) ?? String(item) });
      }
    }
    return nodes;
  };
  const top: [string, unknown][] =
    value !== null && typeof value === "object" ? entriesOf(value) : [["", value]];
  const nodes = walk(top);
  return { nodes, truncated };
}

function Node({ node, depth }: { node: TreeNode; depth: number }) {
  if (node.kind === "value") {
    return (
      <li>
        {node.key !== "" && <span className="json-key">{node.key}</span>} <code>{node.text}</code>
      </li>
    );
  }
  return (
    <li>
      <details open={depth < 2}>
        <summary>
          <span className="json-key">{node.key}</span>{" "}
          <span className="json-count">
            {node.kind === "array" ? `[${node.count}]` : `{${node.count}}`}
          </span>
        </summary>
        <ul className="json-children">
          {node.children.map((child) => (
            <Node key={child.key} node={child} depth={depth + 1} />
          ))}
        </ul>
      </details>
    </li>
  );
}

/**
 * A JSON document as a tree of entries: objects and arrays fold (the first two levels are open),
 * values are shown as JSON. A large document shows its first {@link MOST_NODES} entries.
 */
export function JsonTree({ value, name }: { value: unknown; name: string }) {
  const dt = useDetailText();
  const { nodes, truncated } = useMemo(() => treeOf(value), [value]);
  return (
    <>
      <ul className="json-tree" aria-label={dt("detail.tree.label", { name })}>
        {nodes.map((node) => (
          <Node key={node.key} node={node} depth={0} />
        ))}
      </ul>
      {truncated && <p className="hint">{dt("detail.tree.tooLarge")}</p>}
    </>
  );
}
