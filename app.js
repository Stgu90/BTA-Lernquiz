/* BTA Lernquiz – Live-Battle ohne Anmeldung, Solo-Training, mehrere Kurse.
   Fragen liegen in data/*.json, die Live-Verbindung läuft über Supabase Realtime
   (Broadcast + Presence). Mit ?local=1 wird stattdessen BroadcastChannel genutzt (Test im selben Browser). */
(() => {
"use strict";

const CFG = window.QUIZ_CONFIG || {};
const params = new URLSearchParams(location.search);
const LOCAL = params.has("local");
const $app = document.getElementById("app");
const $conn = document.getElementById("conn");
const COLORS = ["var(--c0)", "var(--c1)", "var(--c2)", "var(--c3)"];
const LETTERS = ["A", "B", "C", "D"];

/* ---------- Hilfen ---------- */
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} }
};
/* Kurs-Zugang: ?kurs=hr-ops bzw. ?kurs=ld legt dieses Gerät auf einen Kurs fest, ?kurs=alle hebt das auf. */
(() => { const k = params.get("kurs"); if (!k) return; if (k === "alle") store.del("btaq-kurs"); else store.set("btaq-kurs", k); })();
const LOCK = store.get("btaq-kurs", null);
const inR = (c, q, rid) => q.round === rid || ((c.rounds.find(r => r.id === rid) || {}).pick || []).includes(q.id);
const fmt = n => Math.round(n).toLocaleString("de-DE");
function setConn(state, text) {
  $conn.hidden = !state;
  $conn.className = "conn " + (state || "");
  $conn.textContent = text || "";
}
/* Punkte: 100 für richtig, bis zu 50 Tempo-Bonus (in 10er-Schritten nach Restzeit),
   10 Serien-Bonus je vorheriger richtiger Antwort in Folge (höchstens 30). */
const HINT_COST = 50;
const rulesText = speedOn => "Richtig: 100 Punkte" + (speedOn ? " · Tempo-Bonus bis 50 (je schneller, desto mehr)" : "") +
  " · Serien-Bonus +10 pro Treffer in Folge, höchstens 30 · Hinweis aufdecken: −50 Punkte bei dieser Frage" + (speedOn ? "" : " · Tempo zählt in diesem Spiel nicht") + ".";
const RULES = rulesText(true);
function points(correct, ms, durMs, streakBefore, speedOn = true, hint = false) {
  if (!correct) return {base: 0, speed: 0, streak: 0, hint: 0, total: 0};
  const left = Math.max(0, durMs - ms);
  const speed = speedOn && durMs > 0 ? Math.min(50, Math.max(0, Math.round(5 * left / durMs) * 10)) : 0;
  const streak = Math.min(30, streakBefore * 10);
  const minus = hint ? HINT_COST : 0;
  return {base: 100, speed, streak, hint: minus, total: Math.max(0, 100 + speed + streak - minus)};
}
const breakdown = p => p.base ? `${p.base} richtig${p.speed ? " + " + p.speed + " Tempo" : ""}${p.streak ? " + " + p.streak + " Serie" : ""}${p.hint ? " − " + p.hint + " Hinweis" : ""}` : "";
/* Bedenkzeit: aus den Daten (t), sonst aus der Textlänge; Faktor je nach Modus */
function baseSeconds(q) {
  if (q.t) return q.t;
  const words = (q.q + " " + q.o.join(" ")).split(/\s+/).length;
  return Math.min(120, Math.max(45, Math.round((30 + words * 0.6) / 5) * 5));
}
const TIME_MODES = {normal: 1, long: 1.5, none: 0};
const durFor = (q, mode) => mode === "none" ? 0 : Math.round(baseSeconds(q) * (TIME_MODES[mode] || 1) / 5) * 5;
const hintBox = (q, shown) => q.h ? (shown
  ? `<section class="fb neutral"><p><strong>Hinweis:</strong> ${esc(q.h)}</p></section>`
  : `<div class="row"><button class="btn" id="hint-btn">Hinweis aufdecken (−${HINT_COST} Punkte)</button></div>`) : "";

/* ---------- Daten ---------- */
let COURSES = null;
const courseCache = {};
async function loadCourses() {
  if (COURSES) return COURSES;
  const r = await fetch("data/courses.json", {cache: "no-cache"});
  const all = await r.json();
  const mine = LOCK ? all.filter(c => c.id === LOCK) : [];
  COURSES = mine.length ? mine : all;
  if (mine.length) { const sub = document.querySelector(".brand-sub"); if (sub) sub.textContent = "Lernquiz · " + mine[0].title; }
  return COURSES;
}
async function loadCourse(id) {
  if (courseCache[id]) return courseCache[id];
  const meta = (await loadCourses()).find(c => c.id === id);
  if (!meta) throw new Error("Kurs nicht gefunden: " + id);
  const r = await fetch(meta.file, {cache: "no-cache"});
  const c = await r.json();
  c.byId = Object.fromEntries(c.questions.map(q => [q.id, q]));
  courseCache[id] = c;
  return c;
}

/* ---------- Transport: Supabase Realtime oder lokal ---------- */
let sbClient = null;
function transport(pin, key, onStatus) {
  const handlers = {};
  let peersCb = () => {};
  const on = (ev, cb) => { (handlers[ev] = handlers[ev] || []).push(cb); };
  const fire = (ev, p) => (handlers[ev] || []).forEach(cb => { try { cb(p); } catch (e) { console.error(e); } });

  if (LOCAL) {
    const bc = new BroadcastChannel("btaquiz-" + pin);
    const peers = new Map(); let me = null, hb = 0;
    const emitPeers = () => peersCb([...peers.values()].map(p => p.meta));
    const announce = () => { if (me) bc.postMessage({t: "pres", key, meta: me}); };
    bc.onmessage = ({data}) => {
      if (data.t === "b") fire(data.ev, data.p);
      else if (data.t === "pres") { peers.set(data.key, {meta: data.meta, at: Date.now()}); emitPeers(); }
      else if (data.t === "pres-req") announce();
      else if (data.t === "leave") { peers.delete(data.key); emitPeers(); }
    };
    hb = setInterval(() => {
      announce();
      const now = Date.now(); let ch = false;
      for (const [k, v] of peers) if (now - v.at > 7000) { peers.delete(k); ch = true; }
      if (ch) emitPeers();
    }, 2000);
    setTimeout(() => { onStatus("ok"); bc.postMessage({t: "pres-req"}); }, 50);
    addEventListener("pagehide", () => bc.postMessage({t: "leave", key}));
    return {
      on, onPeers(cb) { peersCb = cb; },
      send(ev, p) { bc.postMessage({t: "b", ev, p}); },
      track(meta) { me = meta; announce(); },
      close() { clearInterval(hb); bc.postMessage({t: "leave", key}); bc.close(); }
    };
  }

  if (!sbClient) {
    sbClient = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, {
      auth: {persistSession: false, autoRefreshToken: false},
      realtime: {params: {eventsPerSecond: 20}}
    });
  }
  const ch = sbClient.channel("btaquiz-" + pin, {config: {broadcast: {self: false}, presence: {key}}});
  let meta = null, joined = false;
  ch.on("presence", {event: "sync"}, () => {
    const st = ch.presenceState();
    peersCb(Object.values(st).map(list => list[list.length - 1]).filter(Boolean));
  });
  ["state", "hello", "answer"].forEach(ev => ch.on("broadcast", {event: ev}, msg => fire(ev, msg.payload)));
  ch.subscribe(async status => {
    if (status === "SUBSCRIBED") {
      joined = true; onStatus("ok");
      if (meta) { try { await ch.track(meta); } catch (e) { console.warn(e); } }
    } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
      joined = false; onStatus("bad");
    } else if (status === "CLOSED") { joined = false; }
  });
  return {
    on,
    onPeers(cb) { peersCb = cb; },
    send(ev, p) { return ch.send({type: "broadcast", event: ev, payload: p}); },
    track(m) { meta = m; if (joined) ch.track(m).catch(e => console.warn(e)); },
    close() { try { sbClient.removeChannel(ch); } catch {} }
  };
}

/* ---------- Router ---------- */
let cleanup = null;
function go(view, arg) {
  if (cleanup) { try { cleanup(); } catch {} cleanup = null; }
  setConn(null);
  window.scrollTo(0, 0);
  ({start: viewStart, join: viewJoin, solo: viewSoloCourse, host: viewHostSetup}[view] || viewStart)(arg);
}

