// functions/utils/ozow.js
// Everything that talks to Ozow lives here: building + signing the payment
// request, and verifying Ozow's server-to-server notification.
// Replaces utils/stitch.js.
"use strict";

const axios  = require("axios");
const crypto = require("crypto");

// Read config when called (not at import) so .env changes are always picked up.
function cfg() {
  return {
    mode:       (process.env.OZOW_MODE || "mock").toLowerCase(), // "mock" = no real Ozow call
    siteCode:   process.env.OZOW_SITE_CODE,
    apiKey:     process.env.OZOW_API_KEY,
    privateKey: process.env.OZOW_PRIVATE_KEY,
    isTest:     (process.env.OZOW_IS_TEST || "true").toLowerCase() === "true",
    notifyUrl:  process.env.OZOW_NOTIFY_URL,
    appUrl:     process.env.APP_URL || "https://tapdish.vercel.app",
  };
}

const API_URL = "https://api.ozow.com/postpaymentrequest";

// Field ORDER matters for the hash. If Ozow's official docs show a different
// order, change ONLY these two lists.
const REQUEST_HASH_FIELDS = [
  "SiteCode", "CountryCode", "CurrencyCode", "Amount", "TransactionReference",
  "BankReference", "CancelUrl", "ErrorUrl", "SuccessUrl", "NotifyUrl", "IsTest",
];
const NOTIFY_HASH_FIELDS = [
  "SiteCode", "TransactionId", "TransactionReference", "Amount", "Status",
  "Optional1", "Optional2", "Optional3", "Optional4", "Optional5",
  "CurrencyCode", "IsTest", "StatusMessage",
];

// Ozow hashes: join values + PrivateKey, lowercase everything, SHA512 hex.
function sha512Lower(str) {
  return crypto.createHash("sha512").update(str.toLowerCase(), "utf8").digest("hex");
}

function isTestMode() { return cfg().isTest; }

/**
 * Create an Ozow payment request for one order attempt.
 * Returns { reference, paymentRequestId, url }.
 */
async function createPaymentLink({ orderId, orderNumber, amountZAR }) {
  const c = cfg();

  // Ozow rejects a reused reference, so every attempt gets a unique one
  // (keeps retry-payment working). Max length is 50.
  const suffix    = Date.now().toString(36);
  const reference = `${String(orderNumber).slice(0, 50 - suffix.length - 1)}-${suffix}`;

  // MOCK MODE: no network call. Lets you test the full flow with placeholders.
  if (c.mode === "mock") {
    return { reference, paymentRequestId: "mock", url: `${c.appUrl}/order-status?reference=${encodeURIComponent(orderNumber)}&mock=1` };
  }

  if (!c.siteCode || !c.apiKey || !c.privateKey || !c.notifyUrl ||
      [c.siteCode, c.apiKey, c.privateKey].some((v) => v.startsWith("placeholder"))) {
    throw new Error("Ozow live mode needs real OZOW_SITE_CODE, OZOW_API_KEY, OZOW_PRIVATE_KEY and OZOW_NOTIFY_URL.");
  }

  const body = {
    SiteCode:             c.siteCode,
    CountryCode:          "ZA",
    CurrencyCode:         "ZAR",
    Amount:               Number(amountZAR).toFixed(2), // always 2 decimals, same string is hashed
    TransactionReference: reference,
    BankReference:        String(orderNumber).slice(0, 20), // shows on the customer's bank statement
    CancelUrl:            `${c.appUrl}/order-status`,
    ErrorUrl:             `${c.appUrl}/order-status`,
    SuccessUrl:           `${c.appUrl}/order-status`,
    NotifyUrl:            c.notifyUrl,
    IsTest:               c.isTest,
  };
  body.HashCheck = sha512Lower(
    REQUEST_HASH_FIELDS.map((k) => String(body[k])).join("") + c.privateKey
  );

  let res;
  try {
    res = await axios.post(API_URL, body, {
      headers: { ApiKey: c.apiKey, "Content-Type": "application/json", Accept: "application/json" },
      timeout: 15_000,
    });
  } catch (err) {
    console.error("Ozow postpaymentrequest error:", JSON.stringify(err.response?.data));
    throw err;
  }

  if (!res.data?.url) {
    throw new Error(`Ozow payment request failed: ${JSON.stringify(res.data)}`);
  }
  return { reference, paymentRequestId: res.data.paymentRequestId, url: res.data.url };
}

// Ozow posts the notification as form data (a=1&b=2). Turn it into an object.
function parseNotification(rawBody) {
  if (Buffer.isBuffer(rawBody) || typeof rawBody === "string") {
    return Object.fromEntries(new URLSearchParams(rawBody.toString("utf8")));
  }
  return rawBody || {};
}

// Throws unless the notification really came from Ozow (hash must match).
function verifyNotification(fields) {
  const c = cfg();
  if (fields.SiteCode !== c.siteCode) throw new Error("SiteCode mismatch.");

  const expected = sha512Lower(
    NOTIFY_HASH_FIELDS.map((k) => fields[k] ?? "").join("") + c.privateKey
  );
  const provided = String(fields.Hash || "").toLowerCase();

  // Constant-time compare so the hash can't be guessed by timing.
  const a = Buffer.from(expected), b = Buffer.from(provided);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error("Hash verification failed.");
  }
  return fields;
}

module.exports = { createPaymentLink, parseNotification, verifyNotification, isTestMode, sha512Lower, NOTIFY_HASH_FIELDS };
