/* Ponte entre o app e os serviços do site próprio.
   O app foi escrito para rodar dentro do Claude e pede recursos com window.claude.use(nome).
   Aqui cada recurso é atendido por um serviço do site:
   - user / db    → Firebase Authentication (Google) + Firestore
   - sample (IA)  → /api/ai (Cloudflare Pages Function que chama a API da Anthropic)
   - dictation    → reconhecimento de voz do navegador (Chrome/Edge)            */
(function () {
  const CFG = window.FIREBASE_CONFIG;
  const V = "10.12.2";
  const base = "https://www.gstatic.com/firebasejs/" + V + "/";
  let fbP = null;

  function loadFB() {
    if (!CFG || !CFG.apiKey || CFG.apiKey.startsWith("COLE")) return Promise.resolve(null);
    if (!fbP) fbP = (async () => {
      const [appM, authM, fsM] = await Promise.all([
        import(base + "firebase-app.js"), import(base + "firebase-auth.js"), import(base + "firebase-firestore.js")
      ]);
      const app = appM.initializeApp(CFG);
      const au = authM.getAuth(app);
      const db = fsM.getFirestore(app);
      const user = await new Promise(r => { const un = authM.onAuthStateChanged(au, u => { un(); r(u); }); });
      return { authM, au, fsM, db, user };
    })().catch(e => { console.error("Firebase:", e); return null; });
    return fbP;
  }

  /* ---------- botão de login no topo ---------- */
  function authUI() {
    const chip = document.getElementById("chipRank");
    if (!chip || document.getElementById("authBox")) return;
    const box = document.createElement("span");
    box.id = "authBox";
    box.style.cssText = "display:inline-flex;gap:8px;align-items:center;font-size:.82rem";
    chip.after(box);
    loadFB().then(fb => {
      if (!fb) { box.textContent = "Login indisponível (configure o Firebase)"; return; }
      const btn = document.createElement("button");
      btn.className = "btn quiet";
      btn.style.padding = "5px 12px";
      if (fb.user) {
        const nm = document.createElement("span");
        nm.className = "muted";
        nm.textContent = fb.user.displayName || fb.user.email || "Conectado";
        btn.textContent = "Sair";
        btn.onclick = () => fb.authM.signOut(fb.au).then(() => location.reload());
        box.append(nm, btn);
      } else {
        btn.textContent = "Entrar com Google";
        btn.onclick = () => fb.authM.signInWithPopup(fb.au, new fb.authM.GoogleAuthProvider())
          .then(() => location.reload())
          .catch(e => alert("Não foi possível entrar: " + (e && e.code || e)));
        box.append(btn);
      }
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", authUI); else authUI();

  /* ---------- PWA: funcionar offline e botão "Instalar app" ---------- */
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
    window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(e => console.warn("SW:", e)));
  }
  const standalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  function installBtn(label, onclick) {
    if (standalone() || document.getElementById("installBtn")) return;
    const go = () => {
      const chip = document.getElementById("chipRank"); if (!chip) return;
      const b = document.createElement("button");
      b.id = "installBtn"; b.className = "btn"; b.style.padding = "5px 12px"; b.textContent = label; b.onclick = onclick;
      chip.after(b);
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", go); else go();
  }
  let deferred = null;
  window.addEventListener("beforeinstallprompt", e => {
    e.preventDefault(); deferred = e;
    installBtn("⤓ Instalar app", async () => {
      if (!deferred) return; deferred.prompt(); await deferred.userChoice.catch(() => {}); deferred = null;
      const b = document.getElementById("installBtn"); if (b) b.remove();
    });
  });
  window.addEventListener("appinstalled", () => { const b = document.getElementById("installBtn"); if (b) b.remove(); });
  // iPhone/iPad não mostram o aviso automático: explicamos o caminho
  if (/iphone|ipad|ipod/i.test(navigator.userAgent) && !standalone()) {
    installBtn("⤓ Instalar no iPhone", () => alert("No Safari: toque em Compartilhar (quadrado com seta) e depois em \"Adicionar à Tela de Início\"."));
  }

  /* ---------- user ---------- */
  const userNS = { id: async () => { const fb = await loadFB(); return fb && fb.user ? fb.user.uid : null; } };

  /* ---------- db: um documento por pessoa (users/{uid}), estado guardado como JSON ---------- */
  const dbNS = {
    doc() {
      const ref = async () => { const fb = await loadFB(); if (!fb || !fb.user) throw new Error("sem login"); return { fb, r: fb.fsM.doc(fb.db, "users", fb.user.uid) }; };
      return {
        async get() {
          const { fb, r } = await ref(); const s = await fb.fsM.getDoc(r); const d = s.exists() ? s.data() : null;
          return { exists: !!(d && d.json), data: () => JSON.parse(d.json) };
        },
        async set(body) {
          const { fb, r } = await ref();
          await fb.fsM.setDoc(r, { json: JSON.stringify(body), upd: body && body.upd || Date.now() });
        }
      };
    }
  };

  /* ---------- sample: IA via /api/ai, com streaming ---------- */
  function err(code, message, text) { return { code, message, text }; }
  async function sample(input, opts) {
    opts = opts || {};
    const fb = await loadFB();
    if (!fb || !fb.user) throw err("not_granted", "Entre com sua conta Google para usar a IA.");
    const messages = typeof input === "string" ? [{ role: "user", content: input }] : input;
    let res;
    try {
      res = await fetch("api/ai", {
        method: "POST", signal: opts.signal,
        headers: { "content-type": "application/json", authorization: "Bearer " + await fb.user.getIdToken() },
        body: JSON.stringify({ messages })
      });
    } catch (e) { if (e && e.name === "AbortError") throw err("aborted", "Cancelado"); throw err("network", "Sem conexão com o servidor."); }
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      throw err(res.status === 429 ? "rate_limited" : res.status === 403 || res.status === 401 ? "not_granted" : "server", t || ("Erro " + res.status));
    }
    const rd = res.body.getReader(), dec = new TextDecoder();
    let text = "";
    try {
      for (;;) {
        const { done, value } = await rd.read(); if (done) break;
        const delta = dec.decode(value, { stream: true }); if (!delta) continue;
        text += delta; opts.onText && opts.onText({ text, delta });
      }
    } catch (e) { if (e && e.name === "AbortError") throw err("aborted", "Cancelado", text); throw err("network", "A conexão caiu.", text); }
    const m = text.match(/\u0000ERR:(\w+)\u0000\s*$/);
    if (m) { text = text.slice(0, m.index); throw err(m[1] === "refusal" ? "refused" : "server", "Falha na IA", text); }
    return { text, truncated: false };
  }
  sample.json = async function (input, opts) {
    const extra = "\n\nResponda somente com JSON válido, sem texto antes ou depois e sem blocos de código.";
    let msg = input;
    if (typeof input === "string") msg = input + extra;
    else { msg = input.slice(); const last = msg[msg.length - 1]; msg[msg.length - 1] = { ...last, content: last.content + extra }; }
    const { text } = await sample(msg, opts);
    const t = text.replace(/```(?:json)?/g, "").trim();
    const i = t.search(/[\[{]/), j = Math.max(t.lastIndexOf("]"), t.lastIndexOf("}"));
    try { return JSON.parse(t.slice(i, j + 1)); } catch (e) { throw err("bad_json", "Resposta fora do formato", text); }
  };
  sample.limits = async () => ({ images: false });

  /* ---------- dictation: reconhecimento de voz do navegador ---------- */
  function makeDictation() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition; if (!SR) return null;
    let rec = null, on = false, fin = [], par = [], st = [], endWait = [];
    const emit = (arr, v) => arr.forEach(f => f(v));
    return {
      onFinal: f => fin.push(f), onPartial: f => par.push(f), onState: f => st.push(f),
      active: () => on,
      start(o) {
        rec = new SR(); rec.lang = (o && o.language) || "pt-BR"; rec.continuous = true; rec.interimResults = true;
        let first = true, stopped = false, reason = "stopped";
        rec.onresult = e => {
          let interim = "";
          for (let i = e.resultIndex; i < e.results.length; i++) {
            const r = e.results[i];
            if (r.isFinal) { emit(fin, { text: (first ? "" : " ") + r[0].transcript.trim() }); first = false; }
            else interim += r[0].transcript;
          }
          emit(par, { text: interim });
        };
        rec.onerror = e => { reason = e.error === "not-allowed" ? "not_granted" : e.error === "aborted" ? "stopped" : "error"; };
        rec.onend = () => {
          if (on && !stopped && reason === "stopped") { try { rec.start(); return; } catch (x) {} }
          on = false; emit(par, { text: "" }); emit(st, { state: "idle", reason: stopped ? "viewer_stopped" : reason });
          endWait.splice(0).forEach(f => f());
        };
        this._stop = () => { stopped = true; };
        return new Promise((res, rej) => {
          try { rec.start(); on = true; emit(st, { state: "listening" }); res(); } catch (e) { rej({ code: "unavailable" }); }
        });
      },
      stop() { if (!rec || !on) return Promise.resolve(); this._stop && this._stop(); return new Promise(r => { endWait.push(r); rec.stop(); }); }
    };
  }

  /* ---------- window.claude.use ---------- */
  window.claude = {
    use: async name => {
      if (name === "user") return userNS;
      if (name === "db") { const fb = await loadFB(); return fb && fb.user ? dbNS : null; }
      if (name === "sample") { const fb = await loadFB(); return fb && fb.user ? sample : null; }
      if (name === "dictation") return makeDictation();
      return null;
    }
  };
})();
