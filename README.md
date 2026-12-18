# AstralHub Bridge

Plugin do Kore que **instala o AstralHub como provider do OpenCode em 1 clique**. Depois disso, todos os modelos do AstralHub (NVIDIA Nemotron, Kimi K3.1, DeepSeek V4.1, Minimax, Step 5, etc.) aparecem no seletor de modelos do OpenCode (**Build > …**) junto com os outros providers que você já tem (Kafox, Groq, etc.).

Zero arrastar arquivo. Zero copiar texto. Zero rodar `.bat` ou `.exe`.

## O que acontece no clique

1. Plugin lê seu `opencode.json` via `opencode:///api/config` (protocolo interno do Kore, já autenticado — é o mesmo canal que a UI oficial usa)
2. Puxa todos os modelos do AstralHub via `GET http://127.0.0.1:4319/v1/models`
3. Monta o bloco `astralhub` com `baseURL` apontando pro gateway OpenAI-compatible do AstralHub e todos os modelos agrupados
4. Escreve o `opencode.json` modificado via `POST opencode:///api/experimental/fs/write`
5. Pronto — abra conversa nova no OpenCode e selecione um modelo do grupo **AstralHub (Kore)**

Quando o AstralHub ganhar modelos novos (ex: você adicionar conta), volta no plugin e clica em **Atualizar** — mesmo fluxo, só preserva sua `apiKey` customizada se tiver trocado.

## Instalação

**No Kore** → `Plugins (Vercel)` → busque por `AstralHub Bridge` → `Instalar`. O botão flutuante aparece no canto inferior direito.

## O que o plugin não faz (e por quê)

- ❌ Criar contas em providers (OpenCode, TokenHarbor, NVIDIA, etc.) — faça na UI/CLI do próprio AstralHub
- ❌ Rotacionar WARPs ou editar combos — idem, no AstralHub

**Motivo**: a API admin do AstralHub (`/api/*`) rejeita qualquer request cross-origin com `403 cross-origin admin request rejected`. O Kore já injeta `Access-Control-Allow-Origin` em todas as respostas de `127.0.0.1`, mas o AstralHub decide no próprio handler — só aceita Origin `http://localhost` ou `http://127.0.0.1`. Como o plugin roda com Origin `https://opencode.ai`, o AstralHub recusa. O que **passa** sem check de Origin é:

- `GET /live` — healthcheck
- `GET /health` — status detalhado (usado na aba Status)
- `GET /v1/models` — lista de modelos (o que o plugin usa pra instalar)
- `POST /v1/chat/completions` — inference (usado pelo OpenCode depois da integração)

## Permissões usadas

- `ui.inject` — injeta o botão flutuante e o modal
- `ui.network` — fala com AstralHub (`127.0.0.1:4319`), com o Kore daemon (`127.0.0.1:41990/api/open-url`) e com o OpenCode in-process via `opencode://`
- `storage.read` — lê preferências locais (prefixo `kore.pl.kore-astralhub-wizard.*`)

## Créditos

- [Kore / OpenNexus](https://github.com/RyanNXZ9/Kore) — RyanNXZ9
- [AstralHub](https://github.com/saimuelbr/astralhub) — saimuelbr

## Licença

MIT.