/* ---------- Start ---------- */
async function viewStart(err) {
  const pinParam = (params.get("pin") || "").replace(/\D/g, "").slice(0, 6);
  const saved = store.get(HOST_KEY, null);
  const resumable = saved && saved.phase !== "end" && Date.now() - saved.updated < 12 * 3600 * 1000;
  $app.innerHTML = `
    ${resumable ? `<section class="card" style="border-left:6px solid var(--red)">
      <h2>Dein Spiel läuft noch</h2>
      <p class="muted">PIN ${esc(saved.pin)} · ${esc(saved.title)} · ${saved.phase === "lobby" ? "noch nicht gestartet" : "Frage " + (saved.qi + 1) + " von " + saved.list.length} · ${Object.keys(saved.players).length} Mitspielende</p>
      <div class="row"><button class="btn primary" id="b-resume">Als Spielleitung fortsetzen</button></div>
    </section>` : ""}
    <section class="card">
      <h1>Mitspielen</h1>
      <p class="muted">Gib die Spiel-PIN aus der Präsentation und einen Spitznamen ein. Ein Konto brauchst du nicht.</p>
      <form id="f-join" class="grid2" autocomplete="off">
        <label class="field">Spiel-PIN<input id="in-pin" class="pin-input" inputmode="numeric" maxlength="6" value="${esc(pinParam)}" placeholder="000000" required></label>
        <label class="field">Spitzname<input id="in-nick" maxlength="20" value="${esc(store.get("btaq-nick", ""))}" placeholder="z. B. Lena" required></label>
        <div class="row"><button class="btn primary big" type="submit">Beitreten</button></div>
      </form>
      ${err ? `<p class="err">${esc(err)}</p>` : ""}
    </section>
    <section class="grid2">
      <div class="card">
        <h2>Allein üben</h2>
        <p class="muted">Runden in deinem Tempo. Falsch beantwortete Fragen kannst du gezielt wiederholen.</p>
        <div class="row"><button class="btn" id="b-solo">Zum Training</button></div>
      </div>
      <div class="card">
        <h2>Spiel leiten</h2>
        <p class="muted">Für Dozierende: Runde wählen, PIN zeigen, Fragen steuern.</p>
        <div class="row"><button class="btn" id="b-host">Neues Live-Spiel</button></div>
      </div>
    </section>
    <p class="foot">Ohne Anmeldung, ohne Tracking. Gespeichert wird nur dein Spitzname im Spiel und dein Trainingsstand in diesem Browser.</p>`;
  document.getElementById("f-join").onsubmit = e => {
    e.preventDefault();
    const pin = document.getElementById("in-pin").value.replace(/\D/g, "");
    const nick = document.getElementById("in-nick").value.trim().slice(0, 20);
    if (pin.length !== 6) return viewStart("Die PIN hat sechs Ziffern.");
    if (!nick) return viewStart("Bitte gib einen Spitznamen ein.");
    store.set("btaq-nick", nick);
    go("join", {pin, nick});
  };
  document.getElementById("b-solo").onclick = () => go("solo");
  if (resumable) document.getElementById("b-resume").onclick = () => hostRun(saved);
  document.getElementById("b-host").onclick = () => go("host");
}

/* ======================================================================
   SPIELERIN
   ====================================================================== */
