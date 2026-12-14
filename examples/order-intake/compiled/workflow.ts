// Order intake
// Compiled from an n8n workflow by n8n2code 0.1.0. REPORT.md lists what was translated.

import { n, Workflow, ext, safe, text } from "./runtime/index.ts";
import * as code from "./code.js";

export const wf = new Workflow({ name: "Order intake" });

/** The node a run starts from. */
export const start = "New order";

wf.node(
  "New order",
  { type: "n8n-nodes-base.webhook", version: 2, position: [0, 300], external: true },
  n.trigger(),
);

wf.node(
  "Normalize order",
  { type: "n8n-nodes-base.set", version: 3.4, position: [220, 300] },
  n.set({ version: 3.4, include: "none" }, ({ $json }) => [
    ["orderId", "string", safe(() => $json.body.id)],
    ["customer", "string", safe(() => ext($json.body.customer.name, "toTitleCase"))],
    ["email", "string", safe(() => $json.body.customer.email.trim().toLowerCase())],
    ["lines", "array", safe(() => $json.body.items)],
    ["total", "number", safe(() => ext(ext($json.body.items.map(i => i.price * i.qty), "sum"), "round", [2]))],
    ["summary", "string", text(safe(() => $json.body.items.length), " items for ", safe(() => ext($json.body.customer.name, "toTitleCase")))],
  ]),
);

wf.node(
  "Big order?",
  { type: "n8n-nodes-base.if", version: 2.2, position: [440, 300] },
  n.ifNode(({ $json }) => ({
    combinator: "and",
    options: { caseSensitive: true, typeValidation: "strict", version: 2 },
    conditions: [
      { op: "number:gt", left: $json.total, right: 100 },
    ],
  })),
);

wf.node(
  "Create CRM deal",
  { type: "n8n-nodes-base.httpRequest", version: 4.2, position: [660, 200], external: true },
  n.http(({ $json, $secret }) => ({
    method: "POST",
    url: "https://crm.example.com/api/deals",
    auth: { type: "header", name: $secret("CRM_API_HEADER_NAME"), value: $secret("CRM_API_HEADER_VALUE") },
    bodyType: "json",
    body: n.json(safe(() => JSON.stringify({ title: 'Order ' + $json.orderId, value: $json.total, contact: $json.email })), "JSON Body"),
  })),
);

wf.node(
  "Add coupon",
  { type: "n8n-nodes-base.code", version: 2, position: [660, 400] },
  n.code("each", code.addCoupon),
);

wf.node(
  "Join",
  { type: "n8n-nodes-base.merge", version: 3, position: [880, 300], requiredInputs: 1 },
  n.merge({ mode: "append" }),
);

wf.node(
  "Reply",
  { type: "n8n-nodes-base.respondToWebhook", version: 1.1, position: [1100, 300] },
  n.respondToWebhook(({ $, $json }) => ({
    respondWith: "json",
    body: safe(() => ({ ok: true, orderId: $('Normalize order').item.json.orderId, next: $json.coupon ? 'coupon sent' : 'sales will call' })),
    status: 201,
  })),
);

wf.wire({
  "New order": [["Normalize order"]],
  "Normalize order": [["Big order?"]],
  "Big order?": [["Create CRM deal"], ["Add coupon"]],
  "Create CRM deal": [["Join"]],
  "Add coupon": [[["Join", 1]]],
  "Join": [["Reply"]],
});
