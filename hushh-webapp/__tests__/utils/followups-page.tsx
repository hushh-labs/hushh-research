import type { FollowupsBoard } from "@/components/gmail/mail-followups-board";

/** The least a page can do with the follow-ups: what the owner owes, what is under way, then what is done. */
export function drawFollowups(board: FollowupsBoard) {
  const { owed, moving } = board.split([]);
  const group = (name: string, rows: typeof owed) => rows.length ? (
    <section aria-label={name}>
      <h3>{name} {rows.length}</h3>
      {rows.map(({ id, row }) => <div key={id}>{row}</div>)}
    </section>
  ) : null;
  return <>{board.track}{group("Needs you", owed)}{group("In progress", moving)}{board.done}{board.note}</>;
}
