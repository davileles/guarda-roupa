# Guarda-roupa virtual

App de página única (pt-BR) para montar a ficha de estilo, catalogar peças, combinar looks e avaliar compras, inclusive a partir do link de um produto ou de uma página inteira de loja (garimpo).

O mesmo `index.html` roda em dois lugares:

- **Dentro do Claude (artifact):** IA e dados pela própria conta Claude. Lá o app não abre sites; a análise de link fica escondida.
- **Site próprio (GitHub Pages):** IA e leitura de páginas pelo servidor em `server/` (Railway); dados no IndexedDB do navegador ("Salvo só neste navegador").

## Recursos

- **Ficha:** medidas, tamanhos, gostos e análise de estilo com a estação da coloração pessoal (uma das 12) e a paleta.
- **Peças:** foto com fundo recortado no próprio navegador (canvas, sem biblioteca; liga e desliga na folha), preço opcional, contador de usos e ordenação por uso. Na lista de desejos, o bloco "Valeria ter" junta o que faltou nas sugestões e nas malas.
- **Looks:** Hoje (look do dia pelo clima e pela ocasião), Sugerir, Mala (mala enxuta com checklist salvo), Diário (últimos 30 dias, custo por uso) e Salvos ("Usei hoje" em looks e peças).
- **Avaliar:** print ou link; no garimpo e no produto avaliado mostra o look que a peça nova fecha com as suas e salva o look com ela. Campo "O que você procura?" direciona o garimpo.
- **Estilista:** conversa com a IA sobre o que você tem no armário. A conversa não é salva.

Previsão do tempo (só no site): o navegador consulta direto a Open-Meteo (`geocoding-api.open-meteo.com` e `api.open-meteo.com`, sem chave). Dentro do Claude o clima é escolhido à mão.

Documentos guardados: `profile`, `item_*` (com `preco` opcional), `look_*`, `uso_AAAA-MM-DD` (peças e looks usados no dia), `mala_*` e `lacunas`.

## Estrutura

```
index.html          app (o GitHub Pages serve a raiz)
server/server.js    API em Node 20+, sem dependências
server/package.json
```

## Como rodar

**GitHub Pages:** publicar a branch principal a partir da raiz (`/`). Antes, ajustar no `index.html` a linha:

```js
const API_BASE = "https://GUARDA-ROUPA-API.up.railway.app"; // API_BASE
```

**Railway:** criar um serviço a partir deste repositório com **Root Directory = `server`**. O start é `npm start` (`node server.js`). Gerar um domínio público e colocá-lo em `API_BASE`.

Local: `cd server && ANTHROPIC_API_KEY=... node server.js` (porta 3000).

## Variáveis de ambiente do servidor

| Variável | Padrão | Para quê |
|---|---|---|
| `ANTHROPIC_API_KEY` | (vazia) | Chave da API. Sem ela, `/api/ia` responde 503 `sem_chave`. Nunca é logada. |
| `ORIGENS` | `https://davileles.github.io` | Origens aceitas no CORS, separadas por vírgula. `http://localhost:*` e `http://127.0.0.1:*` são sempre aceitas. |
| `MODELO_PADRAO` | `claude-sonnet-5-5` | Modelo das análises completas. |
| `MODELO_RAPIDO` | `claude-haiku-5-5` | Modelo da triagem e do preenchimento pela foto. |
| `LIMITE_HORA_IP` | `30` | Chamadas de IA por IP por hora. |
| `LIMITE_DIA` | `400` | Chamadas de IA por dia, somando todos. |
| `LIMITE_PAGINAS_HORA_IP` | `60` | Leituras de página e de imagem por IP por hora. |
| `PORT` | `3000` | Porta (o Railway define sozinho). |
| `PERMITIR_LOCAL` | (desligado) | `1` só em testes: libera IPs privados e portas fora de 80/443. Nunca ligar em produção. |

## Rotas

- `GET /health` → `{ ok, ia }`
- `POST /api/ia` → `{ prompt, imagens?, urlsImagem?, nivel? }` → `{ texto, imagensUsadas }`
- `POST /api/pagina` → `{ url }` → dados do produto ou lista de produtos da página
- `GET /api/imagem?url=` → bytes da imagem (para reduzir a foto no navegador)

## Limites e proteções

- CORS só para as origens da lista; POST de outra origem (ou sem origem) recebe 403.
- Limites de uso em memória (zeram quando o servidor reinicia); estouro → 429.
- Busca de páginas e imagens protegida contra SSRF: só http/https, portas 80/443, sem usuário/senha na URL, recusa IPs privados, locais e de metadados (inclusive após redirecionamentos, até 4), tempo máximo de 12 s, teto de 3 MB por página e 5 MB por imagem.
- Corpo JSON até 12 MB; prompt até 200 KB; até 6 imagens enviadas e 8 por URL.
- Erros da Anthropic não são repassados ao navegador (só status e tipo no log).

## O que não funciona

- Lojas que bloqueiam robôs (Cloudflare, captcha, 403) → o app pede o print do produto.
- Páginas montadas só por JavaScript, sem dados no HTML → o app pede o link do produto ou o print.
- Fora do Claude, os dados ficam só no navegador em que foram salvos.
