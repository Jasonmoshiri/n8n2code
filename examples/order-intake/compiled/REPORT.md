# Order intake: compile report

n8n2code 0.1.0 turned 7 nodes into TypeScript: 5 translated, 2 that reach outside the workflow (triggers, HTTP calls, waits), 0 not translated.

A node that is not translated fails when it runs, with a message naming it, unless a parity test replays its recorded output.

| Node | Type | Result | Notes |
| --- | --- | --- | --- |
| New order | webhook v2 | translated, reaches outside | webhook POST /orders: run.ts feeds it the request you give it<br>answers through a Respond to Webhook node |
| Normalize order | set v3.4 | translated |  |
| Big order? | if v2.2 | translated |  |
| Create CRM deal | httpRequest v4.2 | translated, reaches outside |  |
| Add coupon | code v2 | translated |  |
| Join | merge v3 | translated |  |
| Reply | respondToWebhook v1.1 | translated |  |

## Keys

Credentials and keys are read from environment variables; `.env.example` lists them, empty. No key value was copied into these files.

- `CRM_API_HEADER_NAME`: "Create CRM deal", n8n credential "CRM API" (httpHeaderAuth)
- `CRM_API_HEADER_VALUE`: "Create CRM deal", n8n credential "CRM API" (httpHeaderAuth)

## Run it

Node 22.18 or later runs these files as they are, with no install step:

```sh
node run.ts input.json      # input.json: the items the trigger emits
node --test                 # replays recording.json and compares every node
```
