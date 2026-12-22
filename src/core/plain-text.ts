/** Replaces each run of control characters (U+0000-001F, U+007F-009F) with a space. */
export function cleanText(text: string): string {
  return text.replace(/\p{Cc}+/gu, " ");
}

/** Returns a copy of the object with the named string fields cleaned. */
export function cleanTextFields<T extends object>(
  object: T,
  fields: readonly (keyof T)[],
): T {
  const cleaned = { ...object };
  for (const field of fields) {
    const value = cleaned[field];
    if (typeof value === "string") {
      cleaned[field] = cleanText(value) as T[keyof T];
    }
  }
  return cleaned;
}
