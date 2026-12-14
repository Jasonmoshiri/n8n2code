// Weekly support digest
// Compiled from an n8n workflow by n8n2code 0.1.0. REPORT.md lists what was translated.

import { n, Workflow, ext, safe, text } from "./runtime/index.ts";

export const wf = new Workflow({ name: "Weekly support digest", timezone: "UTC" });

/** The node a run starts from. */
export const start = "Every Monday 8:00";

wf.node(
  "Every Monday 8:00",
  { type: "n8n-nodes-base.scheduleTrigger", version: 1.2, position: [0, 300], external: true },
  n.trigger(),
);

wf.node(
  "Fetch closed tickets",
  { type: "n8n-nodes-base.httpRequest", version: 4.2, position: [220, 300], external: true },
  n.http(({ $secret }) => ({
    method: "GET",
    url: "https://helpdesk.example.com/api/tickets",
    auth: { type: "header", name: $secret("HELPDESK_TOKEN_HEADER_NAME"), value: $secret("HELPDESK_TOKEN_HEADER_VALUE") },
    query: {
      status: "closed",
      days: "30",
    },
  })),
);

wf.node(
  "One row per ticket",
  { type: "n8n-nodes-base.splitOut", version: 1, position: [440, 300] },
  n.splitOut(() => ({ version: 1, fields: "tickets", include: "noOtherFields" })),
);

wf.node(
  "Closed this week",
  { type: "n8n-nodes-base.filter", version: 2.2, position: [660, 300] },
  n.filter(({ $json, $now }) => ({
    combinator: "and",
    options: { caseSensitive: true, typeValidation: "strict", version: 2 },
    conditions: [
      { op: "dateTime:after", left: $json.closedAt, right: safe(() => ext($now, "minus", [7, 'days'])) },
    ],
  })),
);

wf.node(
  "Slowest first",
  { type: "n8n-nodes-base.sort", version: 1, position: [880, 300] },
  n.sort("simple", [{ fieldName: "hoursOpen", order: "descending" }]),
);

wf.node(
  "Top 3",
  { type: "n8n-nodes-base.limit", version: 1, position: [1100, 300] },
  n.limit(3, "firstItems"),
);

wf.node(
  "Collect",
  { type: "n8n-nodes-base.aggregate", version: 1, position: [1320, 300] },
  n.aggregate({ aggregate: "aggregateAllItemData", destinationFieldName: "tickets", include: "allFields" }),
);

wf.node(
  "Write message",
  { type: "n8n-nodes-base.set", version: 3.4, position: [1540, 300] },
  n.set({ version: 3.4, include: "none" }, ({ $json }) => [
    ["text", "string", text("*Slowest tickets closed this week*\n", safe(() => $json.tickets.map(t => '• ' + t.subject + ' (' + t.hoursOpen + ' h)').join('\n')))],
    ["count", "number", safe(() => $json.tickets.length)],
  ]),
);

wf.node(
  "Post to chat",
  { type: "n8n-nodes-base.httpRequest", version: 4.2, position: [1760, 300], external: true },
  n.http(({ $json, $secret }) => ({
    method: "POST",
    url: "https://chat.example.com/api/messages",
    headers: {
      authorization: text("Bearer ", $secret("POST_TO_CHAT_TOKEN")),
    },
    bodyType: "json",
    body: {
      channel: "support-leads",
      text: $json.text,
    },
  })),
);

wf.wire({
  "Every Monday 8:00": [["Fetch closed tickets"]],
  "Fetch closed tickets": [["One row per ticket"]],
  "One row per ticket": [["Closed this week"]],
  "Closed this week": [["Slowest first"]],
  "Slowest first": [["Top 3"]],
  "Top 3": [["Collect"]],
  "Collect": [["Write message"]],
  "Write message": [["Post to chat"]],
});
