# Local release rehearsal

Use this once per release to try the release code with the reviewer account on your own machine. It proves the code. It does not prove the staged environment: hosted settings, routing and a sleeping private agent are checked there.

## Start

1. Check out the release commit. Reviewer values stay in the ignored `consent-protocol/.env`. Never print or copy them.
2. Start the Dev database proxy on the port that file names.
3. Start the backend without background jobs:

   ```bash
   consent-protocol/.venv/bin/python .agents/skills/reviewer-app-testing/scripts/run-request-only-backend.py
   ```

   Do not use the ordinary backend start for this. It also runs scheduled mail, push and agent upkeep against the shared database.
4. Start the frontend on port 3000. If the sign-in page reloads without stopping, the development cache is stale: move the `dev` folder inside the frontend build folder aside and start again.
5. Chat, voice, Calendar and scheduled work read from the person's private agent, which a local page expects at port 8090. Start it with `scripts/runtime/run_pod_local_floci.py`. Without it those screens correctly say they could not load.
6. Confirm that `/api/app-config/review-mode` answers `enabled: true`, then follow the [preflight](reviewer-rehearsal-preflight.md).

## Check

| Step | Pass |
| --- | --- |
| Sign in and unlock | Reaches Dashboard with no second prompt |
| Open Dashboard, Goals, Tasks, Calendar, Location, Mail, Messages, Memory, Connect and Feed | Each opens, no server error, no write attempted |
| Open Goals and Tasks a second time | Known rows show at once, without a loading line |
| Send One a message | The first words and the full answer arrive; record both times |
| One voice turn | A person speaks and hears an answer |
| One connected account | Real items load |
| Close and reopen | Still signed in; the vault asks once |

Read-only is the default. Sending a message creates a conversation, so it needs `REVIEWER_ALLOW_SHARED_MUTATIONS=true` and the owner's go-ahead. Report each step as passed, failed or not run, with the reason.

Look at a picture of each page as well as the result. Dismiss pop-ups first, or they hide the page.

Stop the frontend, backend, agent and proxy when you finish.
