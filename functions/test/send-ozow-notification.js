// Sends a SIGNED fake Ozow notification to your server, so you can test the full
// flow in mock mode with no Ozow account.
// Usage: node functions/test/send-ozow-notification.js <WEBHOOK_URL> <REFERENCE> <AMOUNT> [STATUS]
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const axios = require("axios");

// Load OZOW_* values from functions/.env so we sign with the same key as the server.
for (const line of fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8").split("\n")) {
  const m = line.match(/^(OZOW_[A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2].trim();
}
const ozow = require("../utils/ozow");

const [url, reference, amount, status = "Complete"] = process.argv.slice(2);
if (!url || !reference || !amount) {
  console.error("Usage: node functions/test/send-ozow-notification.js <WEBHOOK_URL> <REFERENCE> <AMOUNT> [STATUS]");
  process.exit(1);
}

const fields = {
  SiteCode: process.env.OZOW_SITE_CODE,
  TransactionId: crypto.randomUUID(),
  TransactionReference: reference,
  Amount: Number(amount).toFixed(2),
  Status: status,
  CurrencyCode: "ZAR",
  IsTest: "true",
  StatusMessage: "Test notification",
};
// Sign exactly the way the server verifies (same field order, same key)
fields.Hash = ozow.sha512Lower(
  ozow.NOTIFY_HASH_FIELDS.map((k) => fields[k] ?? "").join("") + process.env.OZOW_PRIVATE_KEY
);

axios
  .post(url, new URLSearchParams(fields).toString(), {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    validateStatus: () => true, // show 4xx/5xx replies instead of crashing
  })
  .then((r) => console.log("Server replied:", r.status, r.data))
  .catch((e) => console.error("Could not reach the server:", e.code || e.message));
