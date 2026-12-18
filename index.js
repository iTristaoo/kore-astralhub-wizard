// AstralHub Bridge · plugin Kore que mostra os modelos do AstralHub e gera
// a config pra adicionar o AstralHub como provider no OpenCode.
//
// Falar com o AstralHub do browser é limitado por CORS:
//   /live, /health, /v1/models → funcionam (passam pelo Kore que injeta Allow-Origin)
//   /api/* (admin)             → bloqueados pelo próprio AstralHub (check de Origin)
// Então o plugin usa SÓ o que funciona. Gerenciar contas/WARP: na UI/CLI do AstralHub.

(() => {
  "use strict";

  const PLUGIN_ID = "kore-astralhub-wizard";
  const ASTRAL_BASE = "http://127.0.0.1:4319";
  const POLL_INTERVAL = 20000;

  // Nomes amigáveis dos providers do AstralHub (owned_by → label).
  const PROVIDER_LABEL = {
    nvidia: "NVIDIA NIM",
    opencode: "OpenCode",
    tokenharbor: "TokenHarbor",
    sandbase: "SandBase",
    tokenrouter: "TokenRouter",
    numes: "Numes.ai",
    ccode: "CCode",
  };

  const state = {
    online: false,
    health: null,
    models: [],
    pollTimer: null,
  };

  let fabEl = null;
  let backdropEl = null;
  let bodyEl = null;
  let activeTab = "status";

  const kore = window.Kore || {};
  const toast = (msg, ms) => (kore.toast ? kore.toast(msg, ms || 3500) : console.log("[astral]", msg));

  // Abre URL externa pelo daemon do Kore (webbrowser.open; Electron bloqueia window.open).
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
  // Cliente AstralHub — chama SÓ endpoints sem check de Origin.
  // Importante: NÃO mandar Content-Type em GETs (dispara preflight CORS).
  // ========================================================================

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

  async function detect() {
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

  async function refreshState() {
    await detect();
    if (!state.online) {
      state.health = null;
      state.models = [];
      return;
    }
    try { state.health = await astralGet("/health"); } catch { state.health = null; }
    try {
      const m = await astralGet("/v1/models");
      state.models = Array.isArray(m && m.data) ? m.data : [];
    } catch { state.models = []; }
  }

  function modelsByProvider() {
    const buckets = new Map();
    for (const m of state.models) {
      const key = (m.owned_by || m.provider || "outros").toLowerCase();
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(m);
    }
    return Array.from(buckets.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }

  // ========================================================================
  // Snippet opencode.json — gerado dinâmico dos /v1/models atuais.
  // ========================================================================

  function buildOpencodeConfig() {
    const models = {};
    for (const m of state.models) {
      const id = m.id;
      if (!id) continue;
      const name = m.name || m.id;
      const owner = m.owned_by || m.provider;
      models[id] = owner ? { name: `${name} (${PROVIDER_LABEL[owner] || owner})` } : { name };
    }
    return {
      astralhub: {
        name: "AstralHub (Kore)",
        package: "@ai-sdk/openai-compatible",
        settings: {
          baseURL: "http://127.0.0.1:4319/v1",
          apiKey: "astral-local",
        },
        models,
      },
    };
  }

  function configAsText() {
    return JSON.stringify(buildOpencodeConfig(), null, 2);
  }

  // ========================================================================
  // UI · botão flutuante
  // ========================================================================

  function mountFab() {
    if (fabEl) return;
    fabEl = document.createElement("button");
    fabEl.id = "astral-fab";
    fabEl.type = "button";
    fabEl.innerHTML = '<span class="astral-dot"></span><span>AstralHub</span>';
    fabEl.onclick = openModal;
    document.body.appendChild(fabEl);
    if (typeof kore.registerCleanup === "function") {
      kore.registerCleanup(() => {
        try { fabEl && fabEl.remove(); } catch {}
        try { backdropEl && backdropEl.remove(); } catch {}
        if (state.pollTimer) clearInterval(state.pollTimer);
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
  // UI · modal
  // ========================================================================

  function openModal() {
    if (backdropEl) return;
    backdropEl = document.createElement("div");
    backdropEl.id = "astral-backdrop";
    backdropEl.onclick = (e) => { if (e.target === backdropEl) closeModal(); };

    const modal = document.createElement("div");
    modal.id = "astral-modal";
    modal.innerHTML = `
      <div class="astral-header">
        <div class="astral-title">AstralHub Bridge <span class="astral-badge">v1.1</span></div>
        <button class="astral-close" type="button" aria-label="Fechar">×</button>
      </div>
      <div class="astral-tabs">
        <button class="astral-tab" data-tab="status">Status</button>
        <button class="astral-tab" data-tab="models">Modelos</button>
        <button class="astral-tab" data-tab="integrate">Integrar no OpenCode</button>
      </div>
      <div class="astral-body" id="astral-body"></div>
    `;
    backdropEl.appendChild(modal);
    document.body.appendChild(backdropEl);
    bodyEl = modal.querySelector("#astral-body");
    modal.querySelector(".astral-close").onclick = closeModal;
    for (const btn of modal.querySelectorAll(".astral-tab")) {
      btn.onclick = () => { activeTab = btn.dataset.tab; render(); };
    }
    document.addEventListener("keydown", onEscape);
    refreshState().then(() => { updateFabStatus(); render(); });
    render();
  }

  function closeModal() {
    if (backdropEl) { backdropEl.remove(); backdropEl = null; bodyEl = null; }
    document.removeEventListener("keydown", onEscape);
  }

  function onEscape(e) { if (e.key === "Escape") closeModal(); }

  function render() {
    if (!bodyEl) return;
    const tabs = backdropEl.querySelectorAll(".astral-tab");
    for (const t of tabs) t.dataset.active = String(t.dataset.tab === activeTab);
    if (!state.online) {
      bodyEl.innerHTML = renderOffline();
      bindOfflineActions();
      return;
    }
    if (activeTab === "status")    { bodyEl.innerHTML = renderStatus();    bindStatusActions();    return; }
    if (activeTab === "models")    { bodyEl.innerHTML = renderModels();    bindModelsActions();    return; }
    if (activeTab === "integrate") { bodyEl.innerHTML = renderIntegrate(); bindIntegrateActions(); return; }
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

    return `
      <div class="astral-card">
        <div class="astral-card-title">Visão geral</div>
        <div class="astral-status-grid">
          <div class="astral-stat">
            <div class="astral-stat-label">AstralHub</div>
            <div class="astral-stat-value astral-good">Online${h.version ? ` · v${escapeHtml(h.version)}` : ""}</div>
          </div>
          <div class="astral-stat">
            <div class="astral-stat-label">Bridge (TLS)</div>
            <div class="astral-stat-value ${bridgeUp ? "astral-good" : "astral-warn"}">${bridgeUp ? "Up" : "Down"}</div>
          </div>
          <div class="astral-stat">
            <div class="astral-stat-label">WARP sandboxes</div>
            <div class="astral-stat-value">${warp.filter(w => w && w.enabled).length}<span class="astral-sub"> / ${warp.length}</span></div>
          </div>
          <div class="astral-stat">
            <div class="astral-stat-label">Contas</div>
            <div class="astral-stat-value">${accEnabled}<span class="astral-sub"> / ${accTotal}</span></div>
          </div>
          <div class="astral-stat">
            <div class="astral-stat-label">Providers configurados</div>
            <div class="astral-stat-value">${providers.length}</div>
          </div>
          <div class="astral-stat">
            <div class="astral-stat-label">Modelos disponíveis</div>
            <div class="astral-stat-value">${state.models.length}</div>
          </div>
          ${uptime != null ? `
          <div class="astral-stat">
            <div class="astral-stat-label">Uptime</div>
            <div class="astral-stat-value">${formatUptime(uptime)}</div>
          </div>` : ""}
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">O que o plugin faz</div>
        <div class="astral-hint">
          Mostra tudo o que o AstralHub oferece e gera a config pra <strong>adicionar o AstralHub
          como provider no OpenCode</strong> — depois disso os modelos aparecem no seletor de
          modelos (<em>Build > ...</em>) junto com Kafox, Groq, etc.
        </div>
        <div class="astral-row" style="margin-top:12px">
          <button class="astral-btn astral-btn-primary" data-action="go-integrate">Ir pra integração ↗</button>
          <button class="astral-btn" data-action="refresh">Atualizar</button>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Gerenciar contas & WARP</div>
        <div class="astral-hint">
          Criar contas, rotacionar WARP e configurar combos é feito na UI/CLI do próprio
          AstralHub. A API admin do AstralHub bloqueia chamadas cross-origin do Kore
          (<code>403 cross-origin admin request rejected</code>), então o plugin não consegue
          fazer isso daqui.
        </div>
        <div class="astral-row" style="margin-top:10px">
          <button class="astral-btn" data-action="open-astralhub">Abrir repo do AstralHub</button>
        </div>
      </div>
    `;
  }

  function bindStatusActions() {
    const goBtn = bodyEl.querySelector('[data-action="go-integrate"]');
    if (goBtn) goBtn.onclick = () => { activeTab = "integrate"; render(); };
    const refresh = bodyEl.querySelector('[data-action="refresh"]');
    if (refresh) refresh.onclick = async () => {
      refresh.disabled = true; refresh.textContent = "Atualizando…";
      await refreshState();
      updateFabStatus();
      render();
    };
    const open = bodyEl.querySelector('[data-action="open-astralhub"]');
    if (open) open.onclick = () => openExternal("https://github.com/saimuelbr/astralhub");
  }

  // ---- Modelos ----
  function renderModels() {
    if (!state.models.length) {
      return `
        <div class="astral-card">
          <div class="astral-card-title">Nenhum modelo disponível</div>
          <div class="astral-hint">
            O AstralHub respondeu <code>/v1/models</code> vazio. Isso acontece quando nenhum
            provider tem conta configurada. Adicione contas na UI/CLI do AstralHub e recarregue.
          </div>
          <div class="astral-row" style="margin-top:10px">
            <button class="astral-btn" data-action="refresh-models">Recarregar</button>
          </div>
        </div>
      `;
    }
    const grouped = modelsByProvider();
    return `
      <div class="astral-card">
        <div class="astral-card-title">${state.models.length} modelos em ${grouped.length} providers</div>
        <div class="astral-hint">
          Lista ao vivo de <code>/v1/models</code> do AstralHub. Depois de integrar no OpenCode
          (aba ao lado), esses modelos aparecem no seletor.
        </div>
        <div class="astral-row" style="margin-top:10px">
          <button class="astral-btn" data-action="refresh-models">Atualizar</button>
        </div>
      </div>
      ${grouped.map(([owner, items]) => `
        <div class="astral-card">
          <div class="astral-card-title">${escapeHtml(PROVIDER_LABEL[owner] || owner)} <span class="astral-count">${items.length}</span></div>
          <div class="astral-model-list">
            ${items.map(m => `
              <div class="astral-model">
                <div class="astral-model-name">${escapeHtml(m.name || m.id)}</div>
                <div class="astral-model-meta">
                  <code>${escapeHtml(m.id)}</code>
                  ${m.context_window ? `· ctx ${formatNum(m.context_window)}` : ""}
                  ${m.max_output_tokens ? `· out ${formatNum(m.max_output_tokens)}` : ""}
                </div>
              </div>
            `).join("")}
          </div>
        </div>
      `).join("")}
    `;
  }

  function bindModelsActions() {
    const r = bodyEl.querySelector('[data-action="refresh-models"]');
    if (r) r.onclick = async () => { r.disabled = true; r.textContent = "…"; await refreshState(); render(); };
  }

  // ---- Integrar no OpenCode ----
  function renderIntegrate() {
    const configText = configAsText();
    const configEscaped = escapeHtml(configText);
    return `
      <div class="astral-card">
        <div class="astral-card-title">Como funciona</div>
        <div class="astral-hint">
          O OpenCode carrega providers do arquivo <code>opencode.json</code>. Vou gerar um
          bloco <strong>astralhub</strong> com todos os ${state.models.length} modelos de hoje
          e você cola dentro da seção <code>"providers"</code>. Depois é só abrir uma conversa
          nova e selecionar o modelo.
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Passo 1 · Copiar a config</div>
        <div class="astral-hint">Snippet pronto, com todos os ${state.models.length} modelos agrupados por provider:</div>
        <pre class="astral-code" id="astral-config"><code>${configEscaped}</code></pre>
        <div class="astral-row" style="margin-top:8px">
          <button class="astral-btn astral-btn-primary" data-action="copy-config">📋 Copiar config</button>
          <button class="astral-btn" data-action="refresh-config">Recarregar modelos</button>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Passo 2 · Abrir o opencode.json</div>
        <div class="astral-hint">
          Fica em <code>~/.config/opencode/opencode.json</code>. Clique abaixo pra abrir a
          pasta no seu gerenciador de arquivos.
        </div>
        <div class="astral-row" style="margin-top:8px">
          <button class="astral-btn" data-action="open-config-dir">📁 Abrir pasta do opencode.json</button>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Passo 3 · Colar dentro de "providers"</div>
        <div class="astral-hint">
          Abra o <code>opencode.json</code> num editor. Se já tiver outros providers (tipo
          <em>kafox</em>, <em>xingchi</em>…), adicione uma vírgula depois do último e cole o
          bloco <strong>astralhub</strong>. Se o arquivo for novo, use este modelo:
        </div>
        <pre class="astral-code"><code>${escapeHtml('{\n  "providers": {\n    ' + configText.split('\n').slice(1, -1).join('\n    ') + '\n  }\n}')}</code></pre>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Passo 4 · Reabrir conversa no OpenCode</div>
        <div class="astral-hint">
          Abra uma conversa nova (ou troque de sessão) e clique no seletor de modelo (<em>Build > …</em>).
          Vai aparecer o grupo <strong>AstralHub (Kore)</strong> com os modelos.
          <br/><br/>
          <strong>Dica:</strong> se o AstralHub ganhar/perder modelos (ex: você adicionar conta nova),
          volte aqui, clique <em>Recarregar modelos</em> e cole o snippet atualizado por cima
          do antigo.
        </div>
      </div>
    `;
  }

  function bindIntegrateActions() {
    const copy = bodyEl.querySelector('[data-action="copy-config"]');
    if (copy) copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(configAsText());
        toast("Config copiada — cole dentro de \"providers\" no opencode.json", 5000);
      } catch (e) {
        // fallback: seleciona o <pre> pro user copiar manual
        const pre = bodyEl.querySelector("#astral-config");
        if (pre) {
          const range = document.createRange();
          range.selectNodeContents(pre);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
        }
        toast("Não deu pra copiar automático — texto selecionado, use Ctrl+C", 5000);
      }
    };
    const refresh = bodyEl.querySelector('[data-action="refresh-config"]');
    if (refresh) refresh.onclick = async () => {
      refresh.disabled = true; refresh.textContent = "Atualizando…";
      await refreshState(); updateFabStatus(); render();
    };
    const openDir = bodyEl.querySelector('[data-action="open-config-dir"]');
    if (openDir) openDir.onclick = async () => {
      const paths = [
        "file:///" + (navigator.userAgent.includes("Windows")
          ? "C:/Users/" + (await guessUser()) + "/.config/opencode/"
          : "~/.config/opencode/"),
      ];
      for (const p of paths) {
        try { await openExternal(p); return; } catch {}
      }
      toast("Abra manualmente: ~/.config/opencode/opencode.json", 5500);
    };
  }

  async function guessUser() {
    // Best-effort: pega o nome do user do Kore apiBase não tem isso.
    // Usa env.USERNAME via um truque: abre uma pasta home.
    // Como não dá pra ler env no plugin, retorna placeholder.
    return "SEU_USUARIO";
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
        <p class="astral-hint" style="margin-top:14px; text-align:center">
          Em caso de dúvida: <a href="#" data-action="open-repo-astral">github.com/saimuelbr/astralhub</a>
        </p>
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
    const repo = bodyEl.querySelector('[data-action="open-repo-astral"]');
    if (repo) repo.onclick = (e) => { e.preventDefault(); openExternal("https://github.com/saimuelbr/astralhub"); };
  }

  // ========================================================================
  // helpers
  // ========================================================================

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

  function boot() {
    mountFab();
    refreshState().then(updateFabStatus);
    state.pollTimer = setInterval(() => refreshState().then(() => {
      updateFabStatus();
      if (bodyEl) render();
    }), POLL_INTERVAL);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
