/** Who an email is to, in short: "me" for the owner, then names, or addresses where there is no name. */
export function toLine(to: string, own: string): string {
  const people = to.match(/(?:"[^"]*"|[^,"])+/g) ?? [];
  return people.map((person) => {
    const address = (/<([^<>]+)>\s*$/.exec(person)?.[1] ?? person).trim();
    if (address.toLowerCase() === own.trim().toLowerCase()) return "me";
    return person.replace(/<[^<>]*>\s*$/, "").replaceAll('"', "").trim() || address;
  }).filter(Boolean).join(", ");
}

/** One subject however many times it was answered or forwarded. */
export const plainSubject = (subject: string) => subject.replace(/^(?:\s*(?:re|fwd?)\s*:)+/i, "").trim().toLowerCase();
