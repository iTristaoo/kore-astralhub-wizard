# AstralHub Bridge

Plugin do Kore que mostra todos os modelos do [AstralHub](https://github.com/saimuelbr/astralhub) dentro do Kore e gera a config pronta pra adicionar o AstralHub como provider no OpenCode.

Depois de integrar, os modelos do AstralHub (NVIDIA Nemotron, Kimi K3.1, DeepSeek V4.1, etc.) aparecem no seletor de modelos do OpenCode (**Build > …**) junto com os outros providers que você já tem configurados (Kafox, Groq, etc.).

## O que o plugin faz

- 🟢 **Detecta** se o AstralHub está rodando em `127.0.0.1:4319`
- 📊 **Status**: bridge TLS, WARP sandboxes ativos, contas configuradas, versão
- 📚 **Lista todos os modelos** de todos os providers do AstralHub (ao vivo, via `/v1/models`)
- ⚙️ **Gera o snippet JSON** pro `opencode.json` com todos os modelos agrupados por provider
- 📋 Botão pra copiar a config e abrir a pasta do `opencode.json`

## O que o plugin NÃO faz (e por quê)

- ❌ **Criar contas em providers** (OpenCode, TokenHarbor, NVIDIA, etc.) — faça na UI/CLI do próprio AstralHub
- ❌ **Rotacionar WARPs** ou editar combos — idem, no AstralHub
- ❌ **Gerenciar configurações do AstralHub** — idem

**Motivo**: a API admin do AstralHub (`/api/*`) bloqueia qualquer request cross-origin com `403 cross-origin admin request rejected`. O Kore já injeta `Access-Control-Allow-Origin` em todas as respostas de `127.0.0.1`, mas o AstralHub decide no próprio handler — só aceita Origin `http://localhost` ou `http://127.0.0.1`. Como o plugin roda com Origin `https://opencode.ai` (UI do OpenCode no Electron do Kore), o AstralHub recusa.

As rotas que **funcionam** sem check de Origin:
- `GET /live` — healthcheck
- `GET /health` — status detalhado
- `GET /v1/models` — lista de modelos (OpenAI-compatible)
- `POST /v1/chat/completions` — inference (usado pelo OpenCode depois da integração)

## Como instalar

**No Kore** → `Plugins (Vercel)` → busque por `AstralHub Bridge` → `Instalar`.

Ou cole a URL do repositório em `Plugins (Vercel) > Instalar do GitHub`.

## Como integrar com o OpenCode

1. Abra o AstralHub (certifique-se que está em `127.0.0.1:4319`)
2. Abra o modal do plugin no Kore (botão flutuante **AstralHub** no canto inferior direito)
3. Aba **Integrar no OpenCode**
4. Clique em **📋 Copiar config**
5. Clique em **📁 Abrir pasta do opencode.json** (ou abra manualmente `~/.config/opencode/opencode.json`)
6. Dentro de `"providers": { … }`, cole o bloco `astralhub` (adicionando vírgula depois do último provider existente, se houver)
7. Salve e abra uma conversa nova no OpenCode — os modelos aparecem no seletor como **AstralHub (Kore)**

Exemplo de `opencode.json` resultante:

```json
{
  "providers": {
    "kafox": { "…": "…" },
    "astralhub": {
      "name": "AstralHub (Kore)",
      "package": "@ai-sdk/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:4319/v1",
        "apiKey": "astral-local"
      },
      "models": {
        "thinkingmachines/inkling-2-small": { "name": "Inkling 2 Small (NVIDIA NIM)" },
        "moonshotai/kimi-k3.1-pro":          { "name": "Kimi K3.1 Pro (NVIDIA NIM)" }
      }
    }
  }
}
```

### Quando o AstralHub ganhar novos modelos

Volte na aba **Integrar no OpenCode**, clique **Recarregar modelos**, copie o snippet atualizado e substitua o bloco antigo no `opencode.json`.

## Permissões usadas

- `ui.inject` — injeta o botão flutuante e o modal
- `ui.network` — fala com o AstralHub em `127.0.0.1:4319` e com o Kore daemon pra abrir URLs/pastas
- `storage.read` — lê preferências locais (prefixo `kore.pl.kore-astralhub-wizard.*`)

## Créditos

- [Kore / OpenNexus](https://github.com/RyanNXZ9/Kore) — RyanNXZ9
- [AstralHub](https://github.com/saimuelbr/astralhub) — saimuelbr

## Licença

MIT. Veja `LICENSE`.
