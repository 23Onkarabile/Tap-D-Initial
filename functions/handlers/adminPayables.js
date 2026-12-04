"use strict";
// Admin-only: see what TapDish owes each restaurant, and record that you paid
// them by EFT. Only Firebase UIDs listed in the ADMIN_UIDS env var can call this.

const admin = require("firebase-admin");
const { FieldValue } = require("firebase-admin/firestore");
const db = admin.firestore();

function callableError(res, code, status, message) {
  return res.status(code).json({ error: { status, message } });
}

// ADMIN_UIDS = comma-separated Firebase UIDs (set on the server, never in the browser)
function isAdmin(uid) {
  return (process.env.ADMIN_UIDS || "").split(",").map((s) => s.trim()).filter(Boolean).includes(uid);
}

// List paid orders that have not yet been paid out to the restaurant.
async function list(req, res) {
  try {
    if (!isAdmin(req.callableAuth.uid)) {
      return callableError(res, 403, "PERMISSION_DENIED", "Admins only.");
    }
    const snap = await db.collection("orders").where("payment.status", "==", "paid").get();
    const orders = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      // payout.status missing = never paid out (covers older orders too)
      .filter((o) => !o.payout || o.payout.status !== "paid")
      .map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber || o.id,
        businessId: o.businessId,
        businessName: o.businessName || "",
        status: o.status,
        restaurantPayable: o.pricingSnapshot ? o.pricingSnapshot.restaurantPayout : 0,
        tapdishIncome:     o.pricingSnapshot ? o.pricingSnapshot.platformFee : 0,
        paidAtMs: o.payment && o.payment.paidAt ? o.payment.paidAt.toMillis() : 0,
      }))
      .sort((a, b) => a.paidAtMs - b.paidAtMs)
      .slice(0, 300);
    return res.status(200).json({ result: { orders } });
  } catch (err) {
    console.error("adminListPayables error:", err);
    return callableError(res, 500, "INTERNAL", "Internal error.");
  }
}

// Mark orders as paid to the restaurant (after you sent the EFT).
// All-or-nothing: if any order is invalid, none are changed.
async function markPaid(req, res) {
  try {
    if (!isAdmin(req.callableAuth.uid)) {
      return callableError(res, 403, "PERMISSION_DENIED", "Admins only.");
    }
    const { orderIds, reference } = req.body.data || {};
    if (!Array.isArray(orderIds) || orderIds.length < 1 || orderIds.length > 50 ||
        !orderIds.every((x) => typeof x === "string")) {
      return callableError(res, 400, "INVALID_ARGUMENT", "orderIds must be 1 to 50 ids.");
    }

    let total = 0;
    await db.runTransaction(async (txn) => {
      // Firestore rule: do ALL reads first, then ALL writes.
      const refs  = orderIds.map((id) => db.collection("orders").doc(id));
      const snaps = await txn.getAll(...refs);

      const perBusiness = {}; // total being paid out per restaurant
      for (const s of snaps) {
        if (!s.exists) throw new Error(`Order not found: ${s.id}`);
        const o = s.data();
        if (!o.payment || o.payment.status !== "paid") throw new Error(`Order ${s.id} is not paid by the customer.`);
        if (o.payout && o.payout.status === "paid")     throw new Error(`Order ${s.id} was already paid out.`);
        const amt = o.pricingSnapshot.restaurantPayout;
        perBusiness[o.businessId] = (perBusiness[o.businessId] || 0) + amt;
        total += amt;
      }

      snaps.forEach((s) => {
        txn.update(s.ref, {
          "payout.status": "paid",
          "payout.amount": s.data().pricingSnapshot.restaurantPayout,
          "payout.paidAt": FieldValue.serverTimestamp(),
          "payout.paidBy": req.callableAuth.uid,
          "payout.eftReference": typeof reference === "string" ? reference.slice(0, 60) : null,
          updatedAt: FieldValue.serverTimestamp(),
        });
      });
      // Lower what you still owe each restaurant, raise what you've paid them
      for (const [bizId, amt] of Object.entries(perBusiness)) {
        txn.update(db.collection("businesses").doc(bizId), {
          unpaidEarnings: FieldValue.increment(-amt),
          paidOutTotal:   FieldValue.increment(amt),
        });
      }
    });

    return res.status(200).json({ result: { success: true, count: orderIds.length, total: Math.round(total * 100) / 100 } });
  } catch (err) {
    console.error("adminMarkPaid error:", err.message);
    return callableError(res, 400, "FAILED_PRECONDITION", err.message);
  }
}

module.exports = { list, markPaid };
