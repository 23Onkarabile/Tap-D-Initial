"use strict";
require("dotenv").config();

const express = require("express");
const admin = require("firebase-admin");

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: (process.env.FIREBASE_PRIVATE_KEY || "").replace(/\\n/g, "\n"),
    }),
  });
}

const createPaymentSession = require("./handlers/createPaymentSession");
const vendorOrderUpdate = require("./handlers/vendorOrderUpdate");
const quoteOrder = require("./handlers/quoteOrder");
const adminPayables = require("./handlers/adminPayables");
const ozowWebhookHandler = require("./handlers/ozowWebhookHandler");

const app = express();
const cors = require("cors");
// Browsers may only call this server from these sites.
// Set ALLOWED_ORIGINS on Render (comma separated) if your address changes.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "https://tapdish.vercel.app,https://tapdish.co.za").split(",");
app.use(cors({
  origin: (origin, cb) => cb(null, !origin || ALLOWED_ORIGINS.includes(origin)),
  methods: ["GET", "POST"],
  allowedHeaders: ["Content-Type", "Authorization"],
}));

// Webhook route needs the RAW body for Ozow signature verification —
// this must be registered BEFORE express.json() below.
app.post(
  "/ozowWebhookHandler",
  express.raw({ type: "*/*" }),
  ozowWebhookHandler
);

app.use(express.json());

// Mimics Firebase callable auth: expects "Authorization: Bearer <idToken>"
async function authenticate(req, res, next) {
  const header = req.headers.authorization || "";
  const match = header.match(/^Bearer (.+)$/);
  if (!match) {
    return res.status(401).json({
      error: { status: "UNAUTHENTICATED", message: "Missing ID token." },
    });
  }
  try {
    const decoded = await admin.auth().verifyIdToken(match[1]);
    req.callableAuth = { uid: decoded.uid, token: decoded };
    next();
  } catch (err) {
    return res.status(401).json({
      error: { status: "UNAUTHENTICATED", message: "Invalid or expired ID token." },
    });
  }
}

app.post("/createPaymentSession", authenticate, createPaymentSession);
app.post("/vendorOrderUpdate", authenticate, vendorOrderUpdate);
app.post("/quoteOrder", authenticate, quoteOrder);
app.post("/adminListPayables", authenticate, adminPayables.list);
app.post("/adminMarkPaid", authenticate, adminPayables.markPaid);

app.get("/", (req, res) => res.send("TapDish functions server is running."));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`TapDish server listening on port ${PORT}`));
