"use strict";
// Returns Food total + TapDish Fee + Total to Pay for a basket.
// Prices are read from the menu in Firestore, never trusted from the browser,
// and the fee comes from financials.js (the only place money is calculated).

const admin = require("firebase-admin");
const { calculateSubtotal, calculatePricing } = require("../utils/financials");
const db = admin.firestore();

function callableError(res, code, status, message) {
  return res.status(code).json({ error: { status, message } });
}

module.exports = async (req, res) => {
  try {
    const { businessId, items } = req.body.data || {};

    // Basic input checks (also stops someone sending a huge basket to burn reads)
    if (!businessId || typeof businessId !== "string") {
      return callableError(res, 400, "INVALID_ARGUMENT", "businessId is required.");
    }
    if (!Array.isArray(items) || items.length < 1 || items.length > 50) {
      return callableError(res, 400, "INVALID_ARGUMENT", "items must have 1 to 50 entries.");
    }

    // Load this restaurant's whole menu into a lookup { itemId: itemData }
    const menu = {};
    const cats = await db.collection("menus").doc(businessId).collection("categories").get();
    for (const cat of cats.docs) {
      const its = await cat.ref.collection("items").get();
      its.docs.forEach((d) => { menu[d.id] = d.data(); });
    }

    // Attach the real server price to each requested item
    const priced = [];
    for (const it of items) {
      const product = menu[it && it.itemId];
      if (!product) return callableError(res, 404, "NOT_FOUND", `Item not found: ${it && it.itemId}`);
      if (product.isAvailable === false) {
        return callableError(res, 400, "FAILED_PRECONDITION", `Item is no longer available: ${product.name}`);
      }
      if (!Number.isInteger(it.qty) || it.qty < 1 || it.qty > 99) {
        return callableError(res, 400, "INVALID_ARGUMENT", "Invalid quantity.");
      }
      priced.push({ itemId: it.itemId, price: product.price, qty: it.qty });
    }

    // Fee is on the WHOLE basket: max(R3, 10% of food total)
    const pricing = calculatePricing(calculateSubtotal(priced));
    return res.status(200).json({
      result: {
        foodTotal:    pricing.subtotal,
        tapdishFee:   pricing.platformFee,
        totalPayable: pricing.totalPayable,
      },
    });
  } catch (err) {
    console.error("quoteOrder error:", err);
    return callableError(res, 500, "INTERNAL", "Internal error.");
  }
};
