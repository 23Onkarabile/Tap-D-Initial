// handlers/quoteOrder.js
// POST /quoteOrder  { data: { businessId, items: [{ itemId, qty }] } }
// Returns what the customer will really pay: Food, TapDish Fee and Total.
// Why: the phone used to show a total calculated from prices saved in the cart, which can be
// old, while the backend charged the real menu price. Now the phone shows THIS quote, built
// from the same menu data and the same financials.js used at payment, so the numbers match.
"use strict";

const admin = require("firebase-admin");
const { calculateSubtotal, calculatePricing } = require("../utils/financials");

const db = admin.firestore();

function callableError(res, code, status, message) {
  return res.status(code).json({ error: { status, message } });
}

// Reads every item of a restaurant's menu into { itemId: itemData }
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

module.exports = async (req, res) => {
  try {
    const { businessId, items } = req.body.data || {};

    // Basic checks on what the phone sent (never trust it)
    if (!businessId || typeof businessId !== "string") {
      return callableError(res, 400, "INVALID_ARGUMENT", "businessId is required.");
    }
    if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
      return callableError(res, 400, "INVALID_ARGUMENT", "items must be a list of 1 to 50 items.");
    }
    for (const it of items) {
      if (!it || typeof it.itemId !== "string" || !Number.isInteger(it.qty) || it.qty < 1 || it.qty > 99) {
        return callableError(res, 400, "INVALID_ARGUMENT", "Each item needs an itemId and a whole-number qty.");
      }
    }

    const itemsMap = await getBusinessItemsMap(businessId);

    // Price every line from the menu, never from the phone
    const lines = items.map((it) => {
      const product = itemsMap[it.itemId];
      if (!product) {
        throw { httpCode: 404, status: "NOT_FOUND", message: "An item in your order is no longer on the menu." };
      }
      if (product.isAvailable === false) {
        throw { httpCode: 400, status: "FAILED_PRECONDITION", message: `${product.name} is no longer available.` };
      }
      return {
        itemId: it.itemId,
        name: product.name,
        price: product.price,
        qty: it.qty,
        subtotal: Math.round(product.price * it.qty * 100) / 100,
      };
    });

    // Same functions as payment: the fee is max(10%, R3) and the restaurant keeps the full food price
    const subtotal = calculateSubtotal(lines);
    const pricing = calculatePricing(subtotal);

    return res.status(200).json({
      result: {
        items: lines,
        subtotal: pricing.subtotal,
        platformFee: pricing.platformFee,
        totalPayable: pricing.totalPayable,
      },
    });
  } catch (err) {
    if (err.httpCode) {
      return callableError(res, err.httpCode, err.status, err.message);
    }
    console.error("quoteOrder unexpected error:", err);
    return callableError(res, 500, "INTERNAL", "Could not calculate your total.");
  }
};

