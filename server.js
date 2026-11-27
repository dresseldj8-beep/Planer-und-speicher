require("dotenv").config();
const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");
const { Pool } = require("pg");
const admin = require("firebase-admin");
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

const app = express();
const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "2mb" }));
app.use("/api", rateLimit({ windowMs: 15 * 60 * 1000, limit: 180, standardHeaders: true, legacyHeaders: false }));

const pool = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === "true" ? { rejectUnauthorized: false } : false,
  max: 10, idleTimeoutMillis: 30000
}) : null;

let firebaseReady = false, auth = null;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(serviceAccount), projectId: process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id });
    auth = admin.auth(); firebaseReady = true;
  } else console.warn("Firebase Admin not configured.");
} catch (e) { console.error("Firebase Admin initialization failed:", e.message); }

const s3Ready = Boolean(process.env.AWS_ENDPOINT_URL && process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY && process.env.AWS_S3_BUCKET_NAME);
const s3 = s3Ready ? new S3Client({
  region: process.env.AWS_DEFAULT_REGION || "auto", endpoint: process.env.AWS_ENDPOINT_URL, forcePathStyle: true,
  credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY }
}) : null;
const bucket = process.env.AWS_S3_BUCKET_NAME;
const STORAGE_QUOTA_BYTES = 500 * 1024 * 1024 * 1024;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024, files: 1 } });
const cleanUsername = value => String(value || "").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 32);
const internalEmail = username => `${username}@accounts.planer.local`;
const validPassword = p => typeof p === "string" && p.length >= 8 && p.length <= 128;
const asIso = value => value ? new Date(value).toISOString() : null;

