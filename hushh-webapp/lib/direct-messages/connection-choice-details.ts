type Choice = { id: string; name: string; email?: string | null };

/** Only a unique, already-authorized email can distinguish same-name choices. */
export function connectionChoiceDetails(choices: readonly Choice[]): Map<string, string> {
  const names = new Map<string, number>();
  const addresses = new Map<string, number>();
  const normalize = (value: string) => value.trim().toLocaleLowerCase();
  const key = (name: string, email: string) => JSON.stringify([normalize(name), normalize(email)]);
  for (const choice of choices) {
    const name = normalize(choice.name);
    names.set(name, (names.get(name) ?? 0) + 1);
    if (choice.email?.trim()) {
      const address = key(name, choice.email);
      addresses.set(address, (addresses.get(address) ?? 0) + 1);
    }
  }
  const details = new Map<string, string>();
  for (const choice of choices) {
    if ((names.get(normalize(choice.name)) ?? 0) < 2) continue;
    const email = choice.email?.trim();
    details.set(choice.id, email && normalize(email) !== normalize(choice.name) && addresses.get(key(choice.name, email)) === 1
      ? email : "Account details unavailable");
  }
  return details;
}
