// functions/test/test-ozow-notification.js
// Proves our verification accepts a correctly signed Ozow notification and
// rejects tampered ones. Uses placeholder keys, so no Ozow account is needed.
// Run from the repo root: node functions/test/test-ozow-notification.js

process.env.OZOW_SITE_CODE   = "placeholder_site_code";
process.env.OZOW_PRIVATE_KEY = "placeholder_private_key";
const ozow = require("../utils/ozow");

// Builds a fake notification signed the same way Ozow signs it.
function signed(overrides = {}) {
  const f = {
    SiteCode: "placeholder_site_code", TransactionId: "abc-123",
    TransactionReference: "TD-1001-x1", Amount: "24.00", Status: "Complete",
    CurrencyCode: "ZAR", IsTest: "true", StatusMessage: "Test", ...overrides,
  };
  f.Hash = ozow.sha512Lower(
    ozow.NOTIFY_HASH_FIELDS.map((k) => f[k] ?? "").join("") + process.env.OZOW_PRIVATE_KEY
  );
  return f;
}

let fail = 0;
function check(name, ok) { console.log((ok ? "PASS" : "FAIL") + " - " + name); if (!ok) fail++; }
function accepts(f) { try { ozow.verifyNotification(f); return true; } catch { return false; } }

check("valid notification accepted", accepts(signed()));

const tampered = signed(); tampered.Amount = "1.00"; // changed after signing
check("tampered amount rejected", !accepts(tampered));

check("wrong SiteCode rejected", !accepts(signed({ SiteCode: "someone_else" })));

const noHash = signed(); delete noHash.Hash;
check("missing hash rejected", !accepts(noHash));

// Ozow sends form data: make sure we can parse it AND still verify it.
const raw = Buffer.from(new URLSearchParams(signed()).toString());
check("form-encoded body parses and verifies", accepts(ozow.parseNotification(raw)));

process.exit(fail ? 1 : 0);
