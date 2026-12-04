"use strict";
// Receives Ozow's server-to-server notification, confirms the payment is real,
// then marks the order paid and splits the money (agent model).

const admin = require("firebase-admin");
const { FieldValue } = require("firebase-admin/firestore");
const ozow = require("../utils/ozow");
const { round2 } = require("../utils/financials");

const db = admin.firestore();

module.exports = async (req, res) => {
  // 1) Verify the hash. Anything unsigned or tampered is rejected.
  let fields;
  try {
    fields = ozow.parseNotification(req.body);
    ozow.verifyNotification(fields);
  } catch (err) {
    console.error("Ozow notification rejected:", err.message);
    return res.status(401).send("Invalid notification.");
  }

  // 2) In live mode, ignore test payments so nobody can fake an order as paid.
  if (String(fields.IsTest).toLowerCase() === "true" && !ozow.isTestMode()) {
    return res.status(200).send("Test notification ignored.");
  }

  // 3) Only a Complete status means money moved. Others (Cancelled, Error, Abandoned...) are ignored.
  if (fields.Status !== "Complete") {
    console.log(`Ozow status ${fields.Status} for ${fields.TransactionReference}, not handled.`);
    return res.status(200).send("Status not handled.");
  }

  // 4) Find the order by the reference of the attempt that was paid.
  //    payment.references holds every attempt, so a payment on an older try still matches.
  const reference = fields.TransactionReference;
  let orderRef, orderId;
  try {
    let snap = await db.collection("orders").where("payment.reference", "==", reference).limit(1).get();
    if (snap.empty) {
      snap = await db.collection("orders").where("payment.references", "array-contains", reference).limit(1).get();
    }
    if (snap.empty) {
      console.error(`No order found for reference: ${reference}`);
      return res.status(200).send("OK");
    }
    orderRef = snap.docs[0].ref;
    orderId  = snap.docs[0].id;
  } catch (err) {
    console.error("Order lookup failed:", err.message);
    return res.status(500).send("Internal error.");
  }

  // 5) One transaction: check amount, mark paid, record the split.
  try {
    await db.runTransaction(async (txn) => {
      const orderSnap = await txn.get(orderRef);
      if (!orderSnap.exists) throw new Error(`Order not found: ${orderId}`);
      const order = orderSnap.data();

      // Idempotent: Ozow may send the same notification twice.
      if (order.status !== "payment_initiated") {
        console.log(`Order ${orderId} already processed (${order.status}). Skipping.`);
        return;
      }
      if (!order.pricingSnapshot) throw new Error(`Order ${orderId} has no pricingSnapshot.`);

      // Customer must have paid exactly the locked total.
      const paid = round2(parseFloat(fields.Amount));
      if (paid !== order.pricingSnapshot.totalPayable) {
        console.error(`AMOUNT MISMATCH ${orderId}: expected ${order.pricingSnapshot.totalPayable}, got ${paid}`);
        txn.update(orderRef, {
          "payment.status": "amount_mismatch",
          "payment.flagged": true,
          "payment.flagReason": `Expected R${order.pricingSnapshot.totalPayable}, received R${paid}`,
          updatedAt: FieldValue.serverTimestamp(),
        });
        return;
      }

      txn.update(orderRef, {
        status: "pending",
        "payment.status": "paid",
        "payment.transactionId": fields.TransactionId || null,
        "payment.verified": true,
        "payment.paidAt": FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });

      // Agent split: food money is the restaurant's (liability), only the fee is TapDish income.
      txn.set(db.collection("payments").doc(), {
        orderId,
        businessId: order.businessId,
        customerId: order.customerId,
        amount: order.pricingSnapshot.totalPayable,
        restaurantPayable: order.pricingSnapshot.restaurantPayout, // owed to the restaurant
        tapdishIncome: order.pricingSnapshot.platformFee,          // TapDish's only income
        restaurantPayout: order.pricingSnapshot.restaurantPayout,  // kept for existing payout scripts
        platformFee: order.pricingSnapshot.platformFee,            // kept for existing payout scripts
        status: "paid",
        provider: "ozow",
        transactionId: fields.TransactionId || null,
        reference,
        createdAt: FieldValue.serverTimestamp(),
      });

      // Running total of what TapDish owes this restaurant until you EFT them.
      txn.update(db.collection("businesses").doc(order.businessId), {
        totalEarnings:  FieldValue.increment(order.pricingSnapshot.restaurantPayout),
        unpaidEarnings: FieldValue.increment(order.pricingSnapshot.restaurantPayout),
      });

      console.log(`Paid ${orderId}: total R${order.pricingSnapshot.totalPayable}, restaurant R${order.pricingSnapshot.restaurantPayout}, fee R${order.pricingSnapshot.platformFee}`);
    });
  } catch (err) {
    console.error(`Webhook error for ${orderId}:`, err.message);
    return res.status(500).send("Internal error.");
  }

  return res.status(200).send("OK");
};
