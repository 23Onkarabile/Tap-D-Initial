// handlers/vendorOrderUpdate.js
// Changes from your version:
//  1. Vendor must be APPROVED (vendor.approved === true).
//  2. When an order becomes "ready" the customer is pushed from here, so the alert can't
//     be skipped by the vendor's browser.
"use strict";

const admin = require("firebase-admin");
const { pushToCustomer } = require("../utils/push");
const db = admin.firestore();

const ALLOWED_TRANSITIONS = {
  pending:   ["preparing"],
  preparing: ["ready"],
  ready:     ["completed"],
};

function callableError(res, code, status, message) {
  return res.status(code).json({ error: { status, message } });
}

module.exports = async (req, res) => {
  try {
    const callerId = req.callableAuth.uid;
    const { orderId, newStatus } = req.body.data || {};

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

    await orderRef.update({
      status: newStatus,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      [`statusHistory.${newStatus}`]: {
        setBy: callerId,
        setAt: admin.firestore.FieldValue.serverTimestamp(),
      },
    });

    // "Ready" alert. A failed push must NOT fail the status change, so it is wrapped
    // in its own try/catch and only logged.
    if (newStatus === "ready") {
      try {
        await pushToCustomer(
          order, orderId,
          `Order ${order.orderNumber} is ready`,
          `Come collect it at ${order.businessName || "the restaurant"}.`,
          "readyPushSentAt"
        );
      } catch (pushErr) {
        console.error("Ready push failed:", pushErr.message);
      }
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
