// AstralHub Bridge · plugin Kore que adiciona o AstralHub como provider do
// OpenCode em 1 clique: lê o config atual via opencode:///api/config, faz
// merge do bloco "astralhub" (com todos os modelos do AstralHub ao vivo) e
// escreve de volta via opencode:///api/experimental/fs/write.
//
// O protocolo opencode:// é registrado pelo Kore como CORS-enabled e
// authenticated (ver desktop-DzHXYLI2.js no app.asar). Esse é o mesmo canal
// que a UI oficial do Kore usa pra falar com o OpenCode in-process.
//
// O admin do AstralHub (:4319/api/*) rejeita Origin cross-origin, então contas
// e provedores são configurados pelo proxy loopback do daemon do Kore
// (/api/astral/* → allowlist de rotas em source/src/kore_daemon.py).

(() => {
  "use strict";

  const PLUGIN_ID = "kore-astralhub-wizard";
  const ASTRAL_BASE = "http://127.0.0.1:4319";
  const OPENCODE_BASE = "opencode:///api";
  const POLL_INTERVAL = 20000;
  const PROVIDER_ID = "astralhub";

  const PROVIDER_LABEL = {
    opencode: "OpenCode",
    tokenharbor: "TokenHarbor",
    nvidia: "NVIDIA NIM",
    sandbase: "SandBase",
    tokenrouter: "TokenRouter",
    numes: "Numes.ai",
    ccode: "CCode",
  };

  const PROVIDER_ORDER = ["opencode", "tokenharbor", "nvidia", "sandbase", "tokenrouter", "numes", "ccode"];

  // Limites de contas por provedor (docs/FULL-GUIDELINE.md) — [recomendadas, máximo].
  const PROVIDER_LIMITS = {
    opencode: [4, 6],
    tokenharbor: [5, 7],
    nvidia: [2, 3],
    sandbase: [2, 4],
    tokenrouter: [2, 3],
    numes: [1, 2],
    ccode: [2, 4],
  };

  // Base URLs padrão do gateway do AstralHub (astral-core/src/config.rs) — só placeholder/hint.
  const PROVIDER_DEFAULT_URL = {
    opencode: "https://opencode.ai/inference",
    tokenharbor: "https://tokenharbor.ai/v1",
    nvidia: "https://integrate.api.nvidia.com/v1",
    sandbase: "https://api.sandbase.ai/v1",
    tokenrouter: "https://api.tokenrouter.com/v1",
    numes: "https://api.numes.ai/api/v1",
    ccode: "https://api.ccode.si/v1",
  };

  const state = {
    online: false,           // AstralHub respondendo
    health: null,            // /health do AstralHub
    models: [],              // /v1/models do AstralHub
    installed: false,        // provider astralhub já está no opencode.json
    installedModelCount: 0,  // quantos modelos estão no opencode.json
    configPath: null,        // path do opencode.json (vindo do OpenCode)
    pollTimer: null,
    lastError: null,         // string com último erro de install/sync
    accounts: [],            // GET /api/astral/accounts (proxy do daemon)
    providers: [],           // GET /api/astral/providers (proxy do daemon)
    accountsLoaded: false,
    accountsLoading: false,
    accountsError: null,     // último erro do proxy de contas
    feedback: null,          // { kind: "good"|"bad", text } do último Ação
    editingId: null,         // conta com form de edição inline aberto
    confirmDeleteId: null,   // exclusão em duas etapas
    acctDirty: false,        // input em edição: o poll não re-renderiza por cima
    openProvider: null,      // <details> de estratégia aberto
    drafts: {},              // rascunho por form (sobrevive a re-render)
    login: { session: null, status: "idle", message: "", busy: false },
    loginTimer: null,
  };

  let fabEl = null;
  let backdropEl = null;
  let bodyEl = null;
  let activeTab = "install";

  const kore = window.Kore || {};
  const toast = (msg, ms) => (kore.toast ? kore.toast(msg, ms || 3500) : console.log("[astral]", msg));

  // ========================================================================
  // Clientes HTTP
  // ========================================================================

  // Fetch pro AstralHub (localhost:4319). NUNCA manda Content-Type em GET:
  // o AstralHub dispararia preflight OPTIONS e retorna 403 em algumas rotas.
  async function astralGet(path, timeout = 6000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(ASTRAL_BASE + path, { signal: ctrl.signal });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  }

  // GET no OpenCode in-process via opencode:// (CORS-enabled no Kore).
  async function ocGet(path, query = {}) {
    const url = new URL(OPENCODE_BASE + path);
    for (const [k, v] of Object.entries(query || {})) {
      if (v != null) url.searchParams.set(k, String(v));
    }
    const res = await fetch(url.toString());
    if (!res.ok) throw new Error(`opencode GET ${path} → HTTP ${res.status}`);
    return await res.json();
  }

  // POST binário no OpenCode (usa octet-stream pra file.write).
  async function ocWriteFile(absolutePath, contentText) {
    const url = new URL(OPENCODE_BASE + "/experimental/fs/write");
    // location[directory] = "/" + path absoluto permite escrever qualquer path.
    url.searchParams.set("location[directory]", "/");
    url.searchParams.set("path", absolutePath);
    const res = await fetch(url.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new TextEncoder().encode(contentText),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`opencode fs.write → HTTP ${res.status} ${txt.slice(0, 200)}`);
    }
    return true;
  }

  // ========================================================================
  // Detecção de estado (AstralHub + opencode.json)
  // ========================================================================

  async function detectAstralHub() {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 2500);
      const res = await fetch(ASTRAL_BASE + "/live", { signal: ctrl.signal });
      clearTimeout(t);
      state.online = res.ok;
    } catch {
      state.online = false;
    }
    return state.online;
  }

  async function readOpenCodeConfig() {
    // Retorna { path, info } do Document global, ou null se não deu pra ler.
    try {
      const entries = await ocGet("/config");
      if (!Array.isArray(entries)) return null;
      // Pegamos o último Document (mais alta precedência — é o global do usuário).
      const docs = entries.filter((e) => e && e.type === "document" && e.path);
      if (!docs.length) return null;
      const doc = docs[docs.length - 1];
      return { path: doc.path, info: (doc.info && typeof doc.info === "object") ? doc.info : {} };
    } catch (e) {
      return null;
    }
  }

  async function refreshState() {
    await detectAstralHub();
    if (state.online) {
      try { state.health = await astralGet("/health"); } catch { state.health = null; }
      try {
        const m = await astralGet("/v1/models");
        state.models = Array.isArray(m && m.data) ? m.data : [];
      } catch { state.models = []; }
    } else {
      state.health = null;
      state.models = [];
    }

    // Lê opencode.json pra saber se astralhub já está instalado.
    const cfg = await readOpenCodeConfig();
    if (cfg) {
      state.configPath = cfg.path;
      const providers = (cfg.info && cfg.info.providers) || {};
      const existing = providers[PROVIDER_ID];
      state.installed = !!(existing && typeof existing === "object");
      state.installedModelCount = state.installed && existing.models && typeof existing.models === "object"
        ? Object.keys(existing.models).length
        : 0;
    } else {
      state.configPath = null;
      state.installed = false;
      state.installedModelCount = 0;
    }
  }

  // ========================================================================
  // Build / install do provider
  // ========================================================================

  function buildProviderBlock() {
    const models = {};
    for (const m of state.models) {
      if (!m || !m.id) continue;
      const owner = m.owned_by || m.provider;
      const name = m.name || m.id;
      const label = owner && PROVIDER_LABEL[owner];
      models[m.id] = label ? { name: `${name} (${label})` } : { name };
    }
    return {
      name: "AstralHub (Kore)",
      package: "@ai-sdk/openai-compatible",
      settings: {
        baseURL: `${ASTRAL_BASE}/v1`,
        apiKey: "astral-local",
      },
      models,
    };
  }

  // Tenta instalar via opencode:///api/* (só funciona em dev/local builds do Kore —
  // no release atual a feature "opencode_api" tá off, então cai no fallback).
  async function tryAutoInstall() {
    const cfg = await readOpenCodeConfig();
    if (!cfg) return null; // sem acesso → cai no fallback manual
    const newInfo = deepClone(cfg.info);
    if (!newInfo.providers || typeof newInfo.providers !== "object") newInfo.providers = {};
    const newBlock = buildProviderBlock();
    const prev = newInfo.providers[PROVIDER_ID];
    if (prev && prev.settings && typeof prev.settings.apiKey === "string" && prev.settings.apiKey.trim()) {
      newBlock.settings.apiKey = prev.settings.apiKey;
    }
    newInfo.providers[PROVIDER_ID] = newBlock;
    const text = JSON.stringify(newInfo, null, 2) + "\n";
    try {
      await ocWriteFile(cfg.path, text);
      return { path: cfg.path, modelsCount: Object.keys(newBlock.models).length };
    } catch {
      return null;
    }
  }

  // Snippet pra colar dentro de "providers": {…} no opencode.json.
  function configSnippetAsText() {
    return JSON.stringify({ [PROVIDER_ID]: buildProviderBlock() }, null, 2);
  }

  async function copyConfigSnippet() {
    const text = configSnippetAsText();
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  function deepClone(obj) {
    try { return structuredClone(obj); } catch {}
    return JSON.parse(JSON.stringify(obj));
  }

  // ========================================================================
  // openExternal (Kore daemon abre no browser do SO)
  // ========================================================================

  async function openExternal(url) {
    const base = (kore && kore.apiBase) || "http://127.0.0.1:41990";
    try {
      const res = await fetch(base + "/api/open-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
    } catch (e) {
      try { window.open(url, "_blank", "noopener,noreferrer"); } catch {}
      toast("Não consegui abrir. Copie: " + url.slice(0, 60) + "…", 6000);
    }
  }

  // ========================================================================
  // UI · FAB
  // ========================================================================

  function mountFab() {
    if (fabEl) return;
    fabEl = document.createElement("button");
    fabEl.id = "astral-fab";
    fabEl.type = "button";
    fabEl.innerHTML = '<span class="astral-fab-logo">A</span><span>AstralHub</span><span class="astral-dot"></span>';
    fabEl.onclick = openModal;
    document.body.appendChild(fabEl);
    if (typeof kore.registerCleanup === "function") {
      kore.registerCleanup(() => {
        try { fabEl && fabEl.remove(); } catch {}
        try { backdropEl && backdropEl.remove(); } catch {}
        if (state.pollTimer) clearInterval(state.pollTimer);
        if (state.loginTimer) clearInterval(state.loginTimer);
      });
    }
  }

  function updateFabStatus() {
    if (!fabEl) return;
    fabEl.classList.toggle("astral-online", state.online);
    fabEl.title = state.online
      ? `AstralHub online · ${state.models.length} modelos`
      : "AstralHub offline";
  }

  // ========================================================================
  // Modal + abas
  // ========================================================================

  // SVG icons (sem emoji — segue o padrao Kore)
  const ICONS = {
    install: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    models:  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>',
    guide:   '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
    status:  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>',
    accounts:'<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    close:   '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    external:'<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
    refresh: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
  };

  const TABS = [
    { id: "install",  label: "Instalar", icon: ICONS.install  },
    { id: "accounts", label: "Contas",   icon: ICONS.accounts },
    { id: "models",   label: "Modelos",  icon: ICONS.models   },
    { id: "guide",    label: "Guia",     icon: ICONS.guide    },
    { id: "status",   label: "Status",   icon: ICONS.status   },
  ];

  function openModal() {
    if (backdropEl) return;
    backdropEl = document.createElement("div");
    backdropEl.id = "astral-backdrop";
    backdropEl.onclick = (e) => { if (e.target === backdropEl) closeModal(); };

    const modal = document.createElement("div");
    modal.id = "astral-modal";
    modal.innerHTML = `
      <div class="astral-side">
        <div class="astral-brand">
          <div class="astral-logo">A</div>
          <div class="astral-brand-name">AstralHub</div>
          <div class="astral-brand-ver">v1.8</div>
        </div>
        <div class="astral-side-nav">
          ${TABS.map(t => `
            <button class="astral-side-btn" data-tab="${t.id}" type="button">
              <span class="astral-side-icon">${t.icon}</span>
              <span>${t.label}</span>
            </button>
          `).join("")}
        </div>

        <div class="astral-side-status" id="astral-side-status"></div>

        <div class="astral-side-foot">
          <div class="astral-side-foot-row">
            <span class="astral-side-foot-tag">por</span>
            <strong>iTristaoo</strong>
          </div>
          <a href="#" data-action="open-repo" class="astral-side-foot-link">
            <span>Repositório</span>
            ${ICONS.external}
          </a>
        </div>
      </div>
      <div class="astral-main">
        <div class="astral-main-head">
          <div>
            <h2 id="astral-main-title">Instalar</h2>
            <small id="astral-main-sub">Adicione o AstralHub como provider do OpenCode</small>
          </div>
          <button class="astral-close" type="button" aria-label="Fechar">${ICONS.close}</button>
        </div>
        <div class="astral-scroll" id="astral-body"></div>
      </div>
    `;
    backdropEl.appendChild(modal);
    document.body.appendChild(backdropEl);
    bodyEl = modal.querySelector("#astral-body");
    modal.querySelector(".astral-close").onclick = closeModal;
    for (const btn of modal.querySelectorAll(".astral-side-btn")) {
      btn.onclick = () => {
        const next = btn.dataset.tab;
        if (next === "accounts") {
          // Sincroniza um login OpenCode que possa ter ficado em andamento
          // enquanto outra aba estava aberta (o polling continua global).
          openAccountsTab();
          return;
        }
        state.editingId = null;
        state.confirmDeleteId = null;
        state.acctDirty = false;
        state.drafts = {};
        activeTab = next;
        render();
      };
    }
    const repoLink = modal.querySelector('[data-action="open-repo"]');
    if (repoLink) repoLink.onclick = (e) => { e.preventDefault(); openExternal("https://github.com/iTristaoo/kore-astralhub-wizard"); };

    document.addEventListener("keydown", onEscape);
    refreshState().then(() => { updateFabStatus(); render(); });
    render();
  }

  const TAB_TITLES = {
    install:  ["Instalar", "Adicione o AstralHub como provider do OpenCode"],
    accounts: ["Contas", "Contas, estratégias e rotas dos provedores no AstralHub"],
    models:   ["Modelos", "Catálogo ao vivo do AstralHub local"],
    guide:    ["Guia", "Configurar contas, WARP e combos no AstralHub"],
    status:   ["Status", "Diagnóstico do AstralHub e do OpenCode"],
  };

  function closeModal() {
    stopLoginPoll();
    state.editingId = null;
    state.confirmDeleteId = null;
    state.acctDirty = false;
    state.drafts = {};
    if (backdropEl) { backdropEl.remove(); backdropEl = null; bodyEl = null; }
    document.removeEventListener("keydown", onEscape);
  }

  function onEscape(e) { if (e.key === "Escape") closeModal(); }

  function render() {
    if (!bodyEl) return;
    const sides = backdropEl.querySelectorAll(".astral-side-btn");
    for (const t of sides) t.setAttribute("aria-selected", String(t.dataset.tab === activeTab));

    const [title, sub] = TAB_TITLES[activeTab] || ["AstralHub Bridge", ""];
    const titleEl = backdropEl.querySelector("#astral-main-title");
    const subEl = backdropEl.querySelector("#astral-main-sub");
    if (titleEl) titleEl.textContent = title;
    if (subEl) subEl.textContent = sub;

    renderSideStatus();

    bodyEl.oninput = null;
    bodyEl.onchange = null;

    if (!state.online && activeTab !== "install") {
      bodyEl.innerHTML = renderOffline();
      bindOfflineActions();
      return;
    }
    if (activeTab === "install")   { bodyEl.innerHTML = renderInstall();  bindInstallActions();  return; }
    if (activeTab === "accounts")  { bodyEl.innerHTML = renderAccounts(); bindAccountsActions(); return; }
    if (activeTab === "models")    { bodyEl.innerHTML = renderModels();   bindModelsActions();   return; }
    if (activeTab === "guide")     { bodyEl.innerHTML = renderGuide();    bindGuideActions();    return; }
    if (activeTab === "status")    { bodyEl.innerHTML = renderStatus();   bindStatusActions();   return; }
  }

  // ---- Guia (PT-BR) ----
  function renderGuide() {
    const providers = [
      {
        id: "opencode",
        name: "OpenCode",
        signup: "https://opencode.ai/console/",
        create: "Login com Google (recomendado). Crie as contas no site antes de adicionar ao AstralHub.",
        recommended: 4,
        max: 6,
        strategy: "fallback",
        quota: "Cota diária individual por conta; reseta 24h após atingir o limite.",
        routing: "Conta 1 direta + contas 2–6 em WARP 1–5 (uma rota diferente por conta).",
        tip: "Fallback: queima a conta 1 antes de tocar nas reservas. Não passe de 6 contas — acima do limite o provider pode detectar abuso e bloquear seu acesso por vários dias.",
      },
      {
        id: "tokenharbor",
        name: "TokenHarbor",
        signup: "https://tokenharbor.ai",
        create: "Login com Google — único método funcional no momento.",
        recommended: 5,
        max: 7,
        strategy: "round-robin",
        quota: "Cota semanal grande, reset a cada 7 dias.",
        routing: "3 contas diretas + 4 contas em WARP 1–4.",
        tip: "Round-robin distribui a carga entre as 5 contas e dura a semana inteira. Acima de 7 contas o provider pode desativar contas e marcar seu IP/fingerprint em blacklist.",
      },
      {
        id: "nvidia",
        name: "NVIDIA NIM (build.nvidia.com)",
        signup: "https://build.nvidia.com/",
        create: "Cadastro com e-mail + senha e confirmação por telefone (único método atual).",
        recommended: 2,
        max: 3,
        strategy: "round-robin",
        quota: "40 requests/min por API key.",
        routing: "Conta 1 direta + contas 2–3 em WARP 1–2.",
        tip: "Round-robin resolve o teto de 40/min. Até 3 contas é tranquilo; acima disso começa o risco de bloqueio. Modelos Nemotron, Inkling e Minimax vêm daqui.",
      },
      {
        id: "sandbase",
        name: "SandBase",
        signup: "https://www.sandbase.ai",
        create: "Login com Google (recomendado).",
        recommended: 2,
        max: 4,
        strategy: "fallback",
        quota: "Cota diária gratuita generosa.",
        routing: "Conta 1 direta + contas 2–4 em WARP 1–3.",
        tip: "Fallback: usa a conta 1 até quebrar e só então vai pras reservas. Não passe de 4 contas — não é necessário e aumenta o risco de bloqueio.",
      },
      {
        id: "tokenrouter",
        name: "TokenRouter",
        signup: "https://www.tokenrouter.com",
        create: "Login com Google (recomendado).",
        recommended: 2,
        max: 3,
        strategy: "round-robin",
        quota: "Cota diária gratuita bem generosa.",
        routing: "Conta 1 direta + contas 2–3 em WARP 1–2.",
        tip: "Com 2 contas em round-robin você raramente bate o teto. Acima do recomendado há risco de ban por atividade abusiva.",
      },
      {
        id: "numes",
        name: "Numes.ai",
        signup: "https://numes.ai",
        create: "Login com Google.",
        recommended: 1,
        max: 2,
        strategy: "fallback",
        quota: "Incerta — provider extremamente instável.",
        routing: "Conta 1 direta + conta 2 em WARP 1.",
        tip: "Use como último recurso no combo. Não passe de 2 contas — acima do máximo há risco de ban.",
      },
      {
        id: "ccode",
        name: "CCode",
        signup: "https://ccode.si",
        create: "Login com GitHub (único método funcional — sem GitHub não recebe o saldo mensal).",
        recommended: 2,
        max: 4,
        strategy: "fallback",
        quota: "US$ 10/mês por conta (US$ 2 a cada 5h, US$ 5/semana, US$ 10/mês).",
        routing: "Conta 1 direta + contas 2–4 em WARP 1–3.",
        tip: "Fallback com no máximo 4 contas. Em testes, passar do máximo causou blacklist permanente do fingerprint e da faixa de IP.",
      },
    ];

    const faq = [
      {
        q: "O que eu preciso fazer para usar no Kore?",
        tag: "comece aqui",
        a: `<p>O plugin só conecta o AstralHub ao OpenCode — <strong>ele não vem com cota pronta</strong>. Você precisa <strong>configurar as contas dos provedores no AstralHub</strong> (criar as contas, adicionar cada uma e atribuir uma rota), porque é de lá que sai toda a quota. Sem contas configuradas o <code>/v1/models</code> fica vazio e nada aparece no seletor do OpenCode.</p>
            <p>Dá pra fazer isso pela <strong>aba Contas</strong> do próprio plugin (adicionar, editar, testar, ativar/desativar e escolher rota e estratégia de cada provedor) ou pela interface do AstralHub. O AstralHub precisa estar aberto em <code>127.0.0.1:4319</code>. Combos e rotação de WARP continuam sendo criados dentro do app do AstralHub.</p>
            <p>Depois de configurar as contas, volte na aba <strong>Instalar</strong> e rode o <strong>auto-sync</strong> (ou o <code>install.bat</code>) pra regravar o <code>opencode.json</code> com os modelos novos.</p>`,
      },
      {
        q: "Como eu configuro as contas?",
        tag: "contas & rotas",
        a: `<p>Na <strong>aba Contas</strong> do plugin (ou na interface do AstralHub), para <strong>cada provedor</strong>:</p>
            <ol class="astral-guide-ol">
              <li>Crie a conta no site do provedor (o método recomendado está em cada cartão abaixo).</li>
              <li>Adicione a conta e escolha a <strong>estratégia de uso</strong> do provedor: <em>round-robin</em> (alterna as contas) ou <em>fallback</em> (só vai pra próxima quando a atual quebra). No plugin: selecione o provedor em <strong>Adicionar conta</strong>, cole a API key/token e clique em <strong>Adicionar conta</strong>; em OpenCode dá pra usar também o <strong>Entrar com OpenCode</strong> (login por código no navegador, sem colar token).</li>
              <li>Atribua uma <strong>rota de requisição</strong> por conta — <em>Direta</em> ou <em>WARP 1–5</em> — seguindo o mapa do cartão. Nunca duas contas do mesmo provedor na mesma rota.</li>
              <li>Clique em <strong>Testar</strong> na conta: se ficar verde, está ativa.</li>
            </ol>
            <p>Respeite o número máximo de contas de cada provedor: passar do máximo é a principal causa de flag, restrição e ban. Quando todas as contas de um provedor baterem o limite, pare — não adicione mais contas.</p>`,
      },
      {
        q: "Como posso aumentar o meu tempo de uso?",
        tag: "combos",
        a: `<p>Use os <strong>Combos</strong> do AstralHub: um combo junta vários modelos/contas atrás de um único nome de modelo (um "modelo virtual"). Ao escolher esse nome no OpenCode, o AstralHub distribui as requisições entre os membros do combo conforme a estratégia:</p>
            <ul class="astral-guide-ul">
              <li><strong>Round-robin</strong> — alterna entre todos os membros (recomendado). Multiplica a cota efetiva: 3 contas × 1000 req = 3000 req.</li>
              <li><strong>Fallback</strong> — usa o primeiro até quebrar e passa pro próximo; preserva as reservas.</li>
            </ul>
            <p>Monte um combo em <strong>round-robin</strong> juntando provedores com cotas complementares (ex.: TokenHarbor semanal + NVIDIA 40 req/min + TokenRouter diária). Assim nenhuma conta carrega o tráfego sozinha e o tempo de uso sobe bastante.</p>`,
      },
      {
        q: "O uso é infinito?",
        tag: "expectativa real",
        a: `<p><strong>Não.</strong> O AstralHub não foi feito pra entregar uma falsa promessa de uso infinito — isso seria totalmente instável e só causa dor de cabeça e estresse. Ele foi construído pra te dar uma experiência <strong>estável, sem quedas repentinas</strong>, aproveitando ao máximo o tempo de uso sem sofrer com limites pequenos.</p>
            <p>Tempo médio de uso configurando <strong>todos os provedores</strong> como está neste guia e usando os <strong>Combos</strong> nativos do app: <strong>8–12 horas</strong>.</p>`,
      },
      {
        q: "Para usar o plugin eu preciso do AstralHub instalado?",
        tag: "requisito",
        a: `<p><strong>Sim.</strong> O plugin não substitui o AstralHub — é preciso tê-lo instalado no mesmo computador e <strong>mantê-lo em execução</strong> em <code>127.0.0.1:4319</code> para o OpenCode/Kore conseguir falar com os modelos. Se o AstralHub fechar, o plugin fica offline e as requisições falham.</p>`,
      },
      {
        q: "Preciso do aplicativo Cloudflare One Client para usar o WARP?",
        tag: "atenção",
        a: `<p><strong>Não.</strong> A conexão WARP foi integrada nativamente ao AstralHub — cada sandbox tem a própria saída, isolada, e não altera o sistema. <strong>Não deixe o aplicativo da Cloudflare aberto</strong>: ele ocupa a porta que o WARP nativo do AstralHub usa, e a conexão fica bloqueada porque a porta já está em uso. Use só o AstralHub.</p>`,
      },
    ];

    const faqCards = faq.map((f) => `
      <details class="astral-guide-provider">
        <summary>
          <strong>${escapeHtml(f.q)}</strong>
          <span class="astral-tag astral-tag-ghost">${escapeHtml(f.tag)}</span>
        </summary>
        <div class="astral-guide-provider-body">${f.a}</div>
      </details>
    `).join("");

    const providerCards = providers.map((p) => `
      <details class="astral-guide-provider">
        <summary>
          <span class="astral-guide-dot" style="background: ${providerColor(p.id)}"></span>
          <strong>${escapeHtml(p.name)}</strong>
          <span class="astral-tag">${p.recommended} recomend.</span>
          <span class="astral-tag astral-tag-ghost">${p.strategy}</span>
        </summary>
        <div class="astral-guide-provider-body">
          <div class="astral-guide-row"><span class="astral-guide-row-label">Cadastro</span><span>${escapeHtml(p.create)}</span></div>
          <div class="astral-guide-row"><span class="astral-guide-row-label">Estratégia</span><span>${p.strategy === "round-robin" ? "Round-robin — alterna entre as contas" : "Fallback — usa a próxima quando a anterior quebra"}</span></div>
          <div class="astral-guide-row"><span class="astral-guide-row-label">Rota</span><span>${escapeHtml(p.routing)}</span></div>
          <div class="astral-guide-row"><span class="astral-guide-row-label">Contas</span><span>${p.recommended} recomendadas · máximo ${p.max}</span></div>
          <div class="astral-guide-row"><span class="astral-guide-row-label">Quota</span><span>${escapeHtml(p.quota)}</span></div>
          <div class="astral-guide-tip">${escapeHtml(p.tip)}</div>
          <div class="astral-row" style="margin-top:8px">
            <button class="astral-btn" data-action="open-signup" data-url="${escapeHtml(p.signup)}">Abrir cadastro ${ICONS.external}</button>
          </div>
        </div>
      </details>
    `).join("");

    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Perguntas frequentes</h3>
          <span class="astral-tag astral-tag-ghost">FAQ oficial</span>
        </div>
        <p class="astral-sub">
          Baseado no guia oficial atualizado do AstralHub (<code>docs/FULL-GUIDELINE.md</code>).
          Clique em cada pergunta pra abrir a resposta.
        </p>
        ${faqCards}
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Visão geral</div>
        <div class="astral-hint">
          O <strong>AstralHub</strong> junta <strong>7 providers gratuitos</strong> de LLM num só
          endpoint OpenAI-compatível (<code>${ASTRAL_BASE}/v1</code>). Pra você usar bem:
          <ol class="astral-guide-ol">
            <li><strong>Instale e mantenha o AstralHub aberto</strong> (<code>127.0.0.1:4319</code>) — o plugin não substitui o app</li>
            <li>Crie <strong>contas</strong> em cada provider e adicione no AstralHub — pela aba <strong>Contas</strong> do plugin ou pela interface do app (o plugin não cria contas nos sites)</li>
            <li>Cada conta ganha uma <strong>rota</strong>: rota direta ou um dos 5 sandboxes <strong>WARP</strong> (IPs diferentes)</li>
            <li>Combina várias contas num <strong>combo</strong> — vira um "modelo virtual" com estratégia
              <em>round-robin</em> (distribui) ou <em>fallback</em> (usa a próxima quando a anterior quebra)</li>
          </ol>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Endpoints locais</h3>
          <span class="astral-tag astral-tag-ghost">127.0.0.1:4319</span>
        </div>
        <p class="astral-sub">
          O plugin já conecta o OpenCode na URL global. Se outro agente for usar o AstralHub, estas são as três formas de apontar:
        </p>
        <div class="astral-guide-row"><span class="astral-guide-row-label">Global</span><span><code>${ASTRAL_BASE}/v1</code> — todos os providers, modelos listados uma vez</span></div>
        <div class="astral-guide-row"><span class="astral-guide-row-label">Provider</span><span><code>${ASTRAL_BASE}/&lt;provider&gt;/v1</code> — <code>opencode</code>, <code>tokenharbor</code>, <code>nvidia</code>, <code>sandbase</code>, <code>tokenrouter</code>, <code>numes</code>, <code>ccode</code></span></div>
        <div class="astral-guide-row"><span class="astral-guide-row-label">Combos</span><span><code>${ASTRAL_BASE}/combos/v1</code> — só nomes de combo</span></div>
        <div class="astral-row" style="margin-top:8px">
          <button class="astral-btn" data-action="open-signup" data-url="https://github.com/saimuelbr/astralhub/blob/main/docs/FULL-GUIDELINE.md">Ver guia oficial completo ${ICONS.external}</button>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Direto vs WARP — quando usar cada</div>
        <div class="astral-hint">
          Cada provider costuma identificar você pelo <strong>IP + token da conta</strong>. Se você tem 3 contas
          e todas saem pelo seu IP real, o provider pode ligar uma à outra e cortar todas de uma vez.
          Os <strong>WARP sandboxes</strong> (WARP 1-5) do AstralHub dão IPs diferentes pra cada conta.
        </div>
        <ul class="astral-guide-ul">
          <li><strong>Rota direta</strong>: use pra <strong>1 conta por provider</strong>, a principal. Zero latência extra.</li>
          <li><strong>WARP 1 a 5</strong>: contas adicionais do mesmo provider — cada uma em um WARP diferente.
            Nunca ponha 2 contas do mesmo provider no mesmo WARP.</li>
          <li><strong>Máximo de 5 conexões WARP simultâneas</strong> — cada uma é um sandbox isolado com IP próprio e não afeta o seu sistema.</li>
          <li><strong>Sem app da Cloudflare</strong>: o WARP é nativo do AstralHub. Não deixe o Cloudflare One Client aberto — ele ocupa a porta que o WARP do AstralHub usa e impede a conexão.</li>
          <li><strong>Rotacionar WARP</strong>: no AstralHub, botão "Rotate WARP" troca o IP das sandboxes.
            Vale rodar 1x por dia ou quando sentir que bateu rate-limit cedo.</li>
        </ul>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Providers suportados</div>
        <div class="astral-hint" style="margin-bottom: 10px">Clique em cada um pra expandir cadastro, estratégia, rotas, limite de contas e quota.</div>
        ${providerCards}
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Combos — round-robin vs fallback</h3>
          <span class="astral-tag">recomendado: round-robin</span>
        </div>
        <p class="astral-sub">
          Um <strong>combo</strong> é um modelo virtual que o AstralHub expõe no <code>/v1/models</code>
          combinando várias contas. Você escolhe esse combo no OpenCode em vez de um modelo cru.
        </p>
        <div class="astral-grid-2">
          <div class="astral-stat-card">
            <div class="astral-card-head">
              <h3>Round-robin</h3>
            </div>
            <p class="astral-sub">Distribui requests entre as contas, uma por vez.</p>
            <ul class="astral-guide-ul">
              <li><strong>Pra quê</strong>: multiplicar a quota efetiva (3 contas × 1000 reqs = 3000 reqs)</li>
              <li><strong>Use em</strong>: TokenHarbor, NVIDIA, TokenRouter</li>
              <li><strong>Trade-off</strong>: se 1 conta quebrar, 1/3 dos requests falham</li>
            </ul>
          </div>
          <div class="astral-stat-card">
            <div class="astral-card-head">
              <h3>Fallback</h3>
            </div>
            <p class="astral-sub">Usa a conta 1 até quebrar, aí vai pra 2, depois 3…</p>
            <ul class="astral-guide-ul">
              <li><strong>Pra quê</strong>: queimar a conta 1 antes de tocar nas reservas</li>
              <li><strong>Use em</strong>: OpenCode, SandBase, Numes, CCode</li>
              <li><strong>Trade-off</strong>: a conta 1 queima rápido</li>
            </ul>
          </div>
        </div>
        <p class="astral-sub" style="margin-top:12px">
          <strong>Receita boa pra quem tá começando</strong>: 1 combo "mix-free" em round-robin
          juntando TokenHarbor + NVIDIA + TokenRouter (os 3 generosos). Pra pico, 1 combo "burst"
          em fallback com OpenCode + SandBase. CCode e Numes só se precisar.
        </p>
        <p class="astral-sub" style="margin-top:8px">
          Configurando <strong>todos os provedores</strong> como no guia e usando Combos, a média de uso fica em <strong>8–12 horas</strong> — não existe uso infinito.
        </p>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Passo-a-passo recomendado</div>
        <ol class="astral-guide-ol">
          <li>Instale e abra o AstralHub (<code>127.0.0.1:4319</code>) — o ponto do botão flutuante fica verde. Ele precisa ficar aberto junto com o Kore</li>
          <li>Crie <strong>1 conta de cada</strong> provider pra começar; não precisa das 7 de uma vez (método de cadastro em cada cartão acima)</li>
          <li>Adicione as contas na aba <strong>Contas</strong> do plugin (ou no AstralHub) e atribua a rota de cada uma: a primeira em "direto", as próximas em WARP 1, 2…</li>
          <li>Clique em <strong>Testar</strong> em cada conta — se der verde, tá ativa</li>
          <li>Crie 1 combo em round-robin pros providers generosos (TokenHarbor + NVIDIA + TokenRouter)</li>
          <li>Volte na aba <strong>Instalar</strong> do plugin → baixe e rode o <strong>auto-sync</strong> (ou o <code>install.bat</code>) pra atualizar o <code>opencode.json</code></li>
          <li>Abra conversa nova no OpenCode → selecione um modelo do grupo <strong>AstralHub (Kore)</strong></li>
        </ol>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Regras de ouro (guia oficial)</div>
        <ol class="astral-guide-ol">
          <li><strong>Respeite o máximo de contas de cada provider</strong> — passar do limite é a causa número 1 de flag, restrição e ban.</li>
          <li><strong>Espalhe as contas em rotas diferentes</strong> como o mapa de cada provider manda. Não rode todas pelo mesmo IP.</li>
          <li><strong>Quando todas as contas de um provider baterem o limite, pare</strong> — não adicione mais contas pra caçar cota.</li>
          <li><strong>No máximo 5 conexões WARP simultâneas.</strong></li>
          <li><strong>Crie as contas no site do provider primeiro</strong>, depois adicione na aba Contas do plugin (ou no AstralHub) com a estratégia e a rota recomendadas.</li>
          <li><strong>Prefira Combos</strong> a adicionar mais contas a um único provider.</li>
        </ol>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Problemas comuns</div>
        <ul class="astral-guide-ul">
          <li><strong>"AstralHub não detectado"</strong>: confira se o executável tá rodando e que a porta 4319 tá livre (não tem outro app usando).</li>
          <li><strong>WARP não conecta</strong>: feche o aplicativo da Cloudflare (One Client) — ele ocupa a porta que o WARP nativo do AstralHub usa.</li>
          <li><strong>Modelos no OpenCode somem</strong>: você reinstalou o plugin ou o <code>opencode.json</code> foi sobrescrito. Clique em Instalar de novo — é idempotente.</li>
          <li><strong>Erro 429 (rate limit)</strong>: a conta ativa queimou. Se for combo round-robin, o AstralHub pula sozinho pra próxima. Em fallback, idem. Se for conta única, rotacione o WARP ou troque de conta.</li>
          <li><strong>Erro 401 (unauthorized)</strong>: a API key da conta é inválida ou expirou. Recrie no painel do provider e atualize no AstralHub — exclua a conta antiga e adicione a nova na aba Contas do plugin.</li>
          <li><strong>Aba Contas offline ou "proxy ausente"</strong>: o AstralHub precisa estar aberto em <code>127.0.0.1:4319</code>, e o daemon do Kore em execução precisa ser o build com o proxy <code>/api/astral/*</code>. Atualize o Kore/plugin e reabra o painel.</li>
          <li><strong>Resposta muito lenta</strong>: o WARP tem overhead; se a conta direta não tem problema de rate-limit, use ela em rota direta pra latência menor.</li>
        </ul>
      </div>
    `;
  }

  // ========================================================================
  // Contas (proxy loopback do daemon: /api/astral/* → 127.0.0.1:4319/api/*)
  // ========================================================================

  async function astralProxy(method, path, body) {
    const base = (kore && kore.apiBase) || "http://127.0.0.1:41990";
    const init = { method, headers: {} };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(base + "/api/astral" + path, init);
    } catch (e) {
      return {
        ok: false, status: 0, code: "daemon_offline",
        message: "O daemon do Kore não respondeu em " + base + ". Reinicie o Kore e tente de novo.",
      };
    }
    const viaProxy = res.headers.get("X-Kore-Astral-Proxy") === "1";
    let data = null;
    const text = await res.text().catch(() => "");
    if (text) { try { data = JSON.parse(text); } catch { data = null; } }
    if (res.ok) return { ok: true, status: res.status, data };
    if (!viaProxy && res.status === 404) {
      return {
        ok: false, status: 404, code: "proxy_missing",
        message: "O daemon do Kore em execução não tem o proxy /api/astral/*. Feche o Kore e abra o build atualizado.",
      };
    }
    const errObj = data && typeof data.error === "object" && data.error ? data.error : null;
    const message = (errObj && errObj.message)
      || (typeof (data && data.error) === "string" ? data.error : "")
      || (data && data.message)
      || ("HTTP " + res.status);
    const code = (errObj && errObj.code) || (data && data.code) || ("http_" + res.status);
    return { ok: false, status: res.status, code, message };
  }

  function astralErrText(r) {
    if (!r) return "Erro desconhecido.";
    if (r.code === "quota_locked") {
      return "Bloqueada por cota gratuita: " + r.message + " (o AstralHub reativa sozinho no reset).";
    }
    if (r.code === "astral_offline") return "AstralHub offline ou inacessível em 127.0.0.1:4319 — abra o app.";
    if (r.code === "astral_timeout") return "O AstralHub não respondeu a tempo.";
    return r.message || ("HTTP " + (r.status || "?"));
  }

  function setFeedback(kind, text) {
    state.feedback = { kind, text: String(text || "") };
  }

  async function loadAccounts() {
    state.accountsLoading = true;
    let acc;
    let prov;
    try {
      [acc, prov] = await Promise.all([
        astralProxy("GET", "/accounts"),
        astralProxy("GET", "/providers"),
      ]);
    } finally {
      state.accountsLoading = false;
      state.accountsLoaded = true;
    }
    if (acc && acc.ok && Array.isArray(acc.data)) state.accounts = acc.data;
    if (prov && prov.ok && Array.isArray(prov.data)) state.providers = prov.data;
    state.accountsError = (acc && !acc.ok) ? acc : ((prov && !prov.ok) ? prov : null);
    return state.accountsError;
  }

  function warpOptions() {
    const list = state.health && state.health.warp && Array.isArray(state.health.warp.instances)
      ? state.health.warp.instances : [];
    return list.filter((w) => w && w.id && w.enabled !== false).map((w) => String(w.id));
  }

  function routeValueOf(a) {
    if (!a) return "auto";
    if (a.route === "warp") return a.warpId ? String(a.warpId) : "warp";
    if (a.route === "direct") return "direct";
    return "auto";
  }

  function routeLabelOf(a) {
    if (!a) return "Auto";
    if (a.route === "warp") return a.warpId ? "WARP " + String(a.warpId).replace(/^warp-?/i, "") : "WARP padrão";
    if (a.route === "direct") return "Direta";
    return "Auto";
  }

  function routeLabelText(patch) {
    if (!patch) return "";
    if (patch.route === "warp") return patch.warpId ? "WARP " + patch.warpId : "WARP padrão";
    if (patch.route === "direct") return "Direta";
    return "Auto";
  }

  function routeToPatch(value, extraWarpId) {
    if (value === "direct") return { route: "direct", warpId: null };
    if (value === "warp") return { route: "warp", warpId: null };
    if (value === "auto") return { route: "auto", warpId: null };
    const known = warpOptions();
    if (extraWarpId && !known.includes(extraWarpId)) known.push(extraWarpId);
    if (known.includes(value)) return { route: "warp", warpId: value };
    return { route: "auto", warpId: null };
  }

  function renderRouteOptions(selected, extraWarpId) {
    const warps = warpOptions();
    if (extraWarpId && !warps.includes(extraWarpId)) warps.push(extraWarpId);
    const opts = [
      ["auto", "Auto (padrão do gateway)"],
      ["direct", "Direta (IP real)"],
    ];
    if (selected === "warp") opts.push(["warp", "WARP padrão (gateway)"]);
    for (const id of warps) {
      const label = /^warp-?\d+$/i.test(id) ? "WARP " + id.replace(/^warp-?/i, "") + " (" + id + ")" : "WARP " + id;
      opts.push([id, label]);
    }
    return opts.map(([v, l]) => `<option value="${escapeHtml(v)}"${v === selected ? " selected" : ""}>${escapeHtml(l)}</option>`).join("");
  }

  function captureDraftInput(target) {
    const holder = target && target.closest ? target.closest("[data-draft-key]") : null;
    if (!holder) return;
    const field = target.getAttribute("data-field");
    if (!field) return;
    const key = holder.getAttribute("data-draft-key");
    const draft = state.drafts[key] || (state.drafts[key] = {});
    draft[field] = target.type === "checkbox" ? !!target.checked : String(target.value);
    state.acctDirty = true;
  }

  function draftField(key, field, fallback) {
    const d = state.drafts[key];
    return d && Object.prototype.hasOwnProperty.call(d, field) ? d[field] : fallback;
  }

  function draftChecked(key, field, fallback) {
    const d = state.drafts[key];
    return d && Object.prototype.hasOwnProperty.call(d, field) ? !!d[field] : !!fallback;
  }

  function parseIntInRange(raw, min, max) {
    const text = String(raw == null ? "" : raw).trim();
    if (!/^-?\d+$/.test(text)) return null;
    const n = Number(text);
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
  }

  function formatRemaining(untilMs) {
    const secs = Math.max(0, Math.round((Number(untilMs) - Date.now()) / 1000));
    if (secs < 60) return secs + "s";
    if (secs < 3600) return Math.floor(secs / 60) + "m";
    if (secs < 86400) return Math.floor(secs / 3600) + "h " + Math.floor((secs % 3600) / 60) + "m";
    return Math.floor(secs / 86400) + "d";
  }

  // ---- Login device do OpenCode (POST start, GET state, POST cancel) ----

  const LOGIN_STATUS_TEXT = {
    starting: "Iniciando autorização no opencode.ai…",
    pending: "Abra o link e confirme o código no navegador.",
    validating: "Validando a conta…",
    completed: "Conta OpenCode conectada.",
    failed: "Autorização falhou.",
    expired: "Código expirou — inicie de novo.",
    canceled: "Login cancelado.",
    idle: "",
  };

  function loginActive() {
    return !!(state.login && ["starting", "pending", "validating"].includes(state.login.status));
  }

  function stopLoginPoll() {
    if (state.loginTimer) { clearInterval(state.loginTimer); state.loginTimer = null; }
  }

  function applyLoginPayload(data) {
    const d = data && typeof data === "object" ? data : {};
    const session = d.session && typeof d.session === "object" ? d.session : null;
    const status = String(d.status || (session && session.status) || "idle");
    state.login = { session, status, message: String(d.message || ""), busy: false };
    if (!["starting", "pending", "validating"].includes(status)) stopLoginPoll();
  }

  function updateLoginBox() {
    if (!bodyEl) return;
    const box = bodyEl.querySelector("#astral-login-box");
    if (!box) return;
    box.innerHTML = renderLoginBox();
    bindLoginActions(box);
  }

  async function pollLoginState() {
    const r = await astralProxy("GET", "/login/opencode/state");
    if (!r.ok) {
      stopLoginPoll();
      state.login = { session: null, status: "failed", message: astralErrText(r), busy: false };
      updateLoginBox();
      return;
    }
    const prev = state.login ? state.login.status : "idle";
    applyLoginPayload(r.data);
    if (state.login.status === "completed" && prev !== "completed") {
      stopLoginPoll();
      setFeedback("good", "Login do OpenCode concluído — conta adicionada ao AstralHub.");
      toast("Conta OpenCode adicionada");
      await loadAccounts();
      if (activeTab === "accounts") render();
      return;
    }
    updateLoginBox();
    if (!loginActive()) stopLoginPoll();
  }

  function startLoginPoll() {
    stopLoginPoll();
    state.loginTimer = setInterval(() => { pollLoginState(); }, 3000);
  }

  async function startOpenCodeLogin() {
    if (state.login && state.login.busy) return;
    state.login = { session: null, status: "starting", message: "", busy: true };
    updateLoginBox();
    const r = await astralProxy("POST", "/login/opencode/start", {});
    if (!r.ok) {
      if (r.status === 409) {
        // Já existe login em andamento no AstralHub — puxa o código atual.
        state.login = { session: null, status: "starting", message: "", busy: false };
        await pollLoginState();
      } else {
        state.login = { session: null, status: "failed", message: astralErrText(r), busy: false };
        updateLoginBox();
        return;
      }
    } else {
      applyLoginPayload(r.data);
    }
    updateLoginBox();
    if (loginActive()) startLoginPoll();
  }

  function openAccountsTab() {
    const changed = activeTab !== "accounts";
    if (changed) {
      state.accountsLoaded = false;
      state.accountsError = null;
      state.feedback = null;
      state.acctDirty = false;
      state.drafts = {};
      state.editingId = null;
      state.confirmDeleteId = null;
    }
    activeTab = "accounts";
    render();
    if (changed) syncLoginState();
  }

  async function syncLoginState() {
    const r = await astralProxy("GET", "/login/opencode/state");
    if (!r.ok) return;
    const before = state.login ? state.login.status : "idle";
    applyLoginPayload(r.data);
    if (loginActive()) {
      if (!state.loginTimer) startLoginPoll();
      updateLoginBox();
      return;
    }
    if (state.login.status === "completed" && ["starting", "pending", "validating"].includes(before)) {
      setFeedback("good", "Login do OpenCode concluído — conta adicionada ao AstralHub.");
      toast("Conta OpenCode adicionada");
      await loadAccounts();
      if (activeTab === "accounts") render();
      return;
    }
    updateLoginBox();
  }

  function renderLoginBox() {
    const lg = state.login || {};
    const ses = lg.session;
    const status = lg.status || "idle";
    if (["starting", "pending", "validating"].includes(status)) {
      const msg = LOGIN_STATUS_TEXT[status] || "Aguardando autorização…";
      const expires = ses && ses.expiresAt ? ` · expira em ${formatRemaining(ses.expiresAt)}` : "";
      const code = ses && ses.userCode ? `<div class="astral-login-code">${escapeHtml(ses.userCode)}</div>` : "";
      const url = ses && ses.verificationUri
        ? `<div class="astral-acct-meta"><code class="astral-mono">${escapeHtml(ses.verificationUri)}</code></div>` : "";
      const openBtn = ses && ses.verificationUri
        ? `<button class="astral-btn primary" type="button" data-action="login-open" data-url="${escapeHtml(ses.verificationUri)}">Abrir opencode.ai pra autorizar ${ICONS.external}</button>` : "";
      const copyBtn = ses && ses.userCode
        ? `<button class="astral-btn" type="button" data-action="login-copy" data-code="${escapeHtml(ses.userCode)}">Copiar código</button>` : "";
      return `
        <div class="astral-hint">${escapeHtml(msg + expires)}</div>
        ${code}${url}
        <div class="astral-row">
          ${openBtn}${copyBtn}
          <button class="astral-btn" type="button" data-action="login-cancel">Cancelar login</button>
        </div>
      `;
    }
    if (status === "completed") {
      return `
        <div class="astral-good">Conta conectada ao AstralHub — ela já aparece na lista de contas acima.</div>
        <div class="astral-row">
          <button class="astral-btn" type="button" data-action="login-start">Entrar com outra conta OpenCode</button>
        </div>
      `;
    }
    if (status === "failed" || status === "expired" || status === "canceled") {
      const detail = (status === "failed" && lg.message) ? ` (${lg.message})` : "";
      return `
        <div class="astral-bad">${escapeHtml(LOGIN_STATUS_TEXT[status] + detail)}</div>
        <div class="astral-row">
          <button class="astral-btn primary" type="button" data-action="login-start">Tentar de novo</button>
        </div>
      `;
    }
    return `
      <div class="astral-row">
        <button class="astral-btn primary" type="button" data-action="login-start"${lg.busy ? " disabled" : ""}>${lg.busy ? "Iniciando…" : "Entrar com OpenCode"}</button>
        <span class="astral-hint-inline">Gera o código de dispositivo no opencode.ai e salva a conta já configurada no AstralHub.</span>
      </div>
    `;
  }

  function bindLoginActions(root) {
    const start = root.querySelector('[data-action="login-start"]');
    if (start) start.onclick = () => { startOpenCodeLogin(); };
    const cancel = root.querySelector('[data-action="login-cancel"]');
    if (cancel) cancel.onclick = async () => {
      cancel.disabled = true;
      stopLoginPoll();
      const r = await astralProxy("POST", "/login/opencode/cancel", {});
      if (r.ok) state.login = { session: null, status: "canceled", message: "cancelado por você.", busy: false };
      else state.login = { session: null, status: "failed", message: astralErrText(r), busy: false };
      updateLoginBox();
    };
    const open = root.querySelector('[data-action="login-open"]');
    if (open) open.onclick = () => openExternal(open.dataset.url || "");
    const copy = root.querySelector('[data-action="login-copy"]');
    if (copy) copy.onclick = async () => {
      const code = copy.dataset.code || "";
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code);
        toast("Código copiado.");
      } catch {
        toast("Não deu pra copiar — selecione o código na tela.");
      }
    };
  }

  // ---- Render da aba Contas ----

  function accountsByProvider() {
    const map = new Map();
    for (const a of state.accounts || []) {
      if (!a || !a.id) continue;
      const key = String(a.provider || "outros");
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(a);
    }
    return map;
  }

  function renderAccounts() {
    if (!state.accountsLoaded) {
      return `
        <div class="astral-card">
          <div class="astral-card-title">Contas no AstralHub</div>
          <div class="astral-hint">Carregando contas e provedores pelo proxy do daemon do Kore…</div>
        </div>
      `;
    }
    if (state.accountsError) {
      return `
        <div class="astral-card">
          <div class="astral-card-head">
            <h3>Contas no AstralHub</h3>
            <span class="astral-tag astral-tag-ghost">indisponível</span>
          </div>
          <div class="astral-bad" role="alert">${escapeHtml(astralErrText(state.accountsError))}</div>
          <p class="astral-sub">
            O painel de contas fala com o AstralHub pelo proxy loopback do daemon do Kore
            (<code>/api/astral/*</code> → <code>127.0.0.1:4319/api/*</code>). Confira se o AstralHub está
            aberto e se o daemon em execução já é o build com o proxy.
          </p>
          <div class="astral-row">
            <button class="astral-btn primary" type="button" data-action="accounts-refresh">Tentar de novo</button>
            <button class="astral-btn" type="button" data-action="accounts-open-guide">Ver Guia</button>
          </div>
        </div>
      `;
    }
    const accounts = state.accounts || [];
    const grouped = accountsByProvider();
    const order = PROVIDER_ORDER.slice();
    for (const key of grouped.keys()) if (!order.includes(key)) order.push(key);
    const groupsHtml = order.filter((p) => grouped.has(p)).map((p) => renderProviderAccounts(p, grouped.get(p))).join("");
    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Contas no AstralHub</h3>
          <span class="astral-tag">${accounts.filter((a) => a && a.enabled).length} ativa(s) de ${accounts.length}</span>
        </div>
        <p class="astral-sub">
          Adicione, edite, teste, ative, suspenda e remova contas — e defina a estratégia de cada
          provedor — sem sair do Kore. O AstralHub precisa estar aberto em <code>127.0.0.1:4319</code>.
        </p>
        ${state.feedback ? `<div class="astral-feedback ${state.feedback.kind === "good" ? "astral-good" : "astral-bad"}" role="status">${escapeHtml(state.feedback.text)}</div>` : ""}
        <div class="astral-row">
          <button class="astral-btn" type="button" data-action="accounts-refresh">Atualizar</button>
          <button class="astral-btn" type="button" data-action="accounts-open-guide">Regras de contas no Guia</button>
        </div>
      </div>
      ${groupsHtml || `
        <div class="astral-card">
          <div class="astral-card-title">Nenhuma conta cadastrada ainda</div>
          <div class="astral-hint">
            O <code>/v1/models</code> fica vazio enquanto não há conta ativa. Use o formulário abaixo
            (ou o login do OpenCode) pra adicionar a primeira conta — os modelos aparecem no OpenCode
            depois do auto-sync.
          </div>
        </div>
      `}
      ${renderAddAccountForm()}
      ${renderOpenCodeLoginCard()}
      ${renderProviderSettings()}
    `;
  }

  function renderProviderAccounts(provider, items) {
    const limits = PROVIDER_LIMITS[provider] || null;
    const p = (state.providers || []).find((x) => x && x.id === provider);
    const mode = (p && p.accountMode) || "fallback";
    const on = items.filter((a) => a && a.enabled).length;
    const over = limits && items.length > limits[1];
    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <span class="astral-guide-dot" style="background: ${providerColor(provider)}"></span>
          <h3>${escapeHtml(PROVIDER_LABEL[provider] || provider)}</h3>
          <span class="astral-tag astral-tag-ghost">${items.length}${limits ? ` · rec. ${limits[0]} · máx ${limits[1]}` : ""}</span>
          <span class="astral-tag">${escapeHtml(mode)}</span>
        </div>
        ${on === 0 ? `<div class="astral-hint">Nenhuma conta ativa neste provedor — o gateway não usa este provider enquanto todas estiverem desativadas.</div>` : ""}
        ${over ? `<div class="astral-bad">Acima do máximo recomendado (${limits[1]} contas): risco de flag/ban. Não adicione mais contas deste provedor.</div>` : ""}
        <div class="astral-model-list">
          ${items.map((a) => renderAccountRow(a)).join("")}
        </div>
      </div>
    `;
  }

  function renderAccountRow(a) {
    const id = String(a.id);
    const rt = (a.runtime && typeof a.runtime === "object") ? a.runtime : {};
    const enabled = !!a.enabled;
    const until = Math.max(Number(a.rateLimitedUntil) || 0, Number(rt.cooldownUntil) || 0);
    const waiting = until > Date.now();
    const autoDisabled = !!(a.autoDisabled || rt.autoDisabled);
    const reason = String(a.rateLimitReason || rt.rateLimitReason || "");
    const dotCls = (enabled && !waiting && !autoDisabled) ? "ok" : ((waiting || autoDisabled) ? "warn" : "off");
    const bits = [];
    if (enabled) bits.push(waiting ? `ativa · bloqueada por ${formatRemaining(until)}` : "ativa");
    else if (waiting) bits.push(`desativada · bloqueada por ${formatRemaining(until)}`);
    else bits.push("desativada");
    if (autoDisabled) bits.push("auto-desativada");
    if (reason) bits.push("motivo: " + reason);
    if (Number(rt.requests) > 0 || Number(rt.failures) > 0) {
      bits.push(`${Number(rt.requests) || 0} req · ${Number(rt.failures) || 0} falha(s)`);
    }
    if (rt.lastError) bits.push("último erro: " + String(rt.lastError).slice(0, 120));
    const editing = state.editingId === id;
    const confirmDelete = state.confirmDeleteId === id;
    return `
      <div class="astral-acct${editing ? " astral-acct-editing" : ""}">
        <div class="astral-acct-main">
          <div class="astral-acct-head">
            <span class="astral-acct-dot astral-acct-dot-${dotCls}"></span>
            <span class="astral-acct-label">${escapeHtml(a.label || "(sem rótulo)")}</span>
            <span class="astral-tag astral-tag-ghost">${escapeHtml(routeLabelOf(a))}</span>
            ${a.source === "device" ? `<span class="astral-tag astral-tag-ghost">device</span>` : ""}
            ${a.credits ? `<span class="astral-tag">${escapeHtml(String(a.credits))}</span>` : ""}
          </div>
          <div class="astral-acct-meta">
            <code class="astral-mono">${escapeHtml(id)}</code>
            · credencial ${a.credential ? "definida" : "ausente"}
            · peso ${Number(a.weight) || 0} · concorrência ${Number(a.concurrency) || 0}
            ${a.baseUrl ? ` · <code class="astral-mono">${escapeHtml(a.baseUrl)}</code>` : ""}
          </div>
          <div class="astral-acct-status">${escapeHtml(bits.join(" · "))}</div>
        </div>
        <div class="astral-row astral-acct-actions">
          <button class="astral-btn astral-btn-sm${enabled ? "" : " primary"}" type="button" data-action="acct-toggle" data-id="${escapeHtml(id)}">${enabled ? "Desativar" : "Ativar"}</button>
          <button class="astral-btn astral-btn-sm" type="button" data-action="acct-test" data-id="${escapeHtml(id)}">Testar</button>
          <button class="astral-btn astral-btn-sm" type="button" data-action="acct-edit" data-id="${escapeHtml(id)}">${editing ? "Fechar edição" : "Editar"}</button>
          ${enabled ? `<button class="astral-btn astral-btn-sm" type="button" data-action="acct-suspend" data-id="${escapeHtml(id)}">Suspender 30m</button>` : ""}
          <button class="astral-btn astral-btn-sm${confirmDelete ? " astral-btn-danger" : ""}" type="button" data-action="acct-delete" data-id="${escapeHtml(id)}">${confirmDelete ? "Confirmar exclusão" : "Excluir"}</button>
        </div>
        ${editing ? renderEditAccountForm(a) : ""}
      </div>
    `;
  }

  function renderEditAccountForm(a) {
    const key = "acct:" + a.id;
    const label = draftField(key, "label", a.label || "");
    const weight = draftField(key, "weight", String(a.weight || 1));
    const concurrency = draftField(key, "concurrency", String(a.concurrency || 2));
    const baseUrl = draftField(key, "baseUrl", a.baseUrl || "");
    const routeSel = draftField(key, "route", routeValueOf(a));
    const extraWarp = (a.route === "warp" && a.warpId) ? String(a.warpId) : null;
    return `
      <div class="astral-acct-edit" data-draft-key="${escapeHtml(key)}">
        <div class="astral-form-grid">
          <label class="astral-field">
            <span>Rótulo</span>
            <input class="astral-input" data-field="label" type="text" maxlength="80" value="${escapeHtml(label)}">
          </label>
          <label class="astral-field">
            <span>Rota de saída</span>
            <select class="astral-input" data-field="route">${renderRouteOptions(routeSel, extraWarp)}</select>
          </label>
          <label class="astral-field">
            <span>Peso (1–20)</span>
            <input class="astral-input" data-field="weight" type="number" min="1" max="20" value="${escapeHtml(weight)}">
          </label>
          <label class="astral-field">
            <span>Concorrência (1–64)</span>
            <input class="astral-input" data-field="concurrency" type="number" min="1" max="64" value="${escapeHtml(concurrency)}">
          </label>
          <label class="astral-field astral-field-wide">
            <span>Base URL (opcional — vazio usa a padrão do provedor)</span>
            <input class="astral-input" data-field="baseUrl" type="url" placeholder="${escapeHtml(PROVIDER_DEFAULT_URL[a.provider] || "https://…")}" value="${escapeHtml(baseUrl)}">
          </label>
        </div>
        <div class="astral-row">
          <button class="astral-btn primary" type="button" data-action="acct-save" data-id="${escapeHtml(a.id)}">Salvar</button>
          <button class="astral-btn" type="button" data-action="acct-cancel-edit" data-id="${escapeHtml(a.id)}">Cancelar</button>
        </div>
      </div>
    `;
  }

  function renderAddAccountForm() {
    const key = "add";
    const provider = draftField(key, "provider", "opencode");
    const label = draftField(key, "label", "");
    const credential = draftField(key, "credential", "");
    const route = draftField(key, "route", "auto");
    const weight = draftField(key, "weight", "1");
    const concurrency = draftField(key, "concurrency", "2");
    const enabled = draftChecked(key, "enabled", true);
    const limits = PROVIDER_LIMITS[provider] || null;
    return `
      <div class="astral-card" id="astral-add-form" data-draft-key="${escapeHtml(key)}">
        <div class="astral-card-head">
          <h3>Adicionar conta</h3>
          <span class="astral-tag astral-tag-ghost">POST /api/accounts</span>
        </div>
        <p class="astral-sub">
          Cole a API key/token da conta criada no site do provedor; o AstralHub gera o id
          (<code>&lt;provedor&gt;_&lt;8hex&gt;</code>).${limits ? ` Limite do provedor: <strong>${limits[0]} recomendadas · máximo ${limits[1]}</strong> — acima do máximo há risco de flag/ban.` : ""}
        </p>
        <div class="astral-form-grid">
          <label class="astral-field">
            <span>Provedor</span>
            <select class="astral-input" data-field="provider">
              ${PROVIDER_ORDER.map((id) => `<option value="${escapeHtml(id)}"${id === provider ? " selected" : ""}>${escapeHtml(PROVIDER_LABEL[id] || id)}</option>`).join("")}
            </select>
          </label>
          <label class="astral-field">
            <span>Rótulo (opcional)</span>
            <input class="astral-input" data-field="label" type="text" maxlength="80" placeholder="ex.: Conta principal" value="${escapeHtml(label)}">
          </label>
          <label class="astral-field astral-field-wide">
            <span>Credencial (API key ou token)</span>
            <input class="astral-input" data-field="credential" type="password" autocomplete="off" spellcheck="false" placeholder="cole a chave da conta (4 a 8192 caracteres)" value="${escapeHtml(credential)}">
          </label>
          <label class="astral-field">
            <span>Rota de saída</span>
            <select class="astral-input" data-field="route">${renderRouteOptions(route, null)}</select>
          </label>
          <label class="astral-field">
            <span>Peso (1–20)</span>
            <input class="astral-input" data-field="weight" type="number" min="1" max="20" value="${escapeHtml(weight)}">
          </label>
          <label class="astral-field">
            <span>Concorrência (1–64)</span>
            <input class="astral-input" data-field="concurrency" type="number" min="1" max="64" value="${escapeHtml(concurrency)}">
          </label>
        </div>
        <label class="astral-check">
          <input type="checkbox" data-field="enabled"${enabled ? " checked" : ""}>
          <span>Já adicionar ativa</span>
        </label>
        <div class="astral-row">
          <button class="astral-btn primary" type="button" data-action="acct-add">Adicionar conta</button>
          <span class="astral-hint-inline">OpenCode também aceita login por device no cartão abaixo (sem colar token).</span>
        </div>
      </div>
    `;
  }

  function renderOpenCodeLoginCard() {
    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Entrar com OpenCode</h3>
          <span class="astral-tag astral-tag-ghost">device login</span>
        </div>
        <p class="astral-sub">
          O jeito mais fácil de adicionar conta OpenCode: autoriza no navegador e o AstralHub cria a
          conta com o refresh token. Depois ajuste a rota (Direta ou WARP) na lista acima.
        </p>
        <div id="astral-login-box">${renderLoginBox()}</div>
      </div>
    `;
  }

  function renderProviderSettings() {
    const byId = new Map((state.providers || []).map((p) => [p && p.id, p]));
    const rows = PROVIDER_ORDER.map((id) => {
      const p = byId.get(id) || { id, baseUrl: "", accountMode: "fallback", apiKey: null, enabled: false };
      const key = "prov:" + id;
      const mode = draftField(key, "accountMode", p.accountMode === "round-robin" ? "round-robin" : "fallback");
      const baseUrl = draftField(key, "baseUrl", p.baseUrl || "");
      const apiKey = draftField(key, "apiKey", "");
      const hasKey = p.apiKey === "***" || (typeof p.apiKey === "string" && p.apiKey.length > 0);
      const open = state.openProvider === id ? " open" : "";
      return `
        <details class="astral-guide-provider" data-draft-key="${escapeHtml(key)}"${open}>
          <summary>
            <span class="astral-guide-dot" style="background: ${providerColor(id)}"></span>
            <strong>${escapeHtml(PROVIDER_LABEL[id] || id)}</strong>
            <span class="astral-tag astral-tag-ghost">${p.enabled ? "com conta ativa" : "sem conta ativa"}</span>
            <span class="astral-tag">${escapeHtml(mode)}</span>
          </summary>
          <div class="astral-guide-provider-body">
            <div class="astral-form-grid">
              <label class="astral-field">
                <span>Estratégia (accountMode)</span>
                <select class="astral-input" data-field="accountMode">
                  <option value="fallback"${mode === "fallback" ? " selected" : ""}>Fallback — usa a próxima quando a atual quebra</option>
                  <option value="round-robin"${mode === "round-robin" ? " selected" : ""}>Round-robin — alterna entre as contas</option>
                </select>
              </label>
              <label class="astral-field">
                <span>Base URL (vazio = padrão do provedor)</span>
                <input class="astral-input" data-field="baseUrl" type="url" placeholder="${escapeHtml(PROVIDER_DEFAULT_URL[id] || "https://…")}" value="${escapeHtml(baseUrl)}">
              </label>
              <label class="astral-field astral-field-wide">
                <span>API key do provedor (opcional)</span>
                <input class="astral-input" data-field="apiKey" type="password" autocomplete="off" spellcheck="false" placeholder="${hasKey ? "já definida — deixe vazio para manter" : "não definida (vazio)"}" value="${escapeHtml(apiKey)}">
              </label>
            </div>
            <div class="astral-row">
              <button class="astral-btn" type="button" data-action="provider-save" data-provider="${escapeHtml(id)}">Salvar ${escapeHtml(PROVIDER_LABEL[id] || id)}</button>
              <span class="astral-hint-inline">API key vazia não é enviada; <code>***</code> nunca vai de volta como chave.</span>
            </div>
          </div>
        </details>
      `;
    }).join("");
    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Estratégia e chaves por provedor</h3>
          <span class="astral-tag astral-tag-ghost">/api/providers</span>
        </div>
        <p class="astral-sub">
          Define o <strong>accountMode</strong> de cada provedor (fallback ou round-robin), a
          <code>baseUrl</code> opcional e a <code>apiKey</code> compartilhada do provedor. Abra o
          provedor pra editar.
        </p>
        ${rows}
      </div>
    `;
  }

  function readFieldValue(holder, name) {
    if (!holder) return "";
    const node = holder.querySelector(`[data-field="${name}"]`);
    return node ? String(node.value || "") : "";
  }

  function readFieldChecked(holder, name, fallback) {
    const node = holder && holder.querySelector(`[data-field="${name}"]`);
    return node ? !!node.checked : !!fallback;
  }

  function parseAccountBasics(fields) {
    const label = String((fields && fields.label) || "").trim();
    if (!label) return { ok: false, error: "Rótulo não pode ficar vazio." };
    if (label.length > 80) return { ok: false, error: "Rótulo pode ter no máximo 80 caracteres." };
    const weight = parseIntInRange(fields.weight, 1, 20);
    if (weight == null) return { ok: false, error: "Peso precisa ser um inteiro entre 1 e 20." };
    const concurrency = parseIntInRange(fields.concurrency, 1, 64);
    if (concurrency == null) return { ok: false, error: "Concorrência precisa ser um inteiro entre 1 e 64." };
    return { ok: true, label, weight, concurrency };
  }

  async function submitNewAccount(fields) {
    const f = fields || {};
    const provider = String(f.provider || "");
    if (!PROVIDER_ORDER.includes(provider)) {
      setFeedback("bad", "Provedor inválido.");
      render();
      return false;
    }
    const labelRaw = String(f.label || "").trim();
    const basics = parseAccountBasics({
      label: labelRaw || PROVIDER_LABEL[provider] || provider,
      weight: f.weight,
      concurrency: f.concurrency,
    });
    if (!basics.ok) { setFeedback("bad", basics.error); render(); return false; }
    const credential = String(f.credential || "").trim();
    if (credential.length < 4 || credential.length > 8192) {
      setFeedback("bad", "Credencial precisa ter entre 4 e 8192 caracteres (sem espaços nas pontas).");
      render();
      return false;
    }
    const routePatch = routeToPatch(f.route, null);
    const payload = Object.assign({
      provider,
      label: basics.label,
      credential,
      weight: basics.weight,
      concurrency: basics.concurrency,
      enabled: f.enabled !== false,
    }, routePatch);
    const r = await astralProxy("POST", "/accounts", payload);
    if (r.ok) {
      const newId = (r.data && r.data.id) || "?";
      setFeedback("good", `Conta adicionada: ${newId} (${PROVIDER_LABEL[provider] || provider} · ${routeLabelText(routePatch)}).`);
      toast("Conta adicionada: " + newId);
      delete state.drafts.add;
      state.confirmDeleteId = null;
      await loadAccounts();
    } else {
      setFeedback("bad", "Adicionar falhou: " + astralErrText(r));
    }
    render();
    return r.ok;
  }

  async function submitAccountEdit(id, fields) {
    const f = fields || {};
    const a = (state.accounts || []).find((x) => x && String(x.id) === id);
    if (!a) return false;
    const basics = parseAccountBasics(f);
    if (!basics.ok) { setFeedback("bad", basics.error); render(); return false; }
    const routePatch = routeToPatch(f.route, (a.route === "warp" && a.warpId) ? String(a.warpId) : null);
    const baseUrl = String(f.baseUrl || "").trim();
    const payload = Object.assign({
      label: basics.label,
      weight: basics.weight,
      concurrency: basics.concurrency,
      baseUrl: baseUrl || null,
    }, routePatch);
    const r = await astralProxy("PATCH", "/accounts/" + encodeURIComponent(id), payload);
    if (r.ok) {
      setFeedback("good", `Conta ${id} atualizada (${routeLabelText(routePatch)}).`);
      delete state.drafts["acct:" + id];
      state.editingId = null;
      await loadAccounts();
    } else {
      setFeedback("bad", "Salvar falhou: " + astralErrText(r));
    }
    state.confirmDeleteId = null;
    render();
    return r.ok;
  }

  async function toggleAccount(id, enable) {
    const r = await astralProxy("PATCH", "/accounts/" + encodeURIComponent(id), { enabled: !!enable });
    if (r.ok) {
      setFeedback("good", `Conta ${id} ${enable ? "ativada" : "desativada"}.`);
      delete state.drafts["acct:" + id];
      if (state.editingId === id) state.editingId = null;
      await loadAccounts();
    } else {
      setFeedback("bad", `${enable ? "Ativar" : "Desativar"} falhou: ${astralErrText(r)}`);
    }
    state.confirmDeleteId = null;
    render();
    return r.ok;
  }

  async function testAccount(id) {
    const r = await astralProxy("POST", "/accounts/" + encodeURIComponent(id) + "/test", {});
    if (r.ok) {
      const d = r.data || {};
      setFeedback("good", `Teste da conta ${id}: provider ${d.provider || "?"} · credencial ${d.credential ? "presente" : "ausente"}${d.baseUrl ? " · baseUrl " + d.baseUrl : ""}.`);
    } else {
      setFeedback("bad", "Teste falhou: " + astralErrText(r));
    }
    state.confirmDeleteId = null;
    render();
    return r.ok;
  }

  async function suspendAccount(id) {
    const r = await astralProxy("POST", "/accounts/" + encodeURIComponent(id) + "/suspend", {});
    if (r.ok) {
      setFeedback("good", `Conta ${id} suspensa por 30 minutos (religada sozinha depois do prazo).`);
      delete state.drafts["acct:" + id];
      if (state.editingId === id) state.editingId = null;
      await loadAccounts();
    } else {
      setFeedback("bad", "Suspender falhou: " + astralErrText(r));
    }
    state.confirmDeleteId = null;
    render();
    return r.ok;
  }

  async function deleteAccount(id) {
    const r = await astralProxy("DELETE", "/accounts/" + encodeURIComponent(id));
    if (r.ok) {
      setFeedback("good", `Conta ${id} excluída.`);
      delete state.drafts["acct:" + id];
      if (state.editingId === id) state.editingId = null;
      await loadAccounts();
    } else {
      setFeedback("bad", "Excluir falhou: " + astralErrText(r));
    }
    state.confirmDeleteId = null;
    render();
    return r.ok;
  }

  async function saveProviderSettings(provider, fields) {
    if (!PROVIDER_ORDER.includes(provider)) return false;
    const f = fields || {};
    const accountMode = f.accountMode === "round-robin" ? "round-robin" : "fallback";
    const baseUrl = String(f.baseUrl || "").trim();
    const apiKey = String(f.apiKey || "").trim();
    const payload = { accountMode, baseUrl };
    if (apiKey && apiKey !== "***") payload.apiKey = apiKey;
    const r = await astralProxy("PATCH", "/providers/" + encodeURIComponent(provider), payload);
    if (r.ok) {
      const extra = payload.apiKey ? " · apiKey atualizada" : "";
      setFeedback("good", `Provedor ${PROVIDER_LABEL[provider] || provider} atualizado: estratégia ${accountMode} · ${baseUrl ? "baseUrl " + baseUrl : "baseUrl padrão"}${extra}.`);
      delete state.drafts["prov:" + provider];
      state.openProvider = provider;
      await loadAccounts();
    } else {
      setFeedback("bad", "Salvar provedor falhou: " + astralErrText(r));
    }
    render();
    return r.ok;
  }

  function bindAccountsActions() {
    bodyEl.oninput = (e) => captureDraftInput(e.target);
    bodyEl.onchange = (e) => captureDraftInput(e.target);

    bodyEl.querySelectorAll("details[data-draft-key]").forEach((d) => {
      d.addEventListener("toggle", () => {
        const key = d.getAttribute("data-draft-key") || "";
        if (!key.startsWith("prov:")) return;
        const prov = key.slice(5);
        if (d.open) state.openProvider = prov;
        else if (state.openProvider === prov) state.openProvider = null;
      });
    });

    if (!state.accountsLoaded && !state.accountsLoading) {
      state.accountsLoading = true;
      loadAccounts().then(() => {
        if (activeTab === "accounts") { state.acctDirty = false; render(); }
      });
    }

    const each = (sel, handler) => {
      bodyEl.querySelectorAll(sel).forEach((el) => { el.onclick = () => handler(el); });
    };

    each('[data-action="accounts-refresh"]', async (el) => {
      el.disabled = true;
      state.acctDirty = false;
      state.editingId = null;
      state.confirmDeleteId = null;
      state.feedback = null;
      state.drafts = {};
      await loadAccounts();
      render();
    });

    each('[data-action="accounts-open-guide"]', () => {
      activeTab = "guide";
      render();
    });

    each('[data-action="acct-toggle"]', async (el) => {
      const id = String(el.dataset.id || "");
      const a = (state.accounts || []).find((x) => x && String(x.id) === id);
      if (!a) return;
      el.disabled = true;
      await toggleAccount(id, !a.enabled);
    });

    each('[data-action="acct-test"]', async (el) => {
      el.disabled = true;
      el.textContent = "Testando…";
      await testAccount(String(el.dataset.id || ""));
    });

    each('[data-action="acct-edit"]', (el) => {
      const id = String(el.dataset.id || "");
      state.confirmDeleteId = null;
      if (state.editingId === id) {
        state.editingId = null;
        delete state.drafts["acct:" + id];
      } else {
        state.editingId = id;
      }
      render();
    });

    each('[data-action="acct-cancel-edit"]', (el) => {
      const id = String(el.dataset.id || "");
      state.editingId = null;
      state.confirmDeleteId = null;
      delete state.drafts["acct:" + id];
      render();
    });

    each('[data-action="acct-save"]', async (el) => {
      const id = String(el.dataset.id || "");
      const form = el.closest("[data-draft-key]");
      if (!form) return;
      el.disabled = true;
      await submitAccountEdit(id, {
        label: readFieldValue(form, "label"),
        route: readFieldValue(form, "route"),
        weight: readFieldValue(form, "weight"),
        concurrency: readFieldValue(form, "concurrency"),
        baseUrl: readFieldValue(form, "baseUrl"),
      });
    });

    each('[data-action="acct-suspend"]', async (el) => {
      el.disabled = true;
      await suspendAccount(String(el.dataset.id || ""));
    });

    each('[data-action="acct-delete"]', async (el) => {
      const id = String(el.dataset.id || "");
      if (state.confirmDeleteId !== id) {
        state.confirmDeleteId = id;
        render();
        return;
      }
      el.disabled = true;
      await deleteAccount(id);
    });

    each('[data-action="provider-save"]', async (el) => {
      const provider = String(el.dataset.provider || "");
      const holder = el.closest("[data-draft-key]");
      if (!provider || !holder) return;
      el.disabled = true;
      await saveProviderSettings(provider, {
        accountMode: readFieldValue(holder, "accountMode"),
        baseUrl: readFieldValue(holder, "baseUrl"),
        apiKey: readFieldValue(holder, "apiKey"),
      });
    });

    const addBtn = bodyEl.querySelector('[data-action="acct-add"]');
    if (addBtn) addBtn.onclick = async () => {
      const form = bodyEl.querySelector("#astral-add-form");
      if (!form) return;
      addBtn.disabled = true;
      addBtn.textContent = "Adicionando…";
      await submitNewAccount({
        provider: readFieldValue(form, "provider"),
        label: readFieldValue(form, "label"),
        credential: readFieldValue(form, "credential"),
        route: readFieldValue(form, "route"),
        weight: readFieldValue(form, "weight"),
        concurrency: readFieldValue(form, "concurrency"),
        enabled: readFieldChecked(form, "enabled", true),
      });
    };

    bindLoginActions(bodyEl);
  }

  function bindGuideActions() {
    bodyEl.querySelectorAll('[data-action="open-signup"]').forEach((btn) => {
      btn.onclick = () => openExternal(btn.dataset.url);
    });
  }

  function providerColor(id) {
    const map = {
      opencode: "#8459ec",
      tokenharbor: "#4ade80",
      nvidia: "#76b900",
      sandbase: "#fbbf24",
      tokenrouter: "#38bdf8",
      numes: "#f472b6",
      ccode: "#ff8c6b",
    };
    return map[id] || "#888";
  }

  const INSTALLER_URL = "https://github.com/iTristaoo/kore-astralhub-wizard/raw/main/install.bat";
  const WATCHER_INSTALLER_URL = "https://github.com/iTristaoo/kore-astralhub-wizard/raw/main/install-watcher.bat";
  const WATCHER_PS1_URL = "https://github.com/iTristaoo/kore-astralhub-wizard/raw/main/astral-watcher.ps1";
  const WATCHER_UNINSTALL_URL = "https://github.com/iTristaoo/kore-astralhub-wizard/raw/main/uninstall-watcher.bat";
  const INSTALLER_SOURCE_URL = "https://github.com/iTristaoo/kore-astralhub-wizard/blob/main/install.ps1";
  const WATCHER_SOURCE_URL = "https://github.com/iTristaoo/kore-astralhub-wizard/blob/main/astral-watcher.ps1";

  // ---- Instalar (aba principal) ----
  function renderInstall() {
    if (!state.online) return renderOffline();
    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Antes de instalar</h3>
          <span class="astral-tag astral-tag-ghost">leia primeiro</span>
        </div>
        <p class="astral-sub">
          O plugin só conecta o AstralHub ao OpenCode — <strong>ele não traz cota pronta</strong>.
          Para os modelos aparecerem no seletor do Kore/OpenCode, você precisa:
        </p>
        <ol class="astral-guide-ol">
          <li><strong>Criar as contas nos provedores</strong> (OpenCode, TokenHarbor, NVIDIA, SandBase, TokenRouter, Numes, CCode) — o método de cadastro de cada um está na aba <strong>Guia</strong>.</li>
          <li><strong>Adicionar cada conta no AstralHub — ou direto na aba Contas deste plugin</strong> — e atribuir a estratégia (round-robin/fallback) e a rota de requisição (Direta ou WARP 1–5).</li>
          <li><strong>Manter o AstralHub aberto</strong> em <code>127.0.0.1:4319</code> sempre que for usar — sem ele o plugin fica offline e as requisições falham.</li>
        </ol>
        <div class="astral-row">
          <button class="astral-btn primary" data-action="go-accounts">Abrir aba Contas</button>
          <button class="astral-btn" data-action="go-guide">Abrir o Guia de contas e rotas</button>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Auto-sync</h3>
          <span class="astral-tag">recomendado</span>
        </div>
        <p class="astral-sub">
          Um processo fica em background verificando o AstralHub a cada 20 segundos.
          Quando detecta mudança, grava os ${state.models.length} modelos no
          <code>opencode.json</code> preservando o resto. Conectou conta nova? Em 20 segundos
          tá lá. Instala uma vez, acabou.
        </p>
        <div class="astral-row">
          <button class="astral-btn primary" data-action="download-watcher">Baixar auto-sync</button>
          <button class="astral-btn" data-action="download-watcher-uninstall">Desinstalar</button>
          <a href="#" data-action="view-watcher-source" class="astral-link-right">ver código fonte ${ICONS.external}</a>
        </div>
        <div id="astral-install-feedback" class="astral-sub" style="margin-top:4px"></div>
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Instalador de uma vez</h3>
        </div>
        <p class="astral-sub">
          Alternativa manual — você roda o <code>install.bat</code> cada vez que quiser atualizar.
          Mesma lógica, sem o watcher em background.
        </p>
        <div class="astral-row">
          <button class="astral-btn" data-action="download-installer">Baixar install.bat</button>
          <a href="#" data-action="view-source" class="astral-link-right">ver código fonte ${ICONS.external}</a>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Contas & WARP</h3>
        </div>
        <p class="astral-sub">
          Adicionar, editar, testar, ativar/desativar contas e definir a estratégia (fallback/round-robin)
          de cada provedor dá pra fazer na aba <strong>Contas</strong> aqui do plugin. Criar contas nos
          sites, rotacionar WARP e montar <strong>Combos</strong> continua sendo dentro do AstralHub.
        </p>
        <div class="astral-row">
          <button class="astral-btn primary" data-action="go-accounts">Abrir aba Contas</button>
          <button class="astral-btn" data-action="open-astralhub">Abrir AstralHub no GitHub ${ICONS.external}</button>
          <button class="astral-btn" data-action="refresh">Atualizar status</button>
        </div>
      </div>
    `;
  }

  function bindInstallActions() {
    const fb = bodyEl.querySelector("#astral-install-feedback");

    const goGuide = bodyEl.querySelector('[data-action="go-guide"]');
    if (goGuide) goGuide.onclick = () => { activeTab = "guide"; render(); };

    const goAccounts = bodyEl.querySelector('[data-action="go-accounts"]');
    if (goAccounts) goAccounts.onclick = () => { openAccountsTab(); };

    // Pra o watcher precisa baixar 2 arquivos (install-watcher.bat + astral-watcher.ps1 ficam na mesma pasta).
    // O install-watcher.bat procura astral-watcher.ps1 do lado dele (%~dp0), então a ordem importa.
    const dlWatcher = bodyEl.querySelector('[data-action="download-watcher"]');
    if (dlWatcher) dlWatcher.onclick = async () => {
      dlWatcher.disabled = true;
      const old = dlWatcher.textContent;
      dlWatcher.textContent = "Baixando…";
      try {
        // Baixa o .ps1 primeiro (fica na pasta Downloads), depois o .bat.
        await openExternal(WATCHER_PS1_URL);
        await new Promise(r => setTimeout(r, 400));
        await openExternal(WATCHER_INSTALLER_URL);
        if (fb) fb.innerHTML = `<span class="astral-good">2 arquivos baixados.</span> Abra a pasta Downloads, confirme que <code>astral-watcher.ps1</code> e <code>install-watcher.bat</code> estão juntos, e dê duplo-clique no <code>install-watcher.bat</code>.`;
        toast("2 arquivos baixados — rode o install-watcher.bat", 6000);
        dlWatcher.textContent = "Baixado";
      } catch (e) {
        if (fb) fb.innerHTML = `<span class="astral-bad">${escapeHtml(e.message || "Erro no download.")}</span>`;
      } finally {
        setTimeout(() => { dlWatcher.textContent = old; dlWatcher.disabled = false; }, 3000);
      }
    };

    const dlUninstall = bodyEl.querySelector('[data-action="download-watcher-uninstall"]');
    if (dlUninstall) dlUninstall.onclick = async () => {
      dlUninstall.disabled = true;
      const old = dlUninstall.textContent;
      dlUninstall.textContent = "Baixando…";
      try {
        await openExternal(WATCHER_UNINSTALL_URL);
        if (fb) fb.innerHTML = `<span class="astral-good">Download iniciado.</span> Abra Downloads e dê duplo-clique no <code>uninstall-watcher.bat</code>.`;
        toast("uninstall-watcher.bat baixando", 4000);
        dlUninstall.textContent = "Baixado";
      } catch (e) {
        if (fb) fb.innerHTML = `<span class="astral-bad">${escapeHtml(e.message || "Erro no download.")}</span>`;
      } finally {
        setTimeout(() => { dlUninstall.textContent = old; dlUninstall.disabled = false; }, 3000);
      }
    };

    const dl = bodyEl.querySelector('[data-action="download-installer"]');
    if (dl) dl.onclick = async () => {
      dl.disabled = true;
      const old = dl.textContent;
      dl.textContent = "Baixando…";
      // Primeiro tenta o caminho auto (opencode:// se tiver — raramente funciona em release,
      // mas é silencioso quando falha).
      const auto = await tryAutoInstall();
      if (auto) {
        if (fb) fb.innerHTML = `<span class="astral-good">Instalado automático em <code>${escapeHtml(auto.path)}</code> com ${auto.modelsCount} modelos.</span> Abra conversa nova no OpenCode.`;
        toast(`AstralHub integrado · ${auto.modelsCount} modelos`, 5000);
        dl.textContent = "Instalado";
        await refreshState();
        updateFabStatus();
        setTimeout(() => { dl.textContent = old; dl.disabled = false; }, 2500);
        return;
      }
      try {
        await openExternal(INSTALLER_URL);
        if (fb) fb.innerHTML = `<span class="astral-good">Download iniciado.</span> Abra Downloads e dê duplo-clique no <code>install.bat</code>.`;
        toast("install.bat baixando", 4000);
        dl.textContent = "Baixado";
      } catch (e) {
        if (fb) fb.innerHTML = `<span class="astral-bad">${escapeHtml(e.message || "Erro no download.")}</span>`;
      } finally {
        setTimeout(() => { dl.textContent = old; dl.disabled = false; }, 3000);
      }
    };

    const refresh = bodyEl.querySelector('[data-action="refresh"]');
    if (refresh) refresh.onclick = async () => {
      refresh.disabled = true;
      await refreshState();
      updateFabStatus();
      render();
    };

    const open = bodyEl.querySelector('[data-action="open-astralhub"]');
    if (open) open.onclick = () => openExternal("https://github.com/saimuelbr/astralhub");

    const viewSrc = bodyEl.querySelector('[data-action="view-source"]');
    if (viewSrc) viewSrc.onclick = (e) => { e.preventDefault(); openExternal(INSTALLER_SOURCE_URL); };

    const viewWatcherSrc = bodyEl.querySelector('[data-action="view-watcher-source"]');
    if (viewWatcherSrc) viewWatcherSrc.onclick = (e) => { e.preventDefault(); openExternal(WATCHER_SOURCE_URL); };
  }

  // ---- Modelos ----
  function renderModels() {
    if (!state.models.length) {
      return `
        <div class="astral-card">
          <div class="astral-card-title">Nenhum modelo disponível</div>
          <div class="astral-hint">
            O AstralHub respondeu <code>/v1/models</code> vazio. Adicione contas na aba
            <strong>Contas</strong> (ou na UI/CLI do AstralHub) pra ver modelos aqui.
          </div>
          <div class="astral-row" style="margin-top:10px">
            <button class="astral-btn primary" data-action="go-accounts">Abrir aba Contas</button>
            <button class="astral-btn" data-action="refresh-models">Recarregar</button>
          </div>
        </div>
      `;
    }
    const grouped = modelsByProvider();
    // Deduplica por name (AstralHub expoe cada modelo 2x: id curto + id com prefixo)
    const dedupeGroup = (items) => {
      const seen = new Map();
      for (const m of items.sort((a, b) => (a.id || "").length - (b.id || "").length)) {
        const key = m.name || m.id;
        if (!seen.has(key)) seen.set(key, m);
      }
      return Array.from(seen.values());
    };
    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Catálogo do AstralHub</h3>
          <span class="astral-tag">${state.models.length} modelos · ${grouped.length} providers</span>
        </div>
        <p class="astral-sub">
          Lista ao vivo de <code>/v1/models</code> no <code>${ASTRAL_BASE}</code>.
          Instale o auto-sync pra o OpenCode acompanhar automaticamente.
        </p>
        <div class="astral-row">
          <button class="astral-btn" data-action="refresh-models">Recarregar</button>
        </div>
      </div>
      ${grouped.map(([owner, items]) => {
        const deduped = dedupeGroup(items);
        return `
        <div class="astral-card">
          <div class="astral-card-head">
            <h3>${escapeHtml(PROVIDER_LABEL[owner] || owner)}</h3>
            <span class="astral-tag astral-tag-ghost">${deduped.length}${deduped.length !== items.length ? ` <span class="astral-sub">(${items.length} com alias)</span>` : ""}</span>
          </div>
          <div class="astral-model-list">
            ${deduped.map(m => `
              <div class="astral-model">
                <div class="astral-model-name">${escapeHtml(m.name || m.id)}</div>
                <div class="astral-model-meta">
                  <code class="astral-mono">${escapeHtml(m.id)}</code>${m.context_window ? ` · ctx ${formatNum(m.context_window)}` : ""}${m.max_output_tokens ? ` · out ${formatNum(m.max_output_tokens)}` : ""}
                </div>
              </div>
            `).join("")}
          </div>
        </div>
      `;}).join("")}
    `;
  }

  function bindModelsActions() {
    const r = bodyEl.querySelector('[data-action="refresh-models"]');
    if (r) r.onclick = async () => { r.disabled = true; r.textContent = "…"; await refreshState(); render(); };
    const goAccounts = bodyEl.querySelector('[data-action="go-accounts"]');
    if (goAccounts) goAccounts.onclick = () => { openAccountsTab(); };
  }

  // ---- Status ----
  function renderStatus() {
    const h = state.health || {};
    const warp = h.warp && Array.isArray(h.warp.instances) ? h.warp.instances : [];
    const bridgeUp = !!(h.bridge && h.bridge.up);
    const accTotal = (h.accounts && h.accounts.total) || 0;
    const accEnabled = (h.accounts && h.accounts.enabled) || 0;
    const providers = Array.isArray(h.providers) ? h.providers : [];
    const uptime = typeof h.uptimeMs === "number" ? Math.round(h.uptimeMs / 1000) : null;
    const warpUp = warp.filter(w => w && w.enabled).length;

    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>AstralHub</h3>
          ${h.version ? `<span class="astral-tag">v${escapeHtml(h.version)}</span>` : ""}
        </div>
        <div class="astral-grid-3">
          ${statTile("Conexão", "Online", "good")}
          ${statTile("Bridge TLS", bridgeUp ? "Up" : "Down", bridgeUp ? "good" : "warn")}
          ${statTile("Uptime", uptime != null ? formatUptime(uptime) : "—")}
        </div>
        <div class="astral-grid-3">
          ${statTile("Modelos", String(state.models.length))}
          ${statTile("Contas", `${accEnabled}<span class="astral-sub"> / ${accTotal}</span>`)}
          ${statTile("Providers", String(providers.length))}
        </div>
        <div class="astral-grid-3">
          ${statTile("WARP ativos", `${warpUp}<span class="astral-sub"> / ${warp.length}</span>`)}
          ${statTile("Endpoint", `<code class="astral-mono">${ASTRAL_BASE}</code>`)}
          ${statTile("Config", h.configPath ? `<code class="astral-mono">${escapeHtml(String(h.configPath).split(/[\\/]/).pop() || "")}</code>` : "—")}
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>OpenCode</h3>
          <span class="astral-tag astral-tag-ghost">via watcher</span>
        </div>
        <p class="astral-sub">
          A UI nativa do OpenCode no release do Kore não expõe a API de config pro plugin,
          então não dá pra ler o <code>opencode.json</code> daqui pra confirmar o estado do provider.
          Se você rodou o <code>install.bat</code> ou instalou o auto-sync, o bloco <code>astralhub</code>
          tá lá — só ver abrindo uma conversa nova no OpenCode.
        </p>
        <div class="astral-row">
          <button class="astral-btn" data-action="refresh">Atualizar</button>
        </div>
      </div>
    `;
  }

  // Mini status card fixo na sidebar — sempre visível em qualquer aba.
  function renderSideStatus() {
    const el = backdropEl && backdropEl.querySelector("#astral-side-status");
    if (!el) return;
    const h = state.health || {};
    const accEnabled = (h.accounts && h.accounts.enabled) || 0;
    const providers = Array.isArray(h.providers) ? h.providers.length : 0;

    if (!state.online) {
      el.innerHTML = `
        <div class="astral-side-card astral-side-card-offline">
          <div class="astral-side-card-head">
            <span class="astral-side-dot"></span>
            <span class="astral-side-card-title">Offline</span>
          </div>
          <div class="astral-side-card-sub">
            AstralHub não respondeu em <code class="astral-mono">:4319</code>
          </div>
          <button class="astral-btn astral-side-btn-full" data-action="side-retry" type="button">
            Tentar de novo
          </button>
        </div>
      `;
      const btn = el.querySelector('[data-action="side-retry"]');
      if (btn) btn.onclick = async () => { await refreshState(); updateFabStatus(); render(); };
      return;
    }

    el.innerHTML = `
      <div class="astral-side-card">
        <div class="astral-side-card-head">
          <span class="astral-side-dot astral-side-dot-ok"></span>
          <span class="astral-side-card-title">Online</span>
          ${h.version ? `<span class="astral-side-card-ver">v${escapeHtml(h.version)}</span>` : ""}
        </div>
        <div class="astral-side-metrics">
          <div class="astral-side-metric">
            <div class="astral-side-metric-label">Modelos</div>
            <div class="astral-side-metric-value">${state.models.length}</div>
          </div>
          <div class="astral-side-metric">
            <div class="astral-side-metric-label">Contas</div>
            <div class="astral-side-metric-value">${accEnabled}</div>
          </div>
          <div class="astral-side-metric">
            <div class="astral-side-metric-label">Providers</div>
            <div class="astral-side-metric-value">${providers}</div>
          </div>
        </div>
      </div>
      <button class="astral-btn primary astral-side-btn-full" data-action="side-install" type="button">
        Baixar auto-sync
      </button>
    `;
    const inst = el.querySelector('[data-action="side-install"]');
    if (inst) inst.onclick = async () => { activeTab = "install"; render(); };
  }

  function statTile(label, valueHtml, state) {
    const cls = state ? ` astral-stat-${state}` : "";
    return `
      <div class="astral-stat-card">
        <div class="astral-stat-label">${escapeHtml(label)}</div>
        <div class="astral-stat${cls}">${valueHtml}</div>
      </div>
    `;
  }

  function bindStatusActions() {
    const refresh = bodyEl.querySelector('[data-action="refresh"]');
    if (refresh) refresh.onclick = async () => {
      refresh.disabled = true;
      await refreshState();
      updateFabStatus();
      render();
    };
  }

  // ---- Offline ----
  function renderOffline() {
    return `
      <div class="astral-offline">
        <h3>AstralHub não detectado</h3>
        <p>
          O plugin precisa do AstralHub rodando em <code>127.0.0.1:4319</code>.
          Baixe o executável, abra, e clique em "Tentar de novo".
        </p>
        <div class="astral-row" style="justify-content:center">
          <button class="astral-btn astral-btn-primary" data-action="retry">Tentar de novo</button>
          <button class="astral-btn" data-action="download">Baixar AstralHub</button>
        </div>
      </div>
    `;
  }

  function bindOfflineActions() {
    const retry = bodyEl.querySelector('[data-action="retry"]');
    if (retry) retry.onclick = async () => {
      retry.disabled = true; retry.textContent = "Verificando…";
      await refreshState(); updateFabStatus(); render();
    };
    const dl = bodyEl.querySelector('[data-action="download"]');
    if (dl) dl.onclick = () => openExternal("https://github.com/saimuelbr/astralhub/releases");
  }

  // ========================================================================
  // helpers
  // ========================================================================

  function modelsByProvider() {
    const buckets = new Map();
    for (const m of state.models) {
      const key = (m.owned_by || m.provider || "outros").toLowerCase();
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(m);
    }
    return Array.from(buckets.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatNum(n) {
    n = Number(n || 0);
    if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(0) + "k";
    return String(n);
  }

  function formatUptime(secs) {
    if (secs < 60) return secs + "s";
    if (secs < 3600) return Math.floor(secs / 60) + "m";
    if (secs < 86400) return Math.floor(secs / 3600) + "h " + Math.floor((secs % 3600) / 60) + "m";
    return Math.floor(secs / 86400) + "d";
  }

  // ========================================================================
  // boot
  // ========================================================================

  // O poll de 20s não pode re-renderizar a aba Contas por cima de um input em
  // edição, de um form aberto, de uma confirmação de exclusão ou de um login
  // em andamento — nesses casos o próprio handler atualiza a tela.
  function accountsPollBlocked() {
    if (state.acctDirty || state.editingId || state.confirmDeleteId || state.loginTimer) return true;
    const ae = document && document.activeElement;
    if (ae && bodyEl && typeof bodyEl.contains === "function" && bodyEl.contains(ae)) {
      const tag = String(ae.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return true;
    }
    return false;
  }

  function boot() {
    mountFab();
    refreshState().then(updateFabStatus);
    state.pollTimer = setInterval(() => refreshState().then(async () => {
      updateFabStatus();
      if (!bodyEl) return;
      if (activeTab === "accounts") {
        if (accountsPollBlocked()) return;
        await loadAccounts();
        if (bodyEl && activeTab === "accounts" && !accountsPollBlocked()) render();
        return;
      }
      render();
    }), POLL_INTERVAL);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