function viewJoin({pin, nick}) {
  // pro Browser-Tab eindeutig, übersteht ein Neuladen der Seite
  const pidKey = "btaq-pid-" + pin;
  let pid = null;
  try { pid = sessionStorage.getItem(pidKey); } catch {}
  if (!pid) { pid = uid(); try { sessionStorage.setItem(pidKey, pid); } catch {} }
  const P = {pin, nick, pid, hostId: null, st: null, sentFor: null, myChoice: null, seq: 0, deadline: 0, raf: 0, lastSeen: 0, hist: {}, histGame: null};
  const histKey = gid => "btaq-hist-" + pin + "-" + gid;
  const loadHist = gid => { if (P.histGame === gid) return; P.histGame = gid; try { P.hist = JSON.parse(sessionStorage.getItem(histKey(gid)) || "{}"); } catch { P.hist = {}; } };
  const saveHist = () => { try { sessionStorage.setItem(histKey(P.histGame), JSON.stringify(P.hist)); } catch {} };
  const sendAnswer = st => tx.send("answer", {pid, nick, qi: st.qi, choice: P.myChoice, hint: P.hint, gameId: st.gameId, n: P.seq});
  setConn("", "Verbinde …");
  const tx = transport(pin, pid, s => setConn(s, s === "ok" ? "Verbunden" : "Verbindung gestört"));
  tx.track({pid, nick, role: "player"});
  tx.on("state", st => {
    if (!st || !st.hostId) return;
    if (P.hostId && st.hostId !== P.hostId && st.phase !== "lobby") return;
    P.hostId = st.hostId; P.lastSeen = Date.now();
    const changed = !P.st || P.st.phase !== st.phase || P.st.qi !== st.qi || P.st.gameId !== st.gameId;
    if (P.st && P.st.gameId !== st.gameId) { P.sentFor = null; P.myChoice = null; }
    loadHist(st.gameId);
    if (!P.st || P.st.qi !== st.qi || P.st.gameId !== st.gameId) { if (P.sentFor !== st.qi) P.myChoice = null; }
    P.st = st;
    if (st.phase === "reveal" && st.q) {
      const r = (st.results || {})[pid];
      const mine = r ? r.choice : (P.sentFor === st.qi ? P.myChoice : null);
      P.hist[st.qi] = {q: st.q.q, o: st.q.o, a: st.correct, mine, ok: r ? r.correct : false, pts: r ? r.points : 0, x: st.x || "", s: st.s || ""};
      saveHist();
    }
    if (st.phase === "question") {
      P.deadline = st.q.dur ? Date.now() + (st.remaining || 0) : Infinity;
      if (changed) P.hint = false;
      // Antwort erneut senden, falls die Spielleitung sie noch nicht bestätigt hat
      const ack = (st.acks || {})[pid];
      if (P.sentFor === st.qi && P.myChoice != null && !(ack >= P.seq)) sendAnswer(st);
    }
    if (changed) render(); else update();
  });
  const hello = () => tx.send("hello", {pid, nick});
  hello();
  const helloTimer = setInterval(() => { if (!P.st || Date.now() - P.lastSeen > 6000) hello(); }, 3000);

  function render() { SND.stop();
    cancelAnimationFrame(P.raf);
    const st = P.st;
    if (!st) {
      $app.innerHTML = `<section class="card center"><h2>Hallo ${esc(nick)}!</h2><p class="muted">Warte auf die Spielleitung … (PIN ${esc(pin)})</p>
        <p class="err hidden" id="p-nohost">Unter dieser PIN ist gerade keine Spielleitung online. Prüfe die PIN. Diese Seite verbindet sich automatisch, sobald das Spiel geöffnet wird.</p>
        <div class="row"><button class="link" id="p-back">Andere PIN eingeben</button></div></section>`;
      document.getElementById("p-back").onclick = () => go("start");
      setTimeout(() => { const e = document.getElementById("p-nohost"); if (e && !P.st) e.classList.remove("hidden"); }, 8000);
      return;
    }
    const me = (st.board || []).find(b => b.pid === pid);
    const head = `<div class="bar"><span class="chip">${esc(st.title || "")}</span><span class="chip">${esc(nick)} · ${fmt(me ? me.score : 0)} Punkte</span><button class="chip" id="p-snd" title="Ton an/aus" style="cursor:pointer;border:0">${store.get("btaq-sound", true) ? "🔊 Ton an" : "🔇 Ton aus"}</button></div>`;
    if (st.phase === "lobby") {
      $app.innerHTML = head + `<section class="card center"><h2>Du bist dabei.</h2><p class="muted">Gleich geht es los. Schau auf die geteilte Präsentation.</p><p class="small muted">${(st.players || []).length} im Spiel</p>${st.rules ? `<p class="small"><strong>So gibt es Punkte:</strong> ${esc(st.rules)}</p>` : ""}
        <p class="small">Bis die Zeit abläuft, kannst du deine Antwort noch ändern.</p>
        <div class="row"><button class="btn" id="p-test">🔊 Ton testen</button></div><p class="small muted">Kein Ton? Lautstärke prüfen; am iPhone den Stummschalter ausschalten.</p></section>`;
      soundTestUI("p-test");
    } else if (st.phase === "question") {
      const q = st.q; const answered = P.sentFor === st.qi; const open = () => Date.now() <= P.deadline + 300;
      $app.innerHTML = head + `
        <div class="bar"><span class="chip">Frage ${st.qi + 1} / ${st.total}</span>${q.dur ? `<span class="chip" id="p-left"></span>` : `<span class="chip">ohne Zeitlimit</span>`}</div>
        ${q.dur ? `<div class="timer"><i id="p-bar"></i></div>` : ""}
        <section class="card"><div class="qtext">${esc(q.q)}</div></section>
        ${answered && !P.hint ? "" : hintBox(q, P.hint)}
        <div class="answers">${q.order.map((orig, pos) => `
          <button class="ans ${answered && P.myChoice === orig ? "mine" : ""}" style="--cc:${COLORS[pos]}" data-o="${orig}">
            <span class="l">${LETTERS[pos]}</span><span>${esc(q.o[orig])}</span></button>`).join("")}</div>
        <p class="muted center" id="p-note">${answered ? (q.dur ? "Antwort gespeichert. Bis die Zeit abläuft, kannst du noch umentscheiden." : "Antwort gespeichert. Bis zur Auflösung kannst du noch umentscheiden.") : ""}</p>`;
      $app.querySelectorAll(".ans").forEach(b => b.onclick = () => {
        if (!open()) return;
        const c = Number(b.dataset.o);
        if (P.sentFor === st.qi && P.myChoice === c) return;
        P.sentFor = st.qi; P.myChoice = c; P.seq += 1;
        sendAnswer(st);
        // nur Markierung umsetzen, Timer läuft weiter
        $app.querySelectorAll(".ans").forEach(x => x.classList.toggle("mine", Number(x.dataset.o) === c));
        const hbx = document.getElementById("hint-btn"); if (hbx) hbx.parentElement.remove();
        document.getElementById("p-note").textContent = q.dur ? "Antwort gespeichert. Bis die Zeit abläuft, kannst du noch umentscheiden." : "Antwort gespeichert. Bis zur Auflösung kannst du noch umentscheiden.";
      });
      const hb = document.getElementById("hint-btn");
      if (hb) hb.onclick = () => { P.hint = true; render(); };
      let lastSec = null;
      const tick = () => {
        const left = Math.max(0, P.deadline - Date.now());
        const bar = document.getElementById("p-bar"), lab = document.getElementById("p-left");
        if (!bar || !q.dur) return;
        bar.style.width = (100 * left / (q.dur * 1000)) + "%";
        const sec = Math.ceil(left / 1000);
        lab.textContent = sec + " s";
        if (store.get("btaq-sound", true) && lastSec !== null && sec !== lastSec) SND.second(sec);
        lastSec = sec;
        if (left <= 0) {
          document.getElementById("p-note").textContent = P.sentFor === st.qi ? "Zeit abgelaufen. Deine Antwort zählt, warte auf die Auflösung." : "Zeit abgelaufen.";
          $app.querySelectorAll(".ans").forEach(b => b.disabled = true);
          return;
        }
        if (left > 0) P.raf = requestAnimationFrame(tick);
      };
      tick();
    } else if (st.phase === "reveal") {
      const q = st.q; const r = (st.results || {})[pid];
      const mine = r ? r.choice : (P.sentFor === st.qi ? P.myChoice : null);
      const ok = r ? r.correct : false;
      $app.innerHTML = head + `
        <div class="bar"><span class="chip">Frage ${st.qi + 1} / ${st.total}</span></div>
        <section class="fb ${mine == null ? "neutral" : ok ? "ok" : "no"}">
          <div class="h">${mine == null ? "Keine Antwort abgegeben" : ok ? "Richtig! +" + fmt(r.points) + " Punkte" : "Leider falsch"}</div>
          ${ok && r.parts ? `<p class="small">${esc(r.parts)}</p>` : ""}
          <p><strong>Richtig ist ${LETTERS[q.order.indexOf(st.correct)]}:</strong> ${esc(q.o[st.correct])}</p>
          <p>${esc(st.x || "")}</p>
          ${st.s ? `<p class="src">Quelle: ${esc(st.s)}</p>` : ""}
        </section>
        <section class="card"><div class="qtext" style="font-size:18px">${esc(q.q)}</div></section>`;
    } else if (st.phase === "board" || st.phase === "end") {
      const rank = (st.board || []).findIndex(b => b.pid === pid) + 1;
      $app.innerHTML = head + `
        <section class="card center">
          <h2>${st.phase === "end" ? "Spiel beendet" : "Zwischenstand"}</h2>
          ${rank ? `<div class="big-num">Platz ${rank}</div><p class="muted">${fmt(me.score)} Punkte · ${me.correct} richtig</p>` : `<p class="muted">Noch keine Punkte.</p>`}
        </section>
        <ol class="board">${(st.board || []).slice(0, 10).map(b => `<li class="${b.pid === pid ? "me" : ""}"><span>${esc(b.nick)}</span><span>${fmt(b.score)}</span></li>`).join("")}</ol>
        ${st.phase === "end" ? reviewHtml() + `<div class="row"><button class="btn" id="p-home">Zur Startseite</button><button class="btn" id="p-solo">Allein weiterüben</button></div>` : ""}`;
      const h = document.getElementById("p-home"); if (h) h.onclick = () => go("start");
      const so = document.getElementById("p-solo"); if (so) so.onclick = () => go("solo");
    }
  }
  function reviewHtml() {
    const items = Object.keys(P.hist).map(Number).sort((a, b) => a - b).map(i => [i, P.hist[i]]);
    if (!items.length) return "";
    const nOk = items.filter(([, h]) => h.ok).length;
    return `<section class="card"><h2>Deine Auswertung</h2><p class="muted">${nOk} von ${items.length} richtig. Tippe auf eine Frage für die Erklärung.</p>
      ${items.map(([i, h]) => `<details class="rv ${h.mine == null ? "neutral" : h.ok ? "ok" : "no"}">
        <summary><span class="rv-i">${h.mine == null ? "–" : h.ok ? "✓" : "✗"}</span> <strong>Frage ${i + 1}:</strong> ${esc(h.q)}</summary>
        ${h.mine == null ? `<p><em>Keine Antwort abgegeben.</em></p>` : h.ok ? "" : `<p><strong>Deine Antwort:</strong> ${esc(h.o[h.mine])}</p>`}
        <p><strong>Richtig:</strong> ${esc(h.o[h.a])}</p>
        <p class="small">${esc(h.x)}</p>${h.s ? `<p class="src">Quelle: ${esc(h.s)}</p>` : ""}</details>`).join("")}</section>`;
  }
  function update() {
    const st = P.st;
    if (st.phase === "lobby") {
      const el = $app.querySelector(".card .small"); if (el) el.textContent = (st.players || []).length + " im Spiel";
    }
  }
  const sndClick = e => {
    const b = e.target.closest && e.target.closest("#p-snd"); if (!b) return;
    const on = !store.get("btaq-sound", true); store.set("btaq-sound", on);
    b.textContent = on ? "🔊 Ton an" : "🔇 Ton aus"; if (on) SND.tick(false); else SND.stop();
  };
  $app.addEventListener("click", sndClick);
  render();
  cleanup = () => { clearInterval(helloTimer); cancelAnimationFrame(P.raf); tx.close(); $app.removeEventListener("click", sndClick); SND.stop(); };
}

/* ======================================================================
   SPIELLEITUNG
   ====================================================================== */
