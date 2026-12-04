// utils/push.js
// One shared helper for sending a push notification to a customer's devices.
// Why: "order ready" used to live in notifyOrderReady.js, which was never registered in
// server.js, so no alert was ever sent. Now vendorOrderUpdate calls this directly, and the
// same helper will be reused for "order rejected" later.
"use strict";

const admin = require("firebase-admin");
const { FieldValue } = require("firebase-admin/firestore");

const db = admin.firestore();
const BASE_URL = process.env.APP_BASE_URL || "https://tapdish.vercel.app";

/**
 * @param {object} order      the order document data (needs customerId and orderNumber)
 * @param {string} title      notification title
 * @param {string} body       notification text
 * @param {string} sentField  order field that marks this alert as already sent (stops duplicates)
 * @returns {Promise<number>} how many devices received it
 */
async function pushToCustomer(order, orderId, title, body, sentField) {
  // Never send the same alert twice (e.g. the vendor taps twice)
  if (order[sentField]) return 0;

  const userSnap = await db.collection("users").doc(order.customerId).get();
  const tokens = (userSnap.exists && userSnap.data().fcmTokens) || [];
  if (!tokens.length) return 0;

  // Tapping the notification opens the order tracking screen
  const url = `${BASE_URL}/order-status?reference=${encodeURIComponent(order.orderNumber)}`;

  const response = await admin.messaging().sendEachForMulticast({
    tokens,
    notification: { title, body },
    data: { orderNumber: String(order.orderNumber), url },
    webpush: {
      fcmOptions: { link: url },
      notification: { tag: String(order.orderNumber), requireInteraction: true },
    },
  });

  // Remove device tokens that no longer work (app uninstalled, permission revoked)
  const dead = [];
  response.responses.forEach((r, i) => {
    const code = r.error && r.error.code;
    if (code === "messaging/registration-token-not-registered" ||
        code === "messaging/invalid-registration-token") dead.push(tokens[i]);
  });
  if (dead.length) {
    await db.collection("users").doc(order.customerId)
      .update({ fcmTokens: FieldValue.arrayRemove(...dead) });
  }

  if (response.successCount > 0) {
    await db.collection("orders").doc(orderId).update({ [sentField]: FieldValue.serverTimestamp() });
  }
  return response.successCount;
}

module.exports = { pushToCustomer };

