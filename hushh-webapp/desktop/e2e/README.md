# End-to-end tests of One desktop

One command opens the real app, uses it like a person does, and prints what works and how fast it is. The whole run shares one open app. Only `restart` opens it a second time, because that is what it tests.

```bash
npm run e2e                              # everything that needs no AI, about 30 seconds
npm run e2e -- tasks                     # one area, or several: tasks history
npm run e2e -- speed --model model.gguf  # with a real model on this computer
npm run e2e -- --list                    # the areas, and which AI each one uses
npm run e2e -- --compare                 # the last two runs side by side
```

It needs `npm ci` in `hushh-webapp` and in `desktop`, and One's pages from `npm run desktop:build` in `hushh-webapp`, about 8 minutes. Build the pages again only after a change to a screen. The run warns when they are older than the code. `--model` also needs `npm run engine`, once.

## For agents

1. Run the areas you changed, not everything. Run everything once, at the end.
2. Never open the app by hand to check something this can check. If a check is missing, add it to its area.
3. On a person's computer, run once. For steadier numbers use `--repeat 5` on another computer. `--window 1920,0` opens the window on a second screen.
4. Report the table as it is. Compare only runs on the same computer with the same model.

| You changed | Run |
| --- | --- |
| The first screens, or how the app starts | `first-start restart` |
| The vault, or locking | `vault restart` |
| The chat, or how an answer is made | `chat`, then `speed answers` with a model |
| The chat list or search | `history` |
| Files, tasks, or their sheets | `files` or `tasks` |
| The sidebar or another page | `pages` |
| The model list or the engine | `models`, then `speed` with a model |
| Requests, or a new part of Electron | `offline` |
| Instructions or tools for the model | `answers` with a model, then `node scripts/test-model.mjs` |
| Electron, or work in the background | `usage first-start restart` |

## Which AI a test uses

Every area says so in its file, and `--list` shows it.

- `area("no")`: none. A scripted model gives fixed answers, so what is measured is the app itself.
- `area("local")`: a real model on this computer. Free. Runs only with `--model`.
- `area("cloud")`: a paid model. Runs only with `--cloud`, and reports its cost with `metric("Cost", dollars, "$")`. There is none yet, because the app can't sign in yet.

A test fails when the page asks the internet for anything, unless it is marked `cloud`, `ONLINE` or `ACCOUNT`. The area `offline` checks the whole app, not only the page. `ONLINE` is for tests that need the internet, and they run only with `--online`.

`ACCOUNT` is for tests that need a signed-in account. Sign in once by hand with a test account, starting the app with `--user-data-dir=FOLDER`, and on a Mac also `--use-mock-keychain`. Then run `npm run e2e -- --profile FOLDER`, with that account's vault password in `ONE_E2E_VAULT_PASSWORD`. Only `ACCOUNT` tests run then, so nothing else touches the account. Never put a password in a file here.

## What it measures

| | |
| --- | --- |
| Start | Something on screen, and the main content, from the moment the program is started. For a new person and for later starts |
| Screens | Lock, unlock, open a chat, search, switch pages, open tasks and models, save a file, quit |
| Chat | The question on screen after Enter, the app's own part of an answer, and the longest time the window couldn't react |
| Model | Loading it, first token, first words on screen, whole answer, writing and reading speed in tokens a second, and how much of the chat it didn't have to read again |
| Computer | Memory and processor use at rest, the app and the model server apart |

The first token is mostly a thought that nobody sees. The person waits for the first words on screen, so look at that one first. Memory on Linux counts shared parts once. The Mac and Windows count them in every process, so compare only within one system.

Each run is saved in `e2e/results/<time>/`: `results.json`, `summary.md`, `app.log`, and a picture of the window for each failure. `--compare` calls something better or worse only above 10%, when the two ranges don't overlap. With fewer than 3 samples it says so instead, because one run differs from the next by up to a third. It also names every test that passed before and fails now.

## Add a test

Put it in its area in `e2e/areas/`, or make a new file there for a new area, such as `calendar.spec.ts`. Nothing else needs to know about it.

```ts
import { ANSWERS, area, expect, test } from "../harness/test";

area("no", () => {
  test("a task from the chat is on the list", ANSWERS, async ({ one, metric }) => {
    const answer = await one.ask("Add a task to buy stamps.");
    metric("Add a task", answer.doneMs, "ms");
    expect((await one.call("agent", "listPlans")).tasks).toHaveLength(1);
  });
});
```

- `one` starts in an empty chat with the vault open, whatever ran before.
- Several files can share one feature, such as `mail.spec.ts` for its screens and `mail-ai.spec.ts` for its answers.
- `ANSWERS` marks a test that asks something. `SCRIPTED` marks one that a real model can't be told to do, such as crashing. Its answers are in `harness/scripted-model.mjs`.
- Leave nothing behind that another test could trip over, and give things names no other test uses.

## Before and after

Run the areas you change once before you start and once at the end, on the same computer. `npm run e2e -- --compare` shows the last two, and `npm run e2e -- --compare e2e/results/A e2e/results/B` any two. Use `--repeat 3` on both sides for numbers you want to show somebody.

## Good to know

- `--app` runs the same tests on an installed or packaged One. Without `--model`, those that ask something are left out, because the scripted model can't be put into a finished app.
- The scripted model needs a Mac or Linux. On Windows, use `--model`.
- As root, which cloud containers use, the app runs as another user, because it refuses root. Without a screen it uses Xvfb.
- The keychain is a stand-in, so nobody is asked for a password. Test Touch ID, notifications, the download of a model, and the tray by hand.
- `npm run test:window` checks the app from the inside: its security rules, crashes and sleep.