const HOST_KEY = "btaq-host-game";
async function viewHostSetup() {
  const courses = await loadCourses();
  const saved = store.get(HOST_KEY, null);
  const canResume = saved && saved.phase !== "end" && Date.now() - saved.updated < 12 * 3600 * 1000;
  $app.innerHTML = `
    ${canResume ? `<section class="card"><h2>Laufendes Spiel fortsetzen?</h2><p class="muted">PIN ${esc(saved.pin)} · ${esc(saved.title)} · Frage ${saved.qi + 1} von ${saved.list.length} · ${Object.keys(saved.players).length} Mitspielende</p><div class="row"><button class="btn primary" id="h-resume">Fortsetzen</button><button class="btn" id="h-discard">Verwerfen</button></div></section>` : ""}
    <section class="card">
      <h1>Neues Live-Spiel</h1>
      <label class="field">Kurs<select id="h-course">${courses.map(c => `<option value="${esc(c.id)}">${esc(c.title)}</option>`).join("")}</select></label>
      <div id="h-rounds"></div>
      <div class="grid2">
        <label class="field">Anzahl Fragen<select id="h-count"><option value="6">6 (Morgen-Check, ca. 5 Min.)</option><option value="8" selected>8</option><option value="12">12</option><option value="20">20</option><option value="0">alle ausgewählten</option></select></label>
        <label class="field">Reihenfolge<select id="h-order"><option value="mix" selected>gemischt</option><option value="seq">wie im Kurs</option></select></label>
        <label class="field">Bedenkzeit<select id="h-time"><option value="normal" selected>normal: 45 bis 120 Sekunden je nach Textlänge</option><option value="long">großzügig: 50 % mehr Zeit</option><option value="none">ohne Zeitlimit: du löst selbst auf</option></select></label>
        <label class="field">Ton bei Zeitablauf<select id="h-sound"><option value="1" selected>an: entspannte Musik, die letzten 5 Sekunden Ticken, Gong am Ende</option><option value="0">aus</option></select></label>
        <label class="field">Tempo-Bonus<select id="h-speed"><option value="1" selected>an: schnelle Antworten bringen bis zu 50 Extrapunkte</option><option value="0">aus: nur richtig zählt (z. B. bei Fristberechnungen)</option></select></label>
      </div>
      <div class="row"><button class="btn primary big" id="h-create">Spiel eröffnen</button><button class="link" id="h-back">Zurück</button></div>
      <p class="err" id="h-err"></p>
    </section>`;
  const $c = document.getElementById("h-course");
  const showRounds = async () => {
    const c = await loadCourse($c.value);
    document.getElementById("h-rounds").innerHTML = `
      <div class="field">Runden <span class="small muted">(mehrere möglich)</span></div>
      <div class="list">${c.rounds.map(r => `
        <label class="pick" style="--c:${esc(r.color)}"><input type="checkbox" value="${esc(r.id)}">
          <span><span class="k">${esc(r.label)}</span><br><span class="t">${esc(r.title)}</span><br><span class="m">${c.questions.filter(q => inR(c, q, r.id)).length} Fragen</span></span></label>`).join("")}</div>`;
  };
  $c.onchange = showRounds; await showRounds();
  document.getElementById("h-back").onclick = () => go("start");
  if (canResume) {
    document.getElementById("h-resume").onclick = () => hostRun(saved);
    document.getElementById("h-discard").onclick = () => { store.del(HOST_KEY); viewHostSetup(); };
  }
  document.getElementById("h-create").onclick = async () => {
    const c = await loadCourse($c.value);
    const sel = [...document.querySelectorAll("#h-rounds input:checked")].map(i => i.value);
    if (!sel.length) { document.getElementById("h-err").textContent = "Bitte mindestens eine Runde auswählen."; return; }
    let qs = c.questions.filter(q => sel.some(id => inR(c, q, id)));
    if (document.getElementById("h-order").value === "mix") qs = shuffle(qs);
    const n = Number(document.getElementById("h-count").value);
    if (n) qs = qs.slice(0, n);
    const rounds = c.rounds.filter(r => sel.includes(r.id));
    const title = rounds.length === 1 ? rounds[0].label + ": " + rounds[0].title : c.title + " · " + rounds.map(r => r.label).join(", ");
    const G = {
      gameId: uid(), hostId: uid(), pin: String(Math.floor(100000 + Math.random() * 900000)),
      course: c.id, title, legal: c.legal || "", list: qs.map(q => q.id),
      speed: document.getElementById("h-speed").value === "1",
      timeMode: document.getElementById("h-time").value,
      sound: document.getElementById("h-sound").value === "1",
      qi: -1, phase: "lobby", order: null, startedAt: 0, dur: 30,
      answers: {}, players: {}, results: null, updated: Date.now()
    };
    hostRun(G);
  };
}


