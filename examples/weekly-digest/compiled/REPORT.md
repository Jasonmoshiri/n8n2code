# Weekly support digest: compile report

n8n2code 0.1.0 turned 9 nodes into TypeScript: 6 translated, 3 that reach outside the workflow (triggers, HTTP calls, waits), 0 not translated.

A node that is not translated fails when it runs, with a message naming it, unless a parity test replays its recorded output.

| Node | Type | Result | Notes |
| --- | --- | --- | --- |
| Every Monday 8:00 | scheduleTrigger v1.2 | translated, reaches outside | a trigger: its items come from outside, so run.ts and parity tests supply them |
| Fetch closed tickets | httpRequest v4.2 | translated, reaches outside |  |
| One row per ticket | splitOut v1 | translated |  |
| Closed this week | filter v2.2 | translated |  |
| Slowest first | sort v1 | translated |  |
| Top 3 | limit v1 | translated |  |
| Collect | aggregate v1 | translated |  |
| Write message | set v3.4 | translated |  |
| Post to chat | httpRequest v4.2 | translated, reaches outside |  |

## Keys

Credentials and keys are read from environment variables; `.env.example` lists them, empty. No key value was copied into these files.

- `HELPDESK_TOKEN_HEADER_NAME`: "Fetch closed tickets", n8n credential "Helpdesk token" (httpHeaderAuth)
- `HELPDESK_TOKEN_HEADER_VALUE`: "Fetch closed tickets", n8n credential "Helpdesk token" (httpHeaderAuth)
- `POST_TO_CHAT_TOKEN`: "Post to chat".headerParameters.parameters[0].value, a key was typed into the workflow

## Run it

Node 22.18 or later runs these files as they are, with no install step:

```sh
node run.ts input.json      # input.json: the items the trigger emits
node --test                 # replays recording.json and compares every node
```
