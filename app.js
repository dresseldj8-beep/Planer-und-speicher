import { initializeApp } from "https://www.gstatic.com/firebasejs/11.1.0/firebase-app.js";
import { getAuth, signInWithEmailAndPassword, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.1.0/firebase-auth.js";
import { getFirestore, collection, addDoc, getDocs, query, orderBy, where, deleteDoc, doc, serverTimestamp } from "https://www.gstatic.com/firebasejs/11.1.0/firebase-firestore.js";
import { getStorage, ref, uploadBytes, getDownloadURL, deleteObject } from "https://www.gstatic.com/firebasejs/11.1.0/firebase-storage.js";

const $ = id => document.getElementById(id);
const state = { user:null, profile:null, db:null, storage:null, auth:null, month:new Date(), events:[], folders:[], files:[], folder:null, reminders:new Set() };
const toast = msg => { $("toast").textContent=msg; $("toast").classList.add("show"); setTimeout(()=>$("toast").classList.remove("show"),2800); };
const api = async (path, options={}) => {
  const token = state.user ? await state.user.getIdToken() : "";
  const res = await fetch(path,{...options,headers:{"Content-Type":"application/json",...(token?{Authorization:`Bearer ${token}`} : {}),...(options.headers||{})}});
  const data = await res.json().catch(()=>({}));
  if(!res.ok) throw new Error(data.error || "Ein Fehler ist aufgetreten.");
  return data;
};
const show = id => { ["authView","setupView","appView"].forEach(x=>$(x).classList.toggle("hidden",x!==id)); };
const escapeHtml = s => String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
function setupFirebase(config){
  if(!config.apiKey || !config.projectId) throw new Error("Firebase-Web-Konfiguration fehlt. Bitte Railway-Variablen eintragen.");
  const app=initializeApp(config); state.auth=getAuth(app); state.db=getFirestore(app); state.storage=getStorage(app);
}
async function initialize(){
  try { const config=await (await fetch("/api/config")).json(); setupFirebase(config); }
  catch(e){ $("authError").textContent=e.message; }
}
$("loginForm").addEventListener("submit",async e=>{
  e.preventDefault(); $("authError").textContent="";
  try { const {email}=await api("/api/login-email",{method:"POST",body:JSON.stringify({username:$("loginUsername").value})});
    await signInWithEmailAndPassword(state.auth,email,$("loginPassword").value);
  } catch(err){ $("authError").textContent=err.message; }
});
$("setupForm").addEventListener("submit",async e=>{
  e.preventDefault(); $("setupError").textContent="";
  try { await api("/api/bootstrap-owner",{method:"POST",body:JSON.stringify({setupSecret:$("setupSecret").value,username:$("setupUsername").value,password:$("setupPassword").value,displayName:$("setupDisplayName").value})});
    toast("Owner-Konto erstellt. Du kannst dich jetzt anmelden."); location.href="/";
  } catch(err){ $("setupError").textContent=err.message; }
});
if(location.pathname==="/setup"){ show("setupView"); }
$("logoutBtn").addEventListener("click",()=>signOut(state.auth));
onAuthStateChanged?.; // Auth listener is attached after Firebase initializes below.

function page(name){
  ["calendar","files","team"].forEach(p=>$(`${p}Page`).classList.toggle("hidden",p!==name));
  document.querySelectorAll(".nav-item").forEach(b=>b.classList.toggle("active",b.dataset.page===name));
  $("pageTitle").textContent=({calendar:"Kalender",files:"Dateien & Ordner",team:"Teamverwaltung"})[name];
  if(name==="files") loadFiles(); if(name==="team") loadTeam();
}
document.querySelectorAll(".nav-item").forEach(b=>b.addEventListener("click",()=>page(b.dataset.page)));
async function enterApp(user){
  state.user=user;
  try {
    state.profile=await api("/api/me");
    show("appView"); $("profileName").textContent=state.profile.displayName||state.profile.username;
    $("profileRole").textContent=({owner:"Owner",admin:"Administrator",employee:"Mitarbeiter"})[state.profile.role]||"Teammitglied";
    $("avatar").textContent=(state.profile.displayName||state.profile.username||"P")[0].toUpperCase();
    document.querySelectorAll(".owner-only").forEach(x=>x.classList.toggle("hidden",!["owner","admin"].includes(state.profile.role)));
    $("dateLabel").textContent=new Intl.DateTimeFormat("de-DE",{dateStyle:"full"}).format(new Date()).toUpperCase();
    await loadEvents(); page("calendar"); askNotificationPermission();
  } catch(e){ await signOut(state.auth); show("authView"); $("authError").textContent=e.message; }
}
function askNotificationPermission(){ if("Notification" in window && Notification.permission==="default") Notification.requestPermission().catch(()=>{}); }
async function loadEvents(){
  const snap=await getDocs(query(collection(state.db,"events"),orderBy("start","asc")));
  state.events=snap.docs.map(d=>({id:d.id,...d.data()})); renderCalendar(); renderUpcoming(); scheduleReminders();
}
const fmtDate=(d,opts={dateStyle:"medium",timeStyle:"short"})=>new Intl.DateTimeFormat("de-DE",opts).format(d instanceof Date?d:d.toDate());
function renderCalendar(){
  const y=state.month.getFullYear(),m=state.month.getMonth();
  $("monthLabel").textContent=new Intl.DateTimeFormat("de-DE",{month:"long",year:"numeric"}).format(state.month);
  const first=new Date(y,m,1), start=new Date(y,m,1-first.getDay()+1), today=new Date();
  const names=["Mo","Di","Mi","Do","Fr","Sa","So"];
  let html=names.map(n=>`<div class="day-name">${n}</div>`).join("");
  for(let i=0;i<42;i++){const d=new Date(start);d.setDate(start.getDate()+i);const key=d.toDateString();
    const events=state.events.filter(ev=>ev.start?.toDate && ev.start.toDate().toDateString()===key);
    html+=`<div class="day-cell ${d.getMonth()!==m?"outside":""} ${d.toDateString()===today.toDateString()?"today":""}"><div class="day-number">${d.getDate()}</div>${events.slice(0,3).map(ev=>`<span class="event-chip" title="${escapeHtml(ev.title)}">${escapeHtml(ev.title)}</span>`).join("")}${events.length>3?`<small>+${events.length-3}</small>`:""}</div>`;
  }
  $("calendarGrid").innerHTML=html;
}
function renderUpcoming(){
  const upcoming=state.events.filter(e=>e.start?.toDate && e.start.toDate()>=new Date()).slice(0,8);
  $("eventList").innerHTML=upcoming.length?upcoming.map(e=>{const d=e.start.toDate();return `<div class="event-row"><div class="event-date"><b>${d.getDate()}</b><small>${new Intl.DateTimeFormat("de-DE",{month:"short"}).format(d)}</small></div><div class="event-info"><b>${escapeHtml(e.title)}</b><small>${fmtDate(d)}${e.description?" · "+escapeHtml(e.description):""}</small></div><button data-delete-event="${e.id}" title="Termin löschen">Löschen</button></div>`}).join(""):'<div class="empty">Keine anstehenden Termine.</div>';
}
$("eventList").addEventListener("click",async e=>{const id=e.target.dataset.deleteEvent;if(!id)return;try{await deleteDoc(doc(state.db,"events",id));toast("Termin gelöscht.");loadEvents();}catch(err){toast(err.message);}});
$("prevMonth").onclick=()=>{state.month.setMonth(state.month.getMonth()-1);renderCalendar();};
$("nextMonth").onclick=()=>{state.month.setMonth(state.month.getMonth()+1);renderCalendar();};
$("todayBtn").onclick=()=>{state.month=new Date();renderCalendar();};
$("addEventBtn").onclick=()=>{$("eventForm").reset();const now=new Date();now.setMinutes(now.getMinutes()-now.getTimezoneOffset());const start=now.toISOString().slice(0,16);$("eventStart").value=start;const end=new Date(now.getTime()+3600000);$("eventEnd").value=end.toISOString().slice(0,16);$("eventDialog").showModal();};
$("eventForm").addEventListener("submit",async e=>{
  e.preventDefault();const start=new Date($("eventStart").value),end=new Date($("eventEnd").value);
  if(end<=start){$("eventError").textContent="Das Ende muss nach dem Beginn liegen.";return;}
  try{await addDoc(collection(state.db,"events"),{title:$("eventTitle").value.trim(),description:$("eventDescription").value.trim(),start,end,reminderMinutes:Number($("eventReminder").value),ownerUid:state.user.uid,createdAt:serverTimestamp()});$("eventDialog").close();toast("Termin gespeichert.");await loadEvents();}
  catch(err){$("eventError").textContent=err.message;}
});
function scheduleReminders(){
  if(!("Notification" in window)||Notification.permission!=="granted")return;
  const now=Date.now();
  state.events.forEach(e=>{if(!e.start?.toDate)return;const at=e.start.toDate().getTime()-(Number(e.reminderMinutes)||0)*60000;const key=e.id+":"+at;if(!e.reminderMinutes||at<now||state.reminders.has(key))return;state.reminders.add(key);setTimeout(()=>{if(Notification.permission==="granted")new Notification("Anstehender Termin",{body:e.title});},Math.min(at-now,2147480000));});
}
async function loadFiles(){
  const [folders,files]=await Promise.all([getDocs(query(collection(state.db,"folders"),orderBy("name"))),getDocs(query(collection(state.db,"files"),orderBy("createdAt","desc")))]);
  state.folders=folders.docs.map(d=>({id:d.id,...d.data()}));state.files=files.docs.map(d=>({id:d.id,...d.data()}));renderFiles();
}
function renderFiles(){
  const folders=state.folders.filter(f=>(f.parentId||null)===(state.folder||null));
  const files=state.files.filter(f=>(f.folderId||null)===(state.folder||null));
  $("breadcrumb").textContent=state.folder?"Ordner / "+(state.folders.find(f=>f.id===state.folder)?.name||"Dateien"):"Alle Dateien";
  const fhtml=folders.map(f=>`<div class="file-row"><div class="file-icon">📁</div><div class="file-meta"><b>${escapeHtml(f.name)}</b><small>Ordner</small></div><button data-open-folder="${f.id}">Öffnen</button><button data-delete-folder="${f.id}">Löschen</button></div>`).join("");
  const filesHtml=files.map(f=>`<div class="file-row"><div class="file-icon">📄</div><div class="file-meta"><b>${escapeHtml(f.name)}</b><small>${(f.size/1024/1024).toFixed(2)} MB · ${f.createdAt?.toDate?fmtDate(f.createdAt.toDate()):"Datei"}</small></div><button data-download="${f.id}">Download</button><button data-delete-file="${f.id}">Löschen</button></div>`).join("");
  $("fileList").innerHTML=fhtml+filesHtml||'<div class="empty">Dieser Ordner ist noch leer.</div>';
}
$("newFolderBtn").onclick=()=>{$("folderForm").reset();$("folderDialog").showModal();};
$("folderForm").addEventListener("submit",async e=>{e.preventDefault();try{await addDoc(collection(state.db,"folders"),{name:$("folderName").value.trim(),parentId:state.folder,ownerUid:state.user.uid,createdAt:serverTimestamp()});$("folderDialog").close();toast("Ordner erstellt.");loadFiles();}catch(err){toast(err.message);}});
$("fileList").addEventListener("click",async e=>{
  const t=e.target;
  if(t.dataset.openFolder){state.folder=t.dataset.openFolder;renderFiles();return;}
  if(t.dataset.deleteFolder){const id=t.dataset.deleteFolder;if(state.files.some(f=>f.folderId===id)||state.folders.some(f=>f.parentId===id)){toast("Ordner ist nicht leer. Bitte zuerst Inhalte entfernen.");return;}if(confirm("Ordner wirklich löschen?")){await deleteDoc(doc(state.db,"folders",id));loadFiles();}return;}
  if(t.dataset.download){const f=state.files.find(x=>x.id===t.dataset.download);if(f){const a=document.createElement("a");a.href=f.url;a.download=f.name;a.target="_blank";a.click();}return;}
  if(t.dataset.deleteFile){const f=state.files.find(x=>x.id===t.dataset.deleteFile);if(f&&confirm(`Datei ${f.name} löschen?`)){try{await deleteObject(ref(state.storage,f.storagePath));await deleteDoc(doc(state.db,"files",f.id));toast("Datei gelöscht.");loadFiles();}catch(err){toast(err.message);}}}
});
$("fileInput").addEventListener("change",async e=>{
  for(const file of [...e.target.files]){try{const id=crypto.randomUUID(),storagePath=`user-files/${state.user.uid}/${id}-${file.name.replace(/[\\/]/g,"_")}`;await uploadBytes(ref(state.storage,storagePath),file);const url=await getDownloadURL(ref(state.storage,storagePath));await addDoc(collection(state.db,"files"),{name:file.name,size:file.size,type:file.type,url,storagePath,folderId:state.folder,ownerUid:state.user.uid,createdAt:serverTimestamp()});toast(`${file.name} hochgeladen.`);}catch(err){toast(`${file.name}: ${err.message}`);}}
  e.target.value="";loadFiles();
});
async function loadTeam(){
  try{const users=await api("/api/users");$("teamList").innerHTML=users.map(u=>`<div class="team-person"><div class="avatar">${escapeHtml((u.displayName||u.username)[0].toUpperCase())}</div><div><b>${escapeHtml(u.displayName||u.username)}</b><small>@${escapeHtml(u.username)} · ${u.role==="owner"?"Owner":u.role==="admin"?"Admin":"Mitarbeiter"}</small></div>${u.role!=="owner"?`<button data-toggle-user="${u.uid}" data-active="${u.active}">${u.active?"Deaktivieren":"Aktivieren"}</button>`:""}</div>`).join("")||"Noch keine Teammitglieder.";}
  catch(e){$("teamList").textContent=e.message;}
}
$("createUserForm").addEventListener("submit",async e=>{e.preventDefault();$("createUserError").textContent="";try{const result=await api("/api/users",{method:"POST",body:JSON.stringify({username:$("newUsername").value,displayName:$("newDisplayName").value,password:$("newPassword").value,role:$("newRole").value})});toast(result.message);e.target.reset();loadTeam();}catch(err){$("createUserError").textContent=err.message;}});
$("teamList").addEventListener("click",async e=>{const uid=e.target.dataset.toggleUser;if(!uid)return;try{await api(`/api/users/${uid}`,{method:"PATCH",body:JSON.stringify({active:e.target.dataset.active!=="true"})});loadTeam();}catch(err){toast(err.message);}});
document.querySelectorAll("[data-close]").forEach(b=>b.addEventListener("click",()=>$(b.dataset.close).close()));
initialize().then(()=>{if(state.auth)onAuthStateChanged(state.auth,user=>user?enterApp(user):show(location.pathname==="/setup"?"setupView":"authView"));});
if("serviceWorker" in navigator)navigator.serviceWorker.register("/sw.js").catch(()=>{});