// ---- Ton (Spielleitung und Mitspielende) ----
// Klänge werden einmal als WAV im Browser erzeugt und über <audio> abgespielt.
// Das ist robuster als reines Web Audio (z. B. iPhone mit Stummschalter, manche Bluetooth-Setups).
const SND = (() => {
  const RATE = 22050;
  // notes: [Frequenz, Start, Dauer, Lautstärke, Form, Abklingzeit]; Form: sine | tri | square | noise
  const wavBytes = (notes, len, wrap) => {
    const n = Math.floor(RATE * len), buf = new Float32Array(n);
    let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 1073741823.5 - 1;
    for (const [f, t0, d, v, type, dec] of notes) {
      const s0 = Math.floor(t0 * RATE), s1 = wrap ? Math.floor((t0 + d) * RATE) : Math.min(n, Math.floor((t0 + d) * RATE));
      for (let i = s0; i < s1; i++) {
        const t = (i - s0) / RATE, ph = 2 * Math.PI * f * t;
        const w = type === "noise" ? rnd() : type === "square" ? Math.sign(Math.sin(ph)) * 0.6 : type === "tri" ? 2 / Math.PI * Math.asin(Math.sin(ph)) : Math.sin(ph);
        const env = Math.min(1, t / 0.004) * Math.exp(-t / (dec || d / 3.5)) * Math.min(1, (s1 - i) / (0.01 * RATE));
        buf[wrap ? i % n : i] += w * v * env;
      }
    }
    let peak = 0; for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(buf[i]));
    const g = peak > 0.95 ? 0.95 / peak : 1;
    const bytes = new DataView(new ArrayBuffer(44 + n * 2));
    const str = (o, x) => [...x].forEach((c, i) => bytes.setUint8(o + i, c.charCodeAt(0)));
    str(0, "RIFF"); bytes.setUint32(4, 36 + n * 2, true); str(8, "WAVEfmt "); bytes.setUint32(16, 16, true);
    bytes.setUint16(20, 1, true); bytes.setUint16(22, 1, true); bytes.setUint32(24, RATE, true); bytes.setUint32(28, RATE * 2, true);
    bytes.setUint16(32, 2, true); bytes.setUint16(34, 16, true); str(36, "data"); bytes.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) bytes.setInt16(44 + i * 2, Math.max(-1, Math.min(1, buf[i] * g)) * 32000, true);
    return bytes;
  };
  // Holzblock-Uhr: „tick“ und „tack“ im Wechsel
  const wood = (f, v) => [[f, 0, 0.09, v, "sine", 0.018], [f * 2.76, 0, 0.05, v * 0.35, "sine", 0.008], [3000, 0, 0.015, v * 0.25, "noise", 0.004]];
  // Gong: tiefer Grundton mit unharmonischen Obertönen, langes Ausklingen, weicher Schlag
  const gong = [[98, 0, 4.2, 0.55, "sine", 1.6], [98 * 1.47, 0, 3.6, 0.32, "sine", 1.2], [98 * 2.09, 0, 3.0, 0.26, "sine", 0.9],
    [98 * 2.56, 0, 2.4, 0.18, "sine", 0.7], [98 * 3.39, 0, 1.8, 0.12, "sine", 0.5], [98 * 4.17, 0, 1.2, 0.08, "sine", 0.35],
    [196, 0, 3.0, 0.15, "sine", 1.0], [400, 0, 0.06, 0.18, "noise", 0.02]];
  // Entspannter Lo-Fi-Loop für die Bedenkzeit: 75 BPM, Fmaj7 – Em7 – Dm7 – Cmaj7, nahtlos wiederholbar
  const lofi = (() => {
    const B = 0.8, N = []; // Schlag = 0,8 s, Takt = 3,2 s, Loop = 12,8 s
    const keys = (f, t, v, dec) => { N.push([f, t, dec * 3, v, "sine", dec], [f * 2, t, dec, v * 0.18, "sine", dec / 3], [f * 7.1, t, 0.12, v * 0.03, "sine", 0.03]); };
    const chords = [[174.61, 220, 261.63, 329.63, 87.31], [164.81, 196, 246.94, 293.66, 82.41], [146.83, 174.61, 220, 261.63, 73.42], [130.81, 164.81, 196, 246.94, 65.41]];
    chords.forEach((c, bar) => {
      const t = bar * 4 * B;
      c.slice(0, 4).forEach((f, i) => keys(f, t + i * 0.025, 0.11, 0.9));
      c.slice(1, 4).forEach((f, i) => keys(f, t + 2.5 * B + i * 0.02, 0.06, 0.5));
      N.push([c[4], t, 2.2, 0.32, "sine", 0.9], [c[4], t + 2 * B, 1.2, 0.2, "sine", 0.5]);
      for (let k = 0; k < 4; k++) {
        if (k % 2 === 0) N.push([58, t + k * B, 0.25, 0.32, "sine", 0.07]);
        else N.push([1800, t + k * B, 0.15, 0.05, "noise", 0.04]);
        N.push([7000, t + k * B, 0.05, 0.025, "noise", 0.012], [7000, t + (k + 0.62) * B, 0.04, 0.016, "noise", 0.01]);
      }
    });
    [[523.25, 1], [440, 2.5], [392, 5], [329.63, 6.5], [392, 9], [440, 11.2]].forEach(([f, t]) => keys(f, t, 0.05, 0.6));
    return N;
  })();
  const DEFS = {
    music: [lofi, 12.8, true],
    tick: [wood(1250, 0.9), 0.15], tack: [wood(950, 0.9), 0.15],
    // letzte 5 Sekunden: heller, mit kurzem Glöckchen
    last: [[...wood(1600, 1), [1760, 0, 0.25, 0.35, "sine", 0.08]], 0.3],
    gong: [gong, 4.3],
    silent: [[[1, 0, 0.05, 0, "sine"]], 0.05]
  };
  const synth = k => URL.createObjectURL(new Blob([wavBytes(...DEFS[k])], {type: "audio/wav"}));
  let musicOn = false;
  let S = null;
  const sounds = () => S || (S = Object.fromEntries(Object.keys(DEFS).map(k => [k, synth(k)])));
  let ok = null; // null = unbekannt, true = Abspielen klappt, false = vom Browser blockiert
  const EL = {}; let primed = false;
  const el = k => EL[k] || (EL[k] = Object.assign(new Audio(sounds()[k]), {preload: "auto"}));
  const play = (k, cb) => {
    try {
      const a = el(k); a.muted = false; a.volume = 1; try { a.currentTime = 0; } catch {}
      const pr = a.play();
      if (pr && pr.then) pr.then(() => { ok = true; cb && cb(true); }).catch(() => { ok = false; cb && cb(false); });
      else { ok = true; cb && cb(true); }
    } catch { ok = false; cb && cb(false); }
  };
  // Browser (v. a. iPhone) geben jedes Audio-Element erst nach einer Nutzeraktion frei:
  // beim ersten Klick/Tippen alle Klänge einmal stumm anspielen
  const unlock = () => {
    if (primed) return; primed = true;
    Object.keys(sounds()).forEach(k => { const a = el(k); a.muted = true; const pr = a.play();
      if (pr && pr.then) pr.then(() => { a.pause(); a.currentTime = 0; a.muted = false; ok = true; }).catch(() => { a.muted = false; primed = false; });
      else { a.pause(); a.muted = false; } });
  };
  ["pointerdown", "touchend", "keydown"].forEach(ev => document.addEventListener(ev, unlock, {passive: true}));
  return {
    tick(last) { play("last"); },
    music() {
      if (musicOn) return; musicOn = true;
      try { const a = el("music"); a.loop = true; a.muted = false; a.volume = 0.8; const pr = a.play(); if (pr && pr.catch) pr.catch(() => { musicOn = false; }); } catch { musicOn = false; }
    },
    stop() { musicOn = false; try { const a = EL.music; if (a) { a.pause(); a.currentTime = 0; } } catch {} },
    pulse(i) { play(i % 2 ? "tack" : "tick"); },
    gong() { play("gong"); },
    // pro Sekunde aufrufen: entspannte Musik während der Bedenkzeit, letzte 5 Sekunden Ticken, Gong am Ende
    second(sec) { if (sec === 0) { this.stop(); this.gong(); } else if (sec <= 5) { this.stop(); this.tick(true); } else this.music(); },
    test(cb) { play("gong", cb); },
    blocked() { return ok === false; }
  };
})();
const soundTestUI = btnId => {
  const b = document.getElementById(btnId); if (!b) return;
  b.onclick = () => SND.test(ok => {
    let m = b.parentElement.querySelector(".snd-msg");
    if (!m) { m = document.createElement("p"); m.className = "small snd-msg"; b.parentElement.after(m); }
    m.textContent = ok ? "Der Browser spielt den Gong ab. Hörst du nichts: Lautstärke, Ausgabegerät (Kopfhörer/Headset) und Stummschaltung des Tabs prüfen."
                       : "Der Browser hat den Ton blockiert. Bitte einmal in die Seite klicken und erneut testen; ggf. in den Website-Einstellungen Ton erlauben.";
  });
};

