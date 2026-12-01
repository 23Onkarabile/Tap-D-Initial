"use strict";

const admin = require("firebase-admin");
const { FieldValue } = require("firebase-admin/firestore");
const { calculateSubtotal, calculatePricing } = require("../utils/financials");
const { createPaymentLink } = require("../utils/stitch");

const db = admin.firestore();
const BASE_URL = process.env.APP_BASE_URL || "https://tapdish.co.za";

function callableError(res, code, status, message) {
  return res.status(code).json({ error: { status, message } });
}

module.exports = async (req, res) => {
  try {
    const customerId = req.callableAuth.uid;
    const { orderId } = req.body.data || {};

    if (!orderId || typeof orderId !== "string") {
      return callableError(res, 400, "INVALID_ARGUMENT", "orderId is required.");
    }

    const orderRef = db.collection("orders").doc(orderId);
    const orderSnap = await orderRef.get();

    if (!orderSnap.exists) {
      return callableError(res, 404, "NOT_FOUND", "Order not found.");
    }

    const order = orderSnap.data();

    if (order.customerId !== customerId) {
      return callableError(res, 403, "PERMISSION_DENIED", "You do not have access to this order.");
    }

    // Only unpaid orders can be paid. This allows a retry after an abandoned or failed
// payment, and stops an already-paid order from being paid twice.
const PAYABLE_STATUSES = ["awaiting_payment", "payment_initiated", "pending_payment"];
if (!PAYABLE_STATUSES.includes(order.status)) {
  return callableError(res, 400, "FAILED_PRECONDITION", `Order cannot be paid in its current status: ${order.status}`);
}

    async function getBusinessItemsMap(businessId) {
      const categoriesSnap = await db
        .collection("menus").doc(businessId).collection("categories").get();
      const map = {};
      for (const catDoc of categoriesSnap.docs) {
        const itemsSnap = await catDoc.ref.collection("items").get();
        itemsSnap.docs.forEach((d) => { map[d.id] = d.data(); });
      }
      return map;
    }

    const itemsMap = await getBusinessItemsMap(order.businessId);

    const itemsWithServerPrices = order.items.map((item) => {
      const product = itemsMap[item.itemId];
      if (!product) {
        throw { httpCode: 404, status: "NOT_FOUND", message: `Item not found: ${item.itemId}` };
      }
      if (product.isAvailable === false) {
        throw { httpCode: 400, status: "FAILED_PRECONDITION", message: `Item is no longer available: ${product.name}` };
      }
      return {
        itemId: item.itemId,
        name: product.name,
        price: product.price,
        qty: item.qty,
        subtotal: Math.round(product.price * item.qty * 100) / 100,
      };
    });

    const subtotal = calculateSubtotal(itemsWithServerPrices);
    const pricing = calculatePricing(subtotal);

    const pricingSnapshot = {
      subtotal: pricing.subtotal,
      platformFee: pricing.platformFee,
      totalPayable: pricing.totalPayable,
      restaurantPayout: pricing.restaurantPayout,
      lockedAt: FieldValue.serverTimestamp(),
    };

    await orderRef.update({
      status: "payment_initiated",
      items: itemsWithServerPrices,
      subtotal: pricing.subtotal,
      platformFee: pricing.platformFee,
      totalPayable: pricing.totalPayable,
      restaurantPayout: pricing.restaurantPayout,
      pricingSnapshot,
      updatedAt: FieldValue.serverTimestamp(),
    });

    let paymentResult;
    try {
      paymentResult = await createPaymentLink({
        orderId,
        orderNumber: order.orderNumber,
        amountZAR: pricing.totalPayable,
        payerName: order.customerName,
      });
    } catch (err) {
      await orderRef.update({
        status: "pending_payment",
        updatedAt: FieldValue.serverTimestamp(),
      });
      console.error("Stitch Express payment link creation failed:", err.message);
      return callableError(res, 500, "INTERNAL", "Payment session could not be created. Please try again.");
    }

    await orderRef.update({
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
      "payment.linkIds": FieldValue.arrayUnion(paymentResult.linkId),
      "payment.linkId": paymentResult.linkId,
      "payment.checkoutUrl": paymentResult.url,
      "payment.status": "initiated",
      updatedAt: FieldValue.serverTimestamp(),
    });

    return res.status(200).json({
      result: { checkoutUrl: paymentResult.url, linkId: paymentResult.linkId },
    });
  } catch (err) {
    if (err.httpCode) {
      return callableError(res, err.httpCode, err.status, err.message);
    }
    console.error("createPaymentSession unexpected error:", err);
    return callableError(res, 500, "INTERNAL", "Internal error.");
  }
};