async function initDatabase() {
  if (!pool) throw new Error("DATABASE_URL fehlt.");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_users (
      uid TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'employee' CHECK (role IN ('owner','admin','employee')),
      active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS calendar_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), owner_uid TEXT NOT NULL REFERENCES app_users(uid) ON DELETE CASCADE,
      title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', starts_at TIMESTAMPTZ NOT NULL,
      ends_at TIMESTAMPTZ NOT NULL, reminder_minutes INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), CHECK (ends_at > starts_at)
    );
    CREATE INDEX IF NOT EXISTS calendar_events_owner_start_idx ON calendar_events(owner_uid, starts_at);
    CREATE TABLE IF NOT EXISTS folders (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), owner_uid TEXT NOT NULL REFERENCES app_users(uid) ON DELETE CASCADE,
      name TEXT NOT NULL, parent_id UUID NULL REFERENCES folders(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS stored_files (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), owner_uid TEXT NOT NULL REFERENCES app_users(uid) ON DELETE CASCADE,
      folder_id UUID NULL REFERENCES folders(id) ON DELETE SET NULL, name TEXT NOT NULL, object_key TEXT NOT NULL UNIQUE,
      size_bytes BIGINT NOT NULL, mime_type TEXT NOT NULL DEFAULT 'application/octet-stream', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS stored_files_owner_created_idx ON stored_files(owner_uid, created_at DESC);
  `);
}
function requireFirebase(req, res, next) {
  if (!firebaseReady || !pool) return res.status(503).json({ error: "Firebase oder PostgreSQL ist nicht konfiguriert." });
  const header = req.headers.authorization || "", token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return res.status(401).json({ error: "Bitte anmelden." });
  auth.verifyIdToken(token).then(async decoded => {
    const result = await pool.query("SELECT uid, username, display_name, role, active, created_at FROM app_users WHERE uid=$1", [decoded.uid]);
    if (!result.rowCount || !result.rows[0].active) return res.status(403).json({ error: "Konto nicht freigeschaltet." });
    req.user = result.rows[0]; next();
  }).catch(err => { console.error("Authentication check failed:", err.message); if (!res.headersSent) res.status(401).json({ error: "Sitzung ungültig. Bitte erneut anmelden." }); });
}
function requireOwner(req, res, next) {
  if (!["owner", "admin"].includes(req.user?.role)) return res.status(403).json({ error: "Keine Berechtigung." });
  next();
}
function publicUser(r) { return { uid:r.uid, username:r.username, displayName:r.display_name, role:r.role, active:r.active, createdAt:asIso(r.created_at) }; }

app.get("/health", async (_req,res) => {
  let postgresReady=false; try { if(pool){await pool.query("SELECT 1");postgresReady=true;} } catch {}
  res.status(postgresReady?200:503).json({ok:postgresReady,app:"Planer & Speicher",firebaseReady,postgresReady,objectStorageReady:s3Ready});
});
app.get("/api/config",(_req,res)=>res.json({
  apiKey:process.env.FIREBASE_API_KEY||"",authDomain:process.env.FIREBASE_AUTH_DOMAIN||"",
  projectId:process.env.FIREBASE_PROJECT_ID||"",appId:process.env.FIREBASE_APP_ID||"",
  appName:"Planer & Speicher",firebaseReady,postgresReady:Boolean(pool),objectStorageReady:s3Ready
}));
app.post("/api/login-email",async(req,res)=>{
  const username=cleanUsername(req.body?.username); if(!username)return res.status(400).json({error:"Benutzername fehlt."});
  try {const r=await pool.query("SELECT uid FROM app_users WHERE username=$1 AND active=TRUE",[username]);if(!r.rowCount)return res.status(401).json({error:"Benutzername oder Passwort ist falsch."});res.json({email:internalEmail(username)});}
  catch(e){console.error(e);res.status(503).json({error:"Datenbank ist noch nicht bereit."});}
});
app.post("/api/bootstrap-owner",async(req,res)=>{
  if(!firebaseReady||!pool)return res.status(503).json({error:"Firebase oder PostgreSQL ist noch nicht bereit."});
  const {setupSecret,username:raw,password,displayName}=req.body||{};
  if(!process.env.OWNER_SETUP_SECRET||setupSecret!==process.env.OWNER_SETUP_SECRET)return res.status(403).json({error:"Setup-Schlüssel ist falsch oder nicht gesetzt."});
  const username=cleanUsername(raw);if(username.length<3||!validPassword(password))return res.status(400).json({error:"Benutzername: mindestens 3 Zeichen. Passwort: mindestens 10 Zeichen."});
  const client=await pool.connect();let uid=null;
  try {
    await client.query("BEGIN");
    if((await client.query("SELECT uid FROM app_users WHERE role='owner' LIMIT 1")).rowCount){await client.query("ROLLBACK");return res.status(409).json({error:"Ein Owner-Konto existiert bereits."});}
    const name=String(displayName||username).trim().slice(0,80),user=await auth.createUser({email:internalEmail(username),password,displayName:name});uid=user.uid;
    await auth.setCustomUserClaims(uid,{role:"owner"});
    await client.query("INSERT INTO app_users(uid,username,display_name,role) VALUES($1,$2,$3,'owner')",[uid,username,name]);
    await client.query("COMMIT");res.status(201).json({ok:true,message:"Owner-Konto erstellt. Du kannst dich jetzt anmelden."});
  } catch(e){await client.query("ROLLBACK").catch(()=>{});if(uid)await auth.deleteUser(uid).catch(()=>{});console.error(e);res.status(500).json({error:"Owner konnte nicht erstellt werden. Benutzername eventuell bereits vergeben."});}
  finally{client.release();}
});

app.use("/api",requireFirebase);
app.get("/api/me",(req,res)=>res.json(publicUser(req.user)));
app.get("/api/users",requireOwner,async(_req,res)=>{const r=await pool.query("SELECT uid,username,display_name,role,active,created_at FROM app_users ORDER BY created_at DESC LIMIT 300");res.json(r.rows.map(publicUser));});
app.post("/api/users",requireOwner,async(req,res)=>{
  const username=cleanUsername(req.body?.username),password=req.body?.password,displayName=String(req.body?.displayName||username).trim().slice(0,80),role=req.body?.role==="admin"?"admin":"employee";
  if(username.length<3||!validPassword(password))return res.status(400).json({error:"Benutzername: mindestens 3 Zeichen. Passwort: mindestens 10 Zeichen."});
  let user;
  try{user=await auth.createUser({email:internalEmail(username),password,displayName});await auth.setCustomUserClaims(user.uid,{role});await pool.query("INSERT INTO app_users(uid,username,display_name,role) VALUES($1,$2,$3,$4)",[user.uid,username,displayName,role]);res.status(201).json({ok:true,message:`Konto ${username} wurde erstellt.`});}
  catch(e){if(user)await auth.deleteUser(user.uid).catch(()=>{});if(e.code==="23505"||e.code==="auth/email-already-exists")return res.status(409).json({error:"Benutzername ist bereits vergeben."});console.error(e);res.status(500).json({error:"Konto konnte nicht erstellt werden."});}
});
app.patch("/api/users/:uid",requireOwner,async(req,res)=>{
  if(req.params.uid===req.user.uid)return res.status(400).json({error:"Das eigene Konto kann hier nicht deaktiviert werden."});
  try{const active=Boolean(req.body?.active),r=await pool.query("UPDATE app_users SET active=$1 WHERE uid=$2 AND role <> 'owner' RETURNING uid",[active,req.params.uid]);if(!r.rowCount)return res.status(404).json({error:"Konto nicht gefunden."});await auth.updateUser(req.params.uid,{disabled:!active});res.json({ok:true});}
  catch(e){console.error(e);res.status(500).json({error:"Änderung fehlgeschlagen."});}
});

app.get("/api/events",async(req,res)=>{const r=await pool.query("SELECT id,title,description,starts_at,ends_at,reminder_minutes,created_at FROM calendar_events WHERE owner_uid=$1 ORDER BY starts_at",[req.user.uid]);res.json(r.rows.map(x=>({id:x.id,title:x.title,description:x.description,start:x.starts_at,end:x.ends_at,reminderMinutes:x.reminder_minutes,createdAt:asIso(x.created_at)})));});
app.post("/api/events",async(req,res)=>{
  const {title,description,start,end,reminderMinutes}=req.body||{};if(!String(title||"").trim()||!start||!end||new Date(end)<=new Date(start))return res.status(400).json({error:"Bitte gültigen Titel, Beginn und Ende angeben."});
  try{const r=await pool.query("INSERT INTO calendar_events(owner_uid,title,description,starts_at,ends_at,reminder_minutes) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,title,description,starts_at,ends_at,reminder_minutes,created_at",[req.user.uid,String(title).trim().slice(0,150),String(description||"").slice(0,2000),new Date(start),new Date(end),Math.max(0,Math.min(10080,Number(reminderMinutes)||0))]);const x=r.rows[0];res.status(201).json({id:x.id,title:x.title,description:x.description,start:x.starts_at,end:x.ends_at,reminderMinutes:x.reminder_minutes,createdAt:asIso(x.created_at)});}
  catch(e){console.error(e);res.status(500).json({error:"Termin konnte nicht gespeichert werden."});}
});
app.delete("/api/events/:id",async(req,res)=>{const r=await pool.query("DELETE FROM calendar_events WHERE id=$1 AND owner_uid=$2",[req.params.id,req.user.uid]);res.json({ok:true,deleted:r.rowCount>0});});

app.get("/api/folders",async(req,res)=>{const r=await pool.query("SELECT id,name,parent_id,created_at FROM folders WHERE owner_uid=$1 ORDER BY name",[req.user.uid]);res.json(r.rows.map(x=>({id:x.id,name:x.name,parentId:x.parent_id,createdAt:asIso(x.created_at)})));});
app.post("/api/folders",async(req,res)=>{
  const name=String(req.body?.name||"").trim().slice(0,80),parentId=req.body?.parentId||null;if(!name)return res.status(400).json({error:"Ordnername fehlt."});
  try{if(parentId){const p=await pool.query("SELECT id FROM folders WHERE id=$1 AND owner_uid=$2",[parentId,req.user.uid]);if(!p.rowCount)return res.status(404).json({error:"Übergeordneter Ordner nicht gefunden."});}const r=await pool.query("INSERT INTO folders(owner_uid,name,parent_id) VALUES($1,$2,$3) RETURNING id,name,parent_id,created_at",[req.user.uid,name,parentId]);const x=r.rows[0];res.status(201).json({id:x.id,name:x.name,parentId:x.parent_id,createdAt:asIso(x.created_at)});}
  catch(e){console.error(e);res.status(500).json({error:"Ordner konnte nicht erstellt werden."});}
});
app.delete("/api/folders/:id",async(req,res)=>{
  const check=await pool.query("SELECT id FROM folders WHERE id=$1 AND owner_uid=$2",[req.params.id,req.user.uid]);if(!check.rowCount)return res.status(404).json({error:"Ordner nicht gefunden."});
  const children=await pool.query("SELECT (SELECT count(*) FROM folders WHERE parent_id=$1)+(SELECT count(*) FROM stored_files WHERE folder_id=$1) AS count",[req.params.id]);if(Number(children.rows[0].count)>0)return res.status(409).json({error:"Ordner ist nicht leer."});
  await pool.query("DELETE FROM folders WHERE id=$1 AND owner_uid=$2",[req.params.id,req.user.uid]);res.json({ok:true});
});

app.get("/api/storage",async(req,res)=>{
  try{
    const r=await pool.query("SELECT COALESCE(SUM(size_bytes),0)::text AS used_bytes FROM stored_files");
    const used=Number(r.rows[0].used_bytes||0);
    res.json({usedBytes:used,quotaBytes:STORAGE_QUOTA_BYTES,availableBytes:Math.max(0,STORAGE_QUOTA_BYTES-used),percent:Math.min(100,used/STORAGE_QUOTA_BYTES*100)});
  }catch(e){console.error(e);res.status(500).json({error:"Speicherstatus konnte nicht geladen werden."});}
});
app.get("/api/files",async(req,res)=>{const r=await pool.query("SELECT id,name,folder_id,size_bytes,mime_type,created_at FROM stored_files WHERE owner_uid=$1 ORDER BY created_at DESC",[req.user.uid]);res.json(r.rows.map(x=>({id:x.id,name:x.name,folderId:x.folder_id,size:Number(x.size_bytes),type:x.mime_type,createdAt:asIso(x.created_at)})));});
app.post("/api/files",upload.single("file"),async(req,res)=>{
  if(!s3)return res.status(503).json({error:"Railway Object Storage ist nicht konfiguriert."});if(!req.file)return res.status(400).json({error:"Keine Datei ausgewählt."});
  const folderId=req.body.folderId||null;
  try{
    const usage=await pool.query("SELECT COALESCE(SUM(size_bytes),0)::text AS used_bytes FROM stored_files");
    const used=Number(usage.rows[0].used_bytes||0);
    if(used+req.file.size>STORAGE_QUOTA_BYTES)return res.status(413).json({error:"Der gemeinsame Speicher von 500 GB ist voll. Bitte lösche zuerst nicht benötigte Dateien."});
    if(folderId){const f=await pool.query("SELECT id FROM folders WHERE id=$1 AND owner_uid=$2",[folderId,req.user.uid]);if(!f.rowCount)return res.status(404).json({error:"Zielordner nicht gefunden."});}
    const id=crypto.randomUUID(),safeName=path.basename(req.file.originalname).replace(/[\r\n]/g,"_").slice(0,220),key=`users/${req.user.uid}/${id}`;
    await s3.send(new PutObjectCommand({Bucket:bucket,Key:key,Body:req.file.buffer,ContentType:req.file.mimetype||"application/octet-stream"}));
    const r=await pool.query("INSERT INTO stored_files(id,owner_uid,folder_id,name,object_key,size_bytes,mime_type) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,name,folder_id,size_bytes,mime_type,created_at",[id,req.user.uid,folderId,safeName,key,req.file.size,req.file.mimetype||"application/octet-stream"]);
    const x=r.rows[0];res.status(201).json({id:x.id,name:x.name,folderId:x.folder_id,size:Number(x.size_bytes),type:x.mime_type,createdAt:asIso(x.created_at)});
  }catch(e){console.error(e);res.status(500).json({error:"Datei konnte nicht gespeichert werden."});}
});
app.get("/api/files/:id/download",async(req,res)=>{
  try{const r=await pool.query("SELECT name,object_key,mime_type FROM stored_files WHERE id=$1 AND owner_uid=$2",[req.params.id,req.user.uid]);if(!r.rowCount)return res.status(404).json({error:"Datei nicht gefunden."});const f=r.rows[0],url=await getSignedUrl(s3,new GetObjectCommand({Bucket:bucket,Key:f.object_key,ResponseContentDisposition:`attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,ResponseContentType:f.mime_type}),{expiresIn:300});res.json({url});}
  catch(e){console.error(e);res.status(500).json({error:"Download konnte nicht vorbereitet werden."});}
});
app.delete("/api/files/:id",async(req,res)=>{
  try{const r=await pool.query("DELETE FROM stored_files WHERE id=$1 AND owner_uid=$2 RETURNING object_key",[req.params.id,req.user.uid]);if(!r.rowCount)return res.status(404).json({error:"Datei nicht gefunden."});await s3.send(new DeleteObjectCommand({Bucket:bucket,Key:r.rows[0].object_key}));res.json({ok:true});}
  catch(e){console.error(e);res.status(500).json({error:"Datei konnte nicht gelöscht werden."});}
});

