// The Code nodes of "Order intake", as written in n8n.
// Each function gets the variables n8n gives a Code node ($input, $json, $("Node"), items, ...)
// and returns what the node returns.

/** "Add coupon" (Run Once for Each Item) */
export async function addCoupon({ $json }) {
// Small orders get a thank-you code instead of a sales call.
const code = 'THANKS-' + $json.orderId.slice(-4).toUpperCase();
return { json: { ...$json, coupon: code, followUp: false } };
}
