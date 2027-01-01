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

  take(name: string): string {
    let unique = name;
    for (let n = 2; this.#used.has(unique); n++) unique = `${name}_${n}`;
    this.#used.add(unique);
    return unique;
  }
}
