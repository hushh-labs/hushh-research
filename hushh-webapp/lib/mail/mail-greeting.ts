import type { MailPerson } from "./mail-search-model";

/** A greeting on a line of its own that names nobody: "Hello,", "Hi there,". One for a group ("Hi all,") is left as it is. */
const NOBODY = /^\s*(hi|hello|hey|dear|greetings|good (?:morning|afternoon|evening))(?: there)?[ \t]*[,.!:]?[ \t]*(?:\r?\n)+\s*/iu;
const TITLES = /^(?:mr|mrs|ms|miss|mx|dr|prof|sir)$/iu;

/** The first name to greet, only when the address carries it too. A shop or a shared mailbox has none. */
function firstName({ name, address }: MailPerson): string {
  const words = name.trim().split(/\s+/).filter((word) => !TITLES.test(word.replace(/\.$/, "")));
  const first = words[0] ?? "";
  return words.length <= 4 && /^\p{Lu}[\p{L}'’-]+$/u.test(first) && address.split("@")[0]!.toLowerCase().includes(first.toLowerCase()) ? first : "";
}

/** Words written for the owner, with an empty greeting filled with the one known reader's name, or left out. */
export function namedGreeting(body: string, reader?: MailPerson): string {
  const empty = NOBODY.exec(body);
  const rest = empty ? body.slice(empty[0].length) : "";
  // A greeting is all there is: nothing would be left.
  if (!empty || !rest.trim()) return body;
  const name = reader ? firstName(reader) : "";
  return name ? `${empty[1]} ${name},\n\n${rest}` : rest;
}