async function hostRun(G) {
  const course = await loadCourse(G.course);
  const save = () => { G.updated = Date.now(); store.set(HOST_KEY, G); };
  let online = new Set(), tickTimer = 0, hbTimer = 0;
  setConn("", "Verbinde …");
  const tx = transport(G.pin, "host-" + G.hostId, s => setConn(s, s === "ok" ? "Live verbunden" : "Verbindung gestört"));
  tx.track({role: "host", hostId: G.hostId});
  const addPlayer = (pid, nick) => {
    if (!pid) return;
    const p = G.players[pid];
    if (!p) { G.players[pid] = {nick: String(nick || "Gast").slice(0, 20), score: 0, streak: 0, correct: 0}; save(); render(); broadcast(); }
    else if (nick && p.nick !== nick) { p.nick = String(nick).slice(0, 20); save(); }
  };
  tx.onPeers(list => {
    online = new Set(list.filter(m => m && m.role === "player").map(m => m.pid));
    list.forEach(m => m && m.role === "player" && addPlayer(m.pid, m.nick));
    renderPlayers();
  });
  tx.on("hello", p => { addPlayer(p.pid, p.nick); broadcast(); });
  tx.on("answer", a => {
    if (!a || a.gameId !== G.gameId) return;
    addPlayer(a.pid, a.nick);
    if (G.phase !== "question" || a.qi !== G.qi) return;
    const prev = G.answers[a.pid], n = Number(a.n) || 0;
    if (prev && n <= (prev.n || 0)) return;
    const ms = Date.now() - G.startedAt;
    if (G.dur && ms > G.dur * 1000 + 1500) return;
    // Antwortwechsel erlaubt, solange die Frage läuft; es zählt die letzte Antwort mit ihrem Zeitpunkt
    G.answers[a.pid] = {choice: Number(a.choice), ms, hint: !!a.hint || !!(prev && prev.hint), n};
    save(); renderCounts(); broadcast();
    const active = [...online].filter(pid => G.players[pid]);
    if (active.length && active.every(pid => G.answers[pid])) {
      clearTimeout(G._auto); const qi = G.qi;
      G._auto = setTimeout(() => { if (G.qi === qi) reveal(); }, 2500);
    }
  });

  const q = () => course.byId[G.list[G.qi]];
  const board = () => Object.entries(G.players).map(([pid, p]) => ({pid, nick: p.nick, score: p.score, correct: p.correct}))
    .sort((a, b) => b.score - a.score || a.nick.localeCompare(b.nick));
  function stateMsg() {
    const s = {hostId: G.hostId, gameId: G.gameId, phase: G.phase, title: G.title, qi: G.qi, total: G.list.length,
      players: Object.keys(G.players), board: board(), rules: rulesText(G.speed !== false && G.timeMode !== "none")};
    if (G.phase === "question" || G.phase === "reveal") {
      const qq = q();
      s.q = {q: qq.q, o: qq.o, h: qq.h || "", order: G.order, dur: G.dur};
      s.answered = Object.keys(G.answers);
      s.acks = Object.fromEntries(Object.entries(G.answers).map(([pid, a]) => [pid, a.n || 0]));
      if (G.phase === "question" && G.dur) s.remaining = Math.max(0, G.startedAt + G.dur * 1000 - Date.now());
      if (G.phase === "reveal") { s.correct = qq.a; s.x = qq.x; s.s = qq.s; s.results = G.results; }
    }
    return s;
  }
  function broadcast() { try { tx.send("state", stateMsg()); } catch (e) { console.warn(e); } }
  hbTimer = setInterval(broadcast, 2000);

  function next() {
    if (G.qi + 1 >= G.list.length) { G.phase = "end"; save(); render(); broadcast(); return; }
    G.qi += 1; G.phase = "question"; G.answers = {}; G.results = null;
    const qq = q(); G.dur = durFor(qq, G.timeMode || "normal");
    G.order = shuffle(qq.o.map((_, i) => i));
    G.startedAt = Date.now() + 400;
    save(); render(); broadcast();
  }
  function reveal() {
    if (G.phase !== "question") return;
    const qq = q(); const res = {};
    for (const [pid, p] of Object.entries(G.players)) {
      const a = G.answers[pid];
      if (!a) { p.streak = 0; continue; }
      const ok = a.choice === qq.a;
      const pt = points(ok, a.ms, G.dur * 1000, p.streak, G.speed !== false, a.hint);
      if (ok) { p.score += pt.total; p.correct += 1; p.streak += 1; } else p.streak = 0;
      res[pid] = {correct: ok, points: pt.total, parts: breakdown(pt), choice: a.choice};
    }
    G.results = res; G.phase = "reveal"; save(); render(); broadcast();
  }
  function showBoard() { G.phase = "board"; save(); render(); broadcast(); }

  function renderPlayers() {
    const el = document.getElementById("h-players"); if (!el) return;
    const ids = Object.keys(G.players);
    el.innerHTML = ids.length ? ids.map(pid => `<span class="chip ${online.has(pid) ? "" : "off"}">${esc(G.players[pid].nick)}</span>`).join("")
      : `<span class="muted">Noch niemand da.</span>`;
    const n = document.getElementById("h-n"); if (n) n.textContent = ids.length;
  }
  function renderCounts() {
    const el = document.getElementById("h-answered");
    const hints = Object.values(G.answers).filter(a => a.hint).length;
    if (el) el.textContent = Object.keys(G.answers).length + " von " + Object.keys(G.players).length + " haben geantwortet" + (hints ? " · " + hints + " mit Hinweis" : "");
  }
  function render() { SND.stop();
    clearInterval(tickTimer);
    const joinUrl = location.origin + location.pathname + "?pin=" + G.pin + (LOCAL ? "&local=1" : "");
    const top = `<div class="bar"><span class="chip">${esc(G.title)}</span><span class="chip">PIN ${esc(G.pin)}</span></div>`;
    if (G.phase === "lobby") {
      $app.innerHTML = `
        <section class="card">
          <div class="pinbox"><div><div class="muted small">Spiel-PIN</div><div class="pin">${esc(G.pin)}</div></div>
          <div><div class="muted small">Mitspielen unter</div><div class="joinurl"><strong>${esc(joinUrl)}</strong></div></div></div>
          <p class="muted">${esc(G.title)} · ${G.list.length} Fragen</p>
          <p class="small"><strong>So gibt es Punkte:</strong> ${esc(rulesText(G.speed !== false && G.timeMode !== "none"))}</p>
        </section>
        <section class="card"><h3>Mitspielende (<span id="h-n">0</span>)</h3><div class="players" id="h-players"></div></section>
        <div class="row"><button class="btn primary big" id="h-start">Start</button><button class="btn" id="h-copy">Link kopieren</button><button class="btn" id="h-test">🔊 Ton testen</button><button class="link" id="h-quit">Spiel beenden</button></div>`;
      renderPlayers();
      document.getElementById("h-start").onclick = next;
      soundTestUI("h-test");
      document.getElementById("h-copy").onclick = async e => { try { await navigator.clipboard.writeText(joinUrl); e.target.textContent = "Kopiert"; } catch { e.target.textContent = "Bitte manuell kopieren"; } };
    } else if (G.phase === "question" || G.phase === "reveal") {
      const qq = q(); const rev = G.phase === "reveal";
      const counts = G.order.map(orig => Object.values(G.answers).filter(a => a.choice === orig).length);
      $app.innerHTML = top + `
        <div class="bar"><span class="chip">Frage ${G.qi + 1} / ${G.list.length}</span><span class="chip" id="h-answered"></span>${rev ? "" : G.dur ? `<span class="chip" id="h-left"></span>` : `<span class="chip">ohne Zeitlimit</span>`}${rev || !G.dur ? "" : `<button class="chip" id="h-snd" title="Ton an/aus" style="cursor:pointer;border:0">${G.sound !== false ? "🔊 Ton an" : "🔇 Ton aus"}</button>`}</div>
        ${rev || !G.dur ? "" : `<div class="timer"><i id="h-bar"></i></div>`}
        <section class="card"><div class="qtext">${esc(qq.q)}</div></section>
        <div class="answers">${G.order.map((orig, pos) => `
          <div class="ans ${rev && orig !== qq.a ? "dim" : ""} ${rev && orig === qq.a ? "right" : ""}" style="--cc:${COLORS[pos]}">
            <span class="l">${LETTERS[pos]}</span><span>${esc(qq.o[orig])}</span>${rev ? `<span class="cnt">${counts[pos]}</span>` : ""}</div>`).join("")}</div>
        ${rev ? `<section class="fb neutral">${qq.h ? `<p class="small muted"><strong>Hinweis war:</strong> ${esc(qq.h)}</p>` : ""}<p><strong>Warum:</strong> ${esc(qq.x)}</p>${qq.s ? `<p class="src">Quelle: ${esc(qq.s)}</p>` : ""}</section>` : ""}
        <div class="row">${rev ? `<button class="btn primary big" id="h-board">Zwischenstand</button><button class="btn" id="h-next2">${G.qi + 1 >= G.list.length ? "Ergebnis" : "Nächste Frage"}</button>`
          : `<button class="btn primary" id="h-reveal">Jetzt auflösen</button>`}<button class="link" id="h-quit">Spiel beenden</button></div>`;
      renderCounts();
      if (rev) {
        document.getElementById("h-board").onclick = showBoard;
        document.getElementById("h-next2").onclick = next;
      } else {
        document.getElementById("h-reveal").onclick = reveal;
        const sb = document.getElementById("h-snd");
        if (sb) sb.onclick = () => { G.sound = G.sound === false; save(); sb.textContent = G.sound ? "🔊 Ton an" : "🔇 Ton aus"; if (G.sound) SND.tick(false); else SND.stop(); };
        let lastSec = null;
        const tick = () => {
          const left = Math.max(0, G.startedAt + G.dur * 1000 - Date.now());
          const sec = Math.ceil(left / 1000);
          if (G.sound !== false && sec !== lastSec && lastSec !== null) SND.second(sec);
          lastSec = sec;
          const bar = document.getElementById("h-bar"), lab = document.getElementById("h-left");
          if (bar) bar.style.width = Math.min(100, 100 * left / (G.dur * 1000)) + "%";
          if (lab) lab.textContent = Math.ceil(left / 1000) + " s";
          if (left <= 0) { clearInterval(tickTimer); setTimeout(reveal, 1200); }
        };
        if (G.dur) { tick(); tickTimer = setInterval(tick, 250); }
      }
    } else if (G.phase === "board" || G.phase === "end") {
      const b = board();
      $app.innerHTML = top + `
        <section class="card center"><h1>${G.phase === "end" ? "Endstand" : "Zwischenstand"}</h1>
          <p class="muted">${G.phase === "end" ? G.list.length + " Fragen gespielt" : "nach Frage " + (G.qi + 1) + " von " + G.list.length}</p></section>
        <ol class="board">${b.slice(0, 10).map(x => `<li><span>${esc(x.nick)}</span><span>${fmt(x.score)} · ${x.correct} richtig</span></li>`).join("") || "<li><span>Keine Mitspielenden</span><span></span></li>"}</ol>
        <div class="row">${G.phase === "end" ? `<button class="btn primary" id="h-new">Neues Spiel</button>` : `<button class="btn primary big" id="h-next3">${G.qi + 1 >= G.list.length ? "Ergebnis" : "Nächste Frage"}</button>`}<button class="link" id="h-quit">Spiel beenden</button></div>
        ${G.legal ? `<p class="foot">${esc(G.legal)}</p>` : ""}`;
      const n3 = document.getElementById("h-next3"); if (n3) n3.onclick = next;
      const nw = document.getElementById("h-new"); if (nw) nw.onclick = () => { store.del(HOST_KEY); go("host"); };
    }
    const quit = document.getElementById("h-quit");
    if (quit) quit.onclick = () => {
      if (G.phase !== "end") { G.phase = "end"; broadcast(); }
      store.del(HOST_KEY); go("start");
    };
  }
  save(); render(); broadcast();
  cleanup = () => { clearInterval(tickTimer); clearInterval(hbTimer); tx.close(); SND.stop(); };
}

