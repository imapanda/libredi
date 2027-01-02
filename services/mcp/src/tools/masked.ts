/** Whether a text is masked or has a masked address, as the api gives an assistant the settings. */
export const isMasked = (text: string): boolean =>
  text.includes("…") &&
  (text.trim() === "…" ||
    text.split(/\s+/).some((word) => {
      const start = word.search(/https?:|:\/\//i);
      return start !== -1 && word.lastIndexOf("…") > start;
    }));

/**
 * Whether settings give a masked address elsewhere than where it was read: the api keeps one given back
 * in its place, and refuses any other. For a dry run, which says what the call would do.
 */
export function strangeAddress(given: unknown, read: unknown, depth = 0): boolean {
  if (typeof given === "string") return isMasked(given) && given !== read;
  if (given === null || typeof given !== "object" || depth > 32) return false;
  return Object.entries(given).some(([name, inner]) => {
    const there =
      read !== null && typeof read === "object" && Object.hasOwn(read, name)
        ? (read as Record<string, unknown>)[name]
        : undefined;
    return strangeAddress(inner, there, depth + 1);
  });
}
