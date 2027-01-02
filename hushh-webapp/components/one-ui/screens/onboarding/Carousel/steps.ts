export type Step = 1 | 2 | 3 | 4;

/** `stamp` is the word in the dark box. It stands after `before`, or in front of `after`. */
type Words = { lead: string; before?: string; stamp: string; after?: string; text: [string, string] };

export const words: Record<Step, Words> = {
  1: { lead: 'One plans', before: 'your', stamp: 'day.', text: ['One is your personal AI agent.', 'Just ask. It finds time and writes replies.'] },
  2: { lead: 'One finds', before: 'your', stamp: 'files.', text: ['Ask for a bill, a statement or a note.', 'One finds it, so you don’t have to search.'] },
  3: { lead: 'One keeps', before: 'you in', stamp: 'touch.', text: ['Send a message or share where you are,', 'only with people you choose.'] },
  4: { lead: 'One always', stamp: 'asks', after: 'you first.', text: ['Nothing is shared until you say yes.', 'You can stop it anytime.'] },
};