/* ======================================================================
   ALLEIN ÜBEN
   ====================================================================== */
async function viewSoloCourse(courseId) {
  const courses = await loadCourses();
  if (!courseId && courses.length === 1) courseId = courses[0].id;
  if (!courseId) {
    $app.innerHTML = `<section class="card"><h1>Allein üben</h1><p class="muted">Welcher Kurs?</p>
      <div class="list">${courses.map(c => `<button class="pick" data-c="${esc(c.id)}"><span class="k">${esc(c.subtitle || "")}</span><span class="t">${esc(c.title)}</span></button>`).join("")}</div>
      <div class="row"><button class="link" id="s-back">Zurück</button></div></section>`;
    $app.querySelectorAll("[data-c]").forEach(b => b.onclick = () => viewSoloCourse(b.dataset.c));
    document.getElementById("s-back").onclick = () => go("start");
    return;
  }
  const c = await loadCourse(courseId);
  const meta = courses.find(x => x.id === courseId);
  const wrongKey = "btaq-wrong-" + c.id;
  const wrong = store.get(wrongKey, []).filter(id => c.byId[id]);
  $app.innerHTML = `
    <section class="card">
      <h1>${esc(c.title)}: allein üben</h1>
      <p class="muted">So gibt es Punkte: ${esc(RULES)} Nach jeder Frage siehst du die Begründung und die Fundstelle im Skript.</p>
      <div class="list">
        ${c.rounds.map(r => `<button class="pick" style="--c:${esc(r.color)}" data-r="${esc(r.id)}"><span class="k">${esc(r.label)}</span><span class="t">${esc(r.title)}</span><span class="m">${c.questions.filter(q => inR(c, q, r.id)).length} Fragen</span></button>`).join("")}
        <button class="pick" style="--c:var(--ink)" data-r="mix"><span class="k">Alle Kurstage</span><span class="t">Gemischte Runde</span><span class="m">15 Zufallsfragen</span></button>
        <button class="pick" style="--c:var(--red)" data-r="wrong" ${wrong.length ? "" : "disabled"}><span class="k">Gezielt wiederholen</span><span class="t">Meine Fehler</span><span class="m">${wrong.length ? wrong.length + " Fragen" : "Noch leer"}</span></button>
      </div>
      ${meta && meta.glossary ? `<h2 class="sub">Glossar</h2>
      <div class="list">
        <button class="pick" style="--c:#3FA7A0" id="g-look"><span class="k">Nachschlagen</span><span class="t">Begriffe, Abkürzungen${c.id === "hr-ops" ? ", Fristen" : ""}</span><span class="m">Suchen und nach Kurstag filtern</span></button>
        <button class="pick" style="--c:#8A95E8" id="g-cards"><span class="k">Lernen</span><span class="t">Karteikarten</span><span class="m">Begriff sehen, Erklärung aufdecken</span></button>
      </div>` : ""}
      <div class="row"><button class="link" id="s-back">Zurück</button></div>
    </section>
    ${c.legal ? `<p class="foot">${esc(c.legal)}</p>` : ""}`;
  document.getElementById("s-back").onclick = () => go("start");
  const gl = document.getElementById("g-look"); if (gl) gl.onclick = () => viewGlossary(c, meta, "look");
  const gc = document.getElementById("g-cards"); if (gc) gc.onclick = () => viewGlossary(c, meta, "cards");
  $app.querySelectorAll("[data-r]").forEach(b => b.onclick = () => {
    const r = b.dataset.r;
    let list = r === "mix" ? shuffle(c.questions).slice(0, 15) : r === "wrong" ? shuffle(wrong.map(id => c.byId[id])) : shuffle(c.questions.filter(q => inR(c, q, r)));
    if (list.length) soloPlay(c, list, r);
  });
}

/* ---------- Glossar ---------- */
const glossaryCache = {};
async function loadGlossary(meta) {
  if (!glossaryCache[meta.id]) glossaryCache[meta.id] = await (await fetch(meta.glossary, {cache: "no-cache"})).json();
  return glossaryCache[meta.id];
}
const norm = s => String(s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/ß/g, "ss");
async function viewGlossary(c, meta, mode) {
  const g = await loadGlossary(meta);
  const rounds = Object.fromEntries(c.rounds.map(r => [r.id, r]));
  const kinds = [...new Set(g.entries.map(e => e.k))];
  const F = {q: "", k: "all", r: "all"};
  const filterBar = () => `
    <div class="gfilter">
      ${mode === "look" ? `<label class="field gsearch">Suchen<input id="g-q" type="search" placeholder="z. B. Befristung, SBV, Probezeit" autocomplete="off"></label>` : ""}
      <label class="field">Bereich<select id="g-k"><option value="all">Alle</option>${kinds.map(k => `<option value="${k}">${esc(g.kinds[k] || k)}</option>`).join("")}</select></label>
      <label class="field">Kurstag<select id="g-r"><option value="all">Alle Kurstage</option>${c.rounds.map(r => `<option value="${esc(r.id)}">${esc(r.label)}: ${esc(r.title)}</option>`).join("")}</select></label>
    </div>`;
  const tags = e => e.r.map(id => rounds[id] ? `<span class="gtag" style="--c:${esc(rounds[id].color)}">${esc(rounds[id].label)}</span>` : "").join("");
  const tipLabel = k => k === "fri" ? "Grundlage" : k === "wer" ? "Hinweis" : k === "abk" ? "Worum es geht" : "Praxistipp";
  const matches = e => (F.k === "all" || e.k === F.k) && (F.r === "all" || e.r.includes(F.r)) &&
    (!F.q || norm(e.t + " " + e.d + " " + e.p).includes(norm(F.q)));
  const sorted = list => list.slice().sort((a, b) => {
    const qa = F.q && norm(a.t).includes(norm(F.q)) ? 0 : 1, qb = F.q && norm(b.t).includes(norm(F.q)) ? 0 : 1;
    return qa - qb || a.t.localeCompare(b.t, "de");
  });
  const head = (title) => `<section class="card"><h1>${esc(title)}</h1>
      <p class="muted">${esc(g.title)} · ${g.entries.length} Einträge. ${c.legal ? esc(c.legal) : ""}</p>${filterBar()}</section>`;
  const back = () => viewSoloCourse(c.id);

  if (mode === "look") {
    $app.innerHTML = head("Nachschlagen") + `<div id="g-list" class="glist"></div><div class="row"><button class="link" id="g-back">Zurück</button></div>`;
    const render = () => {
      const list = sorted(g.entries.filter(matches));
      let lastL = "";
      document.getElementById("g-list").innerHTML = list.length ? list.map(e => {
        const L = (F.q ? "" : e.t[0].toUpperCase().replace(/[ÄÖÜ]/, m => ({Ä:"A",Ö:"O",Ü:"U"}[m])));
        const hdr = L && L !== lastL && /[A-Z0-9]/.test(L) ? `<div class="gletter">${esc(L)}</div>` : "";
        if (hdr) lastL = L;
        return hdr + `<article class="gentry"><div class="ghead"><span class="gterm">${esc(e.t)}</span><span class="gkind">${esc(g.kinds[e.k] || "")}</span></div>
          <p>${esc(e.d)}</p><p class="gtip"><b>${tipLabel(e.k)}:</b> ${esc(e.p)}</p><div class="gtags">${tags(e)}</div></article>`;
      }).join("") : `<p class="muted center">Nichts gefunden. Probiere einen anderen Suchbegriff oder setze die Filter zurück.</p>`;
    };
    const q = document.getElementById("g-q");
    q.oninput = () => { F.q = q.value.trim(); render(); };
    document.getElementById("g-k").onchange = e => { F.k = e.target.value; render(); };
    document.getElementById("g-r").onchange = e => { F.r = e.target.value; render(); };
    document.getElementById("g-back").onclick = back;
    render(); q.focus();
    return;
  }

  // Karteikarten
  $app.innerHTML = head("Karteikarten") + `<div id="g-card"></div><div class="row"><button class="link" id="g-back">Zurück</button></div>`;
  document.getElementById("g-back").onclick = back;
  let deck = [], known = 0, total = 0, open = false;
  const start = () => { deck = shuffle(g.entries.filter(matches)); known = 0; total = deck.length; show(); };
  const show = () => {
    const box = document.getElementById("g-card");
    if (!deck.length) {
      box.innerHTML = total ? `<section class="card center"><h2>Geschafft</h2><p>Alle ${total} Karten sitzen.</p><div class="row"><button class="btn primary" id="g-again">Nochmal mischen</button></div></section>`
        : `<p class="muted center">Für diese Auswahl gibt es keine Karten.</p>`;
      const a = document.getElementById("g-again"); if (a) a.onclick = start;
      return;
    }
    const e = deck[0]; open = false;
    box.innerHTML = `<div class="bar"><span class="chip">Karte ${known + 1} von ${total}</span><span class="chip">Noch ${deck.length} im Stapel</span></div>
      <section class="card gcard">
        <div class="gkind">${esc(g.kinds[e.k] || "")}</div>
        <div class="gfront">${esc(e.t)}</div>
        <div id="g-back-side" hidden><p>${esc(e.d)}</p><p class="gtip"><b>${tipLabel(e.k)}:</b> ${esc(e.p)}</p><div class="gtags">${tags(e)}</div></div>
        <div class="row" id="g-btns"><button class="btn primary" id="g-flip">Aufdecken</button></div>
      </section>`;
    document.getElementById("g-flip").onclick = flip;
  };
  const flip = () => {
    if (open) return; open = true;
    document.getElementById("g-back-side").hidden = false;
    document.getElementById("g-btns").innerHTML = `<button class="btn primary" id="g-yes">Wusste ich</button><button class="btn" id="g-no">Nochmal üben</button>`;
    document.getElementById("g-yes").onclick = () => { deck.shift(); known++; show(); };
    document.getElementById("g-no").onclick = () => { const e = deck.shift(); deck.splice(Math.min(deck.length, 3 + Math.floor(Math.random() * 3)), 0, e); show(); };
    document.getElementById("g-yes").focus();
  };
  document.getElementById("g-k").onchange = ev => { F.k = ev.target.value; start(); };
  document.getElementById("g-r").onchange = ev => { F.r = ev.target.value; start(); };
  start();
}

