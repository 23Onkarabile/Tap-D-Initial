// handlers/vendorOrderUpdate.js
// Changes from the last version:
//  1. A vendor can REJECT a pending order (pending -> rejected) with an optional reason.
//     Why: stock runs out or the restaurant forgets to close, and the customer has already paid.
//  2. Rejecting takes that order's amount back OFF the restaurant's earnings counters,
//     because the customer is being refunded and the restaurant must not be paid for it.
//  3. The customer gets a push saying the order was rejected and a refund is coming.
//  4. The order is marked refundStatus: "due" so you can find orders that still need a refund.
"use strict";

const admin = require("firebase-admin");
const { pushToCustomer } = require("../utils/push");
const db = admin.firestore();

// A vendor can only reject an order BEFORE the kitchen has started on it
const ALLOWED_TRANSITIONS = {
  pending:   ["preparing", "rejected"],
  preparing: ["ready"],
  ready:     ["completed"],
};

function callableError(res, code, status, message) {
  return res.status(code).json({ error: { status, message } });
}

module.exports = async (req, res) => {
  try {
    const callerId = req.callableAuth.uid;
    const { orderId, newStatus, reason } = req.body.data || {};

    if (!orderId || typeof orderId !== "string") {
      return callableError(res, 400, "INVALID_ARGUMENT", "orderId is required.");
    }
    if (!newStatus || typeof newStatus !== "string") {
      return callableError(res, 400, "INVALID_ARGUMENT", "newStatus is required.");
    }

    const vendorSnap = await db.collection("vendors").doc(callerId).get();
    if (!vendorSnap.exists) {
      return callableError(res, 404, "NOT_FOUND", "Vendor account not found.");
    }
    const vendor = vendorSnap.data();

    // Not approved yet (or not linked to a business) = no access
    if (vendor.approved !== true || !vendor.businessId) {
      return callableError(res, 403, "PERMISSION_DENIED", "Your vendor account is not approved yet.");
    }

    const orderRef = db.collection("orders").doc(orderId);
    const orderSnap = await orderRef.get();
    if (!orderSnap.exists) {
      return callableError(res, 404, "NOT_FOUND", "Order not found.");
    }
    const order = orderSnap.data();

    if (order.businessId !== vendor.businessId) {
      console.error(
        `AUTHORIZATION VIOLATION: vendor ${callerId} (business: ${vendor.businessId}) ` +
        `attempted to update order ${orderId} (business: ${order.businessId})`
      );
      return callableError(res, 403, "PERMISSION_DENIED", "You are not authorized to update this order.");
    }

    const currentStatus = order.status;
    const allowedNext = ALLOWED_TRANSITIONS[currentStatus] || [];
    if (!allowedNext.includes(newStatus)) {
      return callableError(
        res, 400, "FAILED_PRECONDITION",
        `Cannot transition order from '${currentStatus}' to '${newStatus}'. Allowed: ${allowedNext.join(", ") || "none"}`
      );
    }

    const FieldValue = admin.firestore.FieldValue;
    const update = {
      status: newStatus,
      updatedAt: FieldValue.serverTimestamp(),
      [`statusHistory.${newStatus}`]: {
        setBy: callerId,
        setAt: FieldValue.serverTimestamp(),
      },
    };

    // Rejection details: a short reason the customer will see, and a flag for the refund
    const cleanReason = typeof reason === "string" ? reason.trim().slice(0, 100) : "";
    if (newStatus === "rejected") {
      update.rejectReason = cleanReason || "The restaurant could not make this order";
      update.refundStatus = "due";
    }

    await orderRef.update(update);

    // The customer is being refunded, so the restaurant must not be credited for this order
    if (newStatus === "rejected") {
      try {
        const payout =
          (order.pricingSnapshot && order.pricingSnapshot.restaurantPayout) || order.restaurantPayout || 0;
        if (payout > 0) {
          await db.collection("businesses").doc(order.businessId).update({
            totalEarnings: FieldValue.increment(-payout),
            unpaidEarnings: FieldValue.increment(-payout),
          });
        }
      } catch (e) {
        console.error("Could not adjust earnings after rejection:", e.message);
      }
    }

    // Customer alerts. A failed push must NOT fail the status change, so it is wrapped
    // in its own try/catch and only logged.
    try {
      if (newStatus === "ready") {
        await pushToCustomer(
          order, orderId,
          `Order ${order.orderNumber} is ready`,
          `Come collect it at ${order.businessName || "the restaurant"}.`,
          "readyPushSentAt"
        );
      } else if (newStatus === "rejected") {
        await pushToCustomer(
          order, orderId,
          `Order ${order.orderNumber} was rejected`,
          `${order.businessName || "The restaurant"} couldn't make your order (${update.rejectReason}). You will be refunded.`,
          "rejectedPushSentAt"
        );
      }
    } catch (pushErr) {
      console.error("Push failed:", pushErr.message);
    }

    console.log(`Order ${orderId}: ${currentStatus} -> ${newStatus} by vendor ${callerId}`);
    return res.status(200).json({
      result: { success: true, orderId, prevStatus: currentStatus, newStatus },
    });
  } catch (err) {
    console.error("vendorOrderUpdate unexpected error:", err);
    return callableError(res, 500, "INTERNAL", "Internal error.");
  }
};

