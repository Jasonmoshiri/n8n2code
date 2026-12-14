# Examples

Two made-up workflows, each with what n8n2code wrote for it in `compiled/`. The `runtime/`
folder of each output isn't committed; `npm run examples` writes it, with the rest.

The recordings were written by hand in the format n8n's API returns
(`GET /api/v1/executions/{id}?includeData=true`); they are not exports from a live n8n.

## order-intake

A webhook takes an order, an Edit Fields node cleans it up, and an If node sends orders over $100
to a CRM (an HTTP call with a header credential) and the rest to a Code node that adds a coupon.
A Merge joins the branches and Respond to Webhook answers with the order id.

```sh
cd examples/order-intake/compiled
node run.ts ../input.json   # prints the webhook's reply: status 201, "coupon sent"
node --test                 # replays recording.json and compares every node
```

## weekly-digest

Every Monday a schedule fetches closed support tickets, splits them into items, keeps those closed
in the last 7 days, sorts by hours open, keeps the top 3, collects them into one item, writes a
message and posts it to a chat service. The chat request had a token typed into its Authorization
header; the compiled code reads it from `POST_TO_CHAT_TOKEN` instead.

```sh
cd examples/weekly-digest/compiled
node --test
# Run it for real from the split, on the recording's date. It stops at "Post to chat",
# which needs POST_TO_CHAT_TOKEN and a real chat service.
node run.ts ../tickets.json --from "One row per ticket" --now 2026-03-16T08:00:00Z
```