function soloPlay(c, list, roundId) {
  const wrongKey = "btaq-wrong-" + c.id;
  const S = {i: 0, score: 0, streak: 0, correct: 0, t0: 0, raf: 0, locked: false, order: null};
  const label = roundId === "mix" ? "Gemischt" : roundId === "wrong" ? "Meine Fehler" : (c.rounds.find(r => r.id === roundId) || {}).title;
  function show() {
    cancelAnimationFrame(S.raf);
    const q = list[S.i]; S.order = shuffle(q.o.map((_, i) => i)); S.locked = false; S.t0 = performance.now(); S.hint = false;
    const dur = durFor(q, "normal") * 1000;
    $app.innerHTML = `
      <div class="bar"><span class="chip">${esc(label)} · Frage ${S.i + 1} / ${list.length}</span><span class="chip">Serie ${S.streak}</span><span class="chip">${fmt(S.score)} Punkte</span><button class="chip" id="s-snd" title="Ton an/aus" style="cursor:pointer;border:0">${store.get("btaq-sound", true) ? "🔊 Ton an" : "🔇 Ton aus"}</button></div>
      <div class="timer"><i id="s-bar"></i></div>
      <section class="card"><div class="qtext">${esc(q.q)}</div></section>
      <div id="s-hint">${hintBox(q, false)}</div>
      <div class="answers">${S.order.map((orig, pos) => `<button class="ans" style="--cc:${COLORS[pos]}" data-o="${orig}"><span class="l">${LETTERS[pos]}</span><span>${esc(q.o[orig])}</span></button>`).join("")}</div>
      <div id="s-fb"></div>`;
    $app.querySelectorAll(".ans").forEach(b => b.onclick = () => answer(Number(b.dataset.o)));
    const hb = document.getElementById("hint-btn");
    if (hb) hb.onclick = () => { S.hint = true; document.getElementById("s-hint").innerHTML = hintBox(q, true); };
    const sb = document.getElementById("s-snd");
    if (sb) sb.onclick = () => { const on = !store.get("btaq-sound", true); store.set("btaq-sound", on); sb.textContent = on ? "🔊 Ton an" : "🔇 Ton aus"; if (on) SND.tick(false); else SND.stop(); };
    let lastSec = null;
    const tick = () => {
      const left = Math.max(0, dur - (performance.now() - S.t0));
      const bar = document.getElementById("s-bar"); if (bar) bar.style.width = (100 * left / dur) + "%";
      const sec = Math.ceil(left / 1000);
      if (store.get("btaq-sound", true) && lastSec !== null && sec !== lastSec) SND.second(sec);
      lastSec = sec;
      if (left <= 0) return answer(null);
      S.raf = requestAnimationFrame(tick);
    };
    tick();
  }
  function answer(orig) {
    if (S.locked) return; S.locked = true; cancelAnimationFrame(S.raf); SND.stop();
    const q = list[S.i]; const ms = performance.now() - S.t0; const ok = orig === q.a;
    const pt = points(ok, ms, durFor(q, "normal") * 1000, S.streak, true, S.hint); const pts = pt.total;
    const hbtn = document.getElementById("hint-btn"); if (hbtn) hbtn.remove();
    let wrong = store.get(wrongKey, []);
    if (ok) { S.score += pts; S.correct++; S.streak++; wrong = wrong.filter(id => id !== q.id); }
    else { S.streak = 0; if (!wrong.includes(q.id)) wrong.push(q.id); }
    store.set(wrongKey, wrong);
    $app.querySelectorAll(".ans").forEach(b => {
      const o = Number(b.dataset.o); b.disabled = true;
      if (o === q.a) b.classList.add("right"); else b.classList.add("dim");
      if (o === orig && !ok) b.classList.add("mine");
    });
    document.getElementById("s-fb").innerHTML = `
      <section class="fb ${orig == null ? "neutral" : ok ? "ok" : "no"}">
        <div class="h">${orig == null ? "Zeit abgelaufen" : ok ? "Richtig! +" + fmt(pts) + " Punkte" : "Nicht ganz"}</div>
        ${ok ? `<p class="small">${esc(breakdown(pt))}</p>` : ""}
        <p>${esc(q.x)}</p>${q.s ? `<p class="src">Quelle: ${esc(q.s)}</p>` : ""}
        <div class="row"><button class="btn primary" id="s-next">${S.i + 1 < list.length ? "Weiter" : "Ergebnis"}</button></div>
      </section>`;
    const nb = document.getElementById("s-next"); nb.focus(); nb.onclick = () => { S.i++; S.i < list.length ? show() : end(); };
  }
  function end() {
    const best = store.get("btaq-best-" + c.id, {});
    const key = roundId; const isBest = !best[key] || S.score > best[key];
    if (isBest) { best[key] = S.score; store.set("btaq-best-" + c.id, best); }
    $app.innerHTML = `
      <section class="card center"><h1>${S.correct} von ${list.length} richtig</h1>
        <div class="big-num">${fmt(S.score)}</div><p class="muted">${isBest ? "Neue Bestleistung in dieser Runde." : "Bestleistung: " + fmt(best[key])}</p>
        <div class="row"><button class="btn primary" id="s-again">Nochmal</button><button class="btn" id="s-menu">Andere Runde</button></div></section>`;
    document.getElementById("s-again").onclick = () => soloPlay(c, shuffle(list), roundId);
    document.getElementById("s-menu").onclick = () => viewSoloCourse(c.id);
  }
  show();
  cleanup = () => { cancelAnimationFrame(S.raf); SND.stop(); };
}

/* ---------- Start ---------- */
window.addEventListener("keydown", e => {
  if (!/^[1-4]$/.test(e.key) || /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
  const b = $app.querySelectorAll("button.ans:not([disabled])")[Number(e.key) - 1]; if (b) b.click();
});
if (!LOCAL && !(window.supabase && CFG.supabaseUrl)) console.warn("Supabase nicht geladen – Live-Modus nicht verfügbar.");
loadCourses().catch(() => {});
go("start");
})();
