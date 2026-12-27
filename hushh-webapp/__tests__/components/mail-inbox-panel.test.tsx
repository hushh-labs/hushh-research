/** Reply and Compose in the Inbox open One's own window, with the right mailbox and nothing written yet. */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { MailInboxPanel } from "@/components/gmail/mail-inbox-panel";
import type { MailInboxProps } from "@/components/gmail/mail-inbox";
import type { PrivateMailAccount } from "@/lib/services/private-google-connections";

const work = { account: "work", connection: "grant-work", address: "work@example.test" };
const home = { account: "home", connection: "grant-home", address: "home@example.test" };
const lane = (box: typeof work) => ({ accountId: box.account, credentialId: box.connection, email: box.address }) as PrivateMailAccount;
const item = { source: "ms1.one", subject: "Venue", sender: "Ada", sender_address: "ada@example.test", box: home };
const composer = vi.hoisted(() => vi.fn());
vi.mock("@/components/gmail/mail-inbox", () => ({
  MailInbox: ({ onReply, onForward, onCompose, onDraft, draftsChanged }: MailInboxProps) => (
    <><button onClick={() => onReply(item as never)}>Reply</button><button onClick={() => onReply(item as never, true)}>Everyone</button><button onClick={() => onForward?.(item as never, { title: "Forward" } as never)}>Forward</button><button onClick={onCompose}>Compose</button><button onClick={() => onDraft?.(item as never)}>Draft {draftsChanged}</button><button onClick={() => onDraft?.(item as never, true)}>Delete</button></>
  ),
}));
vi.mock("@/components/gmail/mail-composer", () => ({ MailComposer: (props: unknown) => { composer(props); return null; } }));
vi.mock("@/lib/mail/private-mail-session", () => ({
  usePrivateMailSession: () => ({ viewAll: true, lanes: [{ mailbox: lane(work) }, { mailbox: lane(home) }], readableLanes: [{ mailbox: lane(work) }, { mailbox: lane(home) }], mailItems: [] }),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner" }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({}) }));
afterEach(cleanup);

it("opens a reply in the email's own mailbox and a new email in the default one", () => {
  render(<MailInboxPanel mailbox={lane(home)} active onAllowChanges={vi.fn()} />);
  expect(composer.mock.lastCall![0]).toMatchObject({ request: null, boxes: [work, home] });
  fireEvent.click(screen.getByText("Reply"));
  expect(composer.mock.lastCall![0].request).toEqual({ kind: "reply", box: home, source: "ms1.one", subject: "Venue", to: "ada@example.test" });
  fireEvent.click(screen.getByText("Everyone"));
  expect(composer.mock.lastCall![0].request).toMatchObject({ kind: "reply", source: "ms1.one", replyAll: true });
  fireEvent.click(screen.getByText("Forward"));
  expect(composer.mock.lastCall![0].request).toEqual({ kind: "new", box: home, prefill: { title: "Forward" } });
  fireEvent.click(screen.getByText("Compose"));
  expect(composer.mock.lastCall![0].request).toEqual({ kind: "new", box: home });
  fireEvent.click(screen.getByText("Draft 0"));
  expect(composer.mock.lastCall![0].request).toEqual({ kind: "draft", box: home, source: "ms1.one", subject: "Venue" });
  fireEvent.click(screen.getByText("Delete"));
  expect(composer.mock.lastCall![0].request).toEqual({ kind: "draft", box: home, source: "ms1.one", subject: "Venue", remove: true });
  act(() => composer.mock.lastCall![0].onDrafts());
  expect(screen.getByText("Draft 1")).toBeVisible();
});
