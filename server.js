require("dotenv").config();
const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const path = require("path");
const admin = require("firebase-admin");

const app = express();
const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "1mb" }));
app.use("/api", rateLimit({ windowMs: 15 * 60 * 1000, limit: 150, standardHeaders: true, legacyHeaders: false }));

let firebaseReady = false;
let db, auth;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount), projectId: process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id });
    db = admin.firestore();
    auth = admin.auth();
    firebaseReady = true;
  } else console.warn("Firebase Admin not configured. Add FIREBASE_SERVICE_ACCOUNT to environment.");
} catch (e) { console.error("Firebase Admin initialization failed:", e.message); }

const cleanUsername = value => String(value || "").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 32);
const internalEmail = username => `${username}@accounts.planer.local`;
const validPassword = p => typeof p === "string" && p.length >= 10 && p.length <= 128;

function requireFirebase(req, res, next) {
  if (!firebaseReady) return res.status(503).json({ error: "Firebase ist noch nicht eingerichtet. Bitte Server-Variablen prüfen." });
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return res.status(401).json({ error: "Bitte anmelden." });
  auth.verifyIdToken(token).then(decoded => { req.user = decoded; next(); })
    .catch(() => res.status(401).json({ error: "Sitzung ungültig. Bitte erneut anmelden." }));
}
function requireOwner(req, res, next) {
  if (!req.user?.owner && !req.user?.admin) return res.status(403).json({ error: "Keine Berechtigung." });
  next();
}
app.get("/health", (_req, res) => res.json({ ok: true, firebaseReady, app: "Planer & Speicher" }));
app.get("/api/config", (_req, res) => res.json({
  apiKey: process.env.FIREBASE_API_KEY || "",
  authDomain: process.env.FIREBASE_AUTH_DOMAIN || "",
  projectId: process.env.FIREBASE_PROJECT_ID || "",
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET || "",
  messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || "",
  appId: process.env.FIREBASE_APP_ID || "",
  appName: process.env.APP_NAME || "Planer & Speicher", firebaseReady
}));
app.post("/api/login-email", async (req, res) => {
  if (!firebaseReady) return res.status(503).json({ error: "Firebase ist noch nicht eingerichtet." });
  const username = cleanUsername(req.body?.username);
  if (!username) return res.status(400).json({ error: "Benutzername fehlt." });
  try {
    const snap = await db.collection("usernames").doc(username).get();
    if (!snap.exists) return res.status(404).json({ error: "Benutzername oder Passwort ist falsch." });
    res.json({ email: internalEmail(username) });
  } catch { res.status(500).json({ error: "Anmeldung gerade nicht möglich." }); }
});
app.post("/api/bootstrap-owner", async (req, res) => {
  if (!firebaseReady) return res.status(503).json({ error: "Firebase ist noch nicht eingerichtet." });
  const { setupSecret, username: raw, password, displayName } = req.body || {};
  if (!process.env.OWNER_SETUP_SECRET || setupSecret !== process.env.OWNER_SETUP_SECRET) return res.status(403).json({ error: "Setup-Schlüssel ist falsch." });
  const username = cleanUsername(raw);
  if (username.length < 3 || !validPassword(password)) return res.status(400).json({ error: "Benutzername: mindestens 3 Zeichen. Passwort: mindestens 10 Zeichen." });
  try {
    const existing = await db.collection("users").where("role", "==", "owner").limit(1).get();
    if (!existing.empty) return res.status(409).json({ error: "Ein Owner-Konto existiert bereits. Setup ist gesperrt." });
    const usernameRef = db.collection("usernames").doc(username);
    if ((await usernameRef.get()).exists) return res.status(409).json({ error: "Benutzername ist bereits vergeben." });
    const name = String(displayName || username).slice(0, 80);
    const user = await auth.createUser({ email: internalEmail(username), password, displayName: name });
    await auth.setCustomUserClaims(user.uid, { owner: true, role: "owner" });
    await db.collection("users").doc(user.uid).set({ username, displayName: name, role: "owner", active: true, createdAt: admin.firestore.FieldValue.serverTimestamp() });
    await usernameRef.set({ uid: user.uid });
    res.status(201).json({ ok: true, message: "Owner-Konto erstellt. Entferne OWNER_SETUP_SECRET jetzt aus den Server-Variablen." });
  } catch (e) { console.error(e); res.status(500).json({ error: "Owner konnte nicht erstellt werden." }); }
});
app.use("/api", requireFirebase);
app.get("/api/me", async (req, res) => {
  try {
    const snap = await db.collection("users").doc(req.user.uid).get();
    if (!snap.exists || snap.data().active === false) return res.status(403).json({ error: "Konto deaktiviert oder nicht eingerichtet." });
    res.json({ uid: req.user.uid, ...snap.data() });
  } catch { res.status(500).json({ error: "Profil konnte nicht geladen werden." }); }
});
app.get("/api/users", requireOwner, async (_req, res) => {
  const snap = await db.collection("users").orderBy("createdAt", "desc").limit(200).get();
  res.json(snap.docs.map(d => ({ uid: d.id, ...d.data(), createdAt: d.data().createdAt?.toDate?.().toISOString() || null })));
});
app.post("/api/users", requireOwner, async (req, res) => {
  const username = cleanUsername(req.body?.username), password = req.body?.password;
  const displayName = String(req.body?.displayName || username).trim().slice(0, 80);
  const role = ["employee", "admin"].includes(req.body?.role) ? req.body.role : "employee";
  if (username.length < 3 || !validPassword(password)) return res.status(400).json({ error: "Benutzername: mindestens 3 Zeichen. Passwort: mindestens 10 Zeichen." });
  try {
    const usernameRef = db.collection("usernames").doc(username);
    if ((await usernameRef.get()).exists) return res.status(409).json({ error: "Benutzername ist bereits vergeben." });
    const user = await auth.createUser({ email: internalEmail(username), password, displayName });
    await auth.setCustomUserClaims(user.uid, { admin: role === "admin", role });
    await db.collection("users").doc(user.uid).set({ username, displayName, role, active: true, createdAt: admin.firestore.FieldValue.serverTimestamp() });
    await usernameRef.set({ uid: user.uid });
    res.status(201).json({ ok: true, message: `Konto ${username} wurde erstellt.` });
  } catch (e) { console.error(e); res.status(500).json({ error: "Konto konnte nicht erstellt werden." }); }
});
app.patch("/api/users/:uid", requireOwner, async (req, res) => {
  try {
    const ref = db.collection("users").doc(req.params.uid), snap = await ref.get();
    if (!snap.exists || snap.data().role === "owner") return res.status(404).json({ error: "Konto nicht gefunden." });
    const active = Boolean(req.body?.active);
    await ref.update({ active }); await auth.updateUser(req.params.uid, { disabled: !active });
    res.json({ ok: true });
  } catch { res.status(500).json({ error: "Änderung fehlgeschlagen." }); }
});

// Public assets are explicitly allow-listed; server files and environment files are never served.
for (const asset of ["app.js", "styles.css", "icon.svg", "manifest.webmanifest", "sw.js"]) {
  app.get("/" + asset, (_req, res) => res.sendFile(path.join(ROOT, asset)));
}
app.get("/download", (_req, res) => res.sendFile(path.join(ROOT, "website", "index.html")));
app.get("/", (_req, res) => res.sendFile(path.join(ROOT, "index.html")));
app.get("*", (_req, res) => res.status(404).send("Nicht gefunden"));
app.listen(PORT, () => console.log(`Planer & Speicher läuft auf Port ${PORT}`));