for(const asset of ["app.js","styles.css","icon.svg","manifest.webmanifest","sw.js"])app.get("/"+asset,(_req,res)=>res.sendFile(path.join(ROOT,asset)));
app.get("/download",(_req,res)=>res.sendFile(path.join(ROOT,"website","index.html")));
app.get("/setup",(_req,res)=>res.sendFile(path.join(ROOT,"index.html")));
app.get("/",(_req,res)=>res.sendFile(path.join(ROOT,"index.html")));
app.get("*",(_req,res)=>res.status(404).send("Nicht gefunden"));

async function bootstrapConfiguredOwner(){
  const username=cleanUsername(process.env.BOOTSTRAP_OWNER_USERNAME),password=process.env.BOOTSTRAP_OWNER_PASSWORD;
  if(!firebaseReady||!pool||!username||!password)return;
  const exists=await pool.query("SELECT uid FROM app_users WHERE role='owner' AND username=$1 LIMIT 1",[username]);
  let user;
  try{
    const displayName=process.env.BOOTSTRAP_OWNER_DISPLAY_NAME||"Owner";
    if(exists.rowCount){
      await auth.updateUser(exists.rows[0].uid,{password,displayName,disabled:false});
      await auth.setCustomUserClaims(exists.rows[0].uid,{role:"owner"});
      console.log("Configured Owner account credentials refreshed.");
      return;
    }
    const otherOwner=await pool.query("SELECT uid FROM app_users WHERE role='owner' LIMIT 1");
    if(otherOwner.rowCount){console.warn("A different Owner account already exists; bootstrap skipped.");return;}
    user=await auth.createUser({email:internalEmail(username),password,displayName});
    await auth.setCustomUserClaims(user.uid,{role:"owner"});
    await pool.query("INSERT INTO app_users(uid,username,display_name,role) VALUES($1,$2,$3,'owner')",[user.uid,username,displayName]);
    console.log("Initial Owner account provisioned.");
  }catch(e){if(user)await auth.deleteUser(user.uid).catch(()=>{});console.error("Owner bootstrap failed:",e.message);}
}
(async()=>{try{await initDatabase();console.log("PostgreSQL schema ready.");await bootstrapConfiguredOwner();}catch(e){console.error("Database initialization failed:",e.message);}app.listen(PORT,()=>console.log("Planer & Speicher läuft auf Port "+PORT));})();
