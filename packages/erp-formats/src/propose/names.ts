/** A name of the file as the name of a field: letters, digits and underscores, in lowercase. */
export function fieldName(name: string, otherwise: string): string {
  const plain = name
    // Accents off, then everything that is not a letter or a digit becomes one underscore.
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  return plain === "" || /^(constructor|prototype)$/.test(plain) ? otherwise : plain;
}

/** Gives each name once: a second one gets a number. */
export class UniqueNames {
  readonly #used = new Set<string>();
  /** The last number each name was given, so that a thousand of the same are not counted again. */
  readonly #last = new Map<string, number>();

  take(name: string): string {
    let unique = name;
    let number = this.#last.get(name) ?? 1;
    while (this.#used.has(unique)) unique = `${name}_${++number}`;
    this.#last.set(name, number);
    this.#used.add(unique);
    return unique;
  }
}
