# Guarda-roupa virtual

App de página única (pt-BR) para montar a ficha de estilo, catalogar peças, combinar looks e avaliar compras, inclusive a partir do link de um produto ou de uma página inteira de loja (garimpo).

O mesmo `index.html` roda em dois lugares:

- **Dentro do Claude (artifact):** IA e dados pela própria conta Claude. Lá o app não abre sites; a análise de link fica escondida.
- **Site próprio (GitHub Pages):** IA e leitura de páginas pelo servidor em `server/` (Railway); dados no IndexedDB do navegador ("Salvo só neste navegador").

## Recursos

- **Ficha:** medidas, tamanhos, gostos e análise de estilo com a estação da coloração pessoal (uma das 12) e a paleta.
- **Peças:** foto com fundo recortado no próprio navegador (canvas, sem biblioteca; liga e desliga na folha), preço opcional, contador de usos e ordenação por uso. Na lista de desejos, o bloco "Valeria ter" junta o que faltou nas sugestões e nas malas.
- **Looks:** Hoje (look do dia pelo clima e pela ocasião), Sugerir, Mala (mala enxuta com checklist salvo), Diário (últimos 30 dias, custo por uso) e Salvos ("Usei hoje" em looks e peças).
- **Looks com peças de loja (só no site, com catálogo ligado):** em Sugerir, "Completar com lojas" ou "Look inteiro de loja" (`/api/catalogo/looks`); em "Valeria ter", "Ver opções no catálogo" (`/api/catalogo/buscar`). Salvar o look guarda os produtos na lista de desejos com link de afiliado.
- **Avaliar:** print ou link; no garimpo e no produto avaliado mostra o look que a peça nova fecha com as suas e salva o look com ela. Campo "O que você procura?" direciona o garimpo.
- **Garimpo em etapas:** corta por orçamento ("Até quanto por peça") e tamanho da ficha, mede a cor real de cada foto (sem IA), faz a triagem por texto só com mais de 12 opções, ranqueia com fotos, lê os detalhes dos finalistas e fecha o veredito com 2 fotos cada; o bloco "Como cheguei aqui" mostra cada corte e o motivo.
- **Estilista:** conversa com a IA sobre o que você tem no armário. A conversa não é salva.

Previsão do tempo (só no site): o navegador consulta direto a Open-Meteo (`geocoding-api.open-meteo.com` e `api.open-meteo.com`, sem chave). Dentro do Claude o clima é escolhido à mão.

Documentos guardados: `profile`, `item_*` (com `preco` opcional), `look_*`, `uso_AAAA-MM-DD` (peças e looks usados no dia), `mala_*`, `lacunas` e `retornos` (Gostei e Não gostei em looks e peças sugeridas, com motivo opcional; até 60).

## Estrutura

```
index.html          app (o GitHub Pages serve a raiz)
server/server.js    API em Node 20+, sem dependências
server/catalogo.js  catálogo de lojas (feeds da Awin) em memória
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
| `LIMITE_PAGINAS_HORA_IP` | `60` | Leituras de página por IP por hora. |
| `LIMITE_IMAGENS_HORA_IP` | `600` | Imagens por `/api/imagem` por IP por hora (o garimpo mede a cor de até 60 fotos; aceita `largura`, aplicada só na CDN da Shopify). |
| `PORT` | `3000` | Porta (o Railway define sozinho). |
| `PERMITIR_LOCAL` | (desligado) | `1` só em testes: libera IPs privados e portas fora de 80/443. Nunca ligar em produção. |

## Rotas

- `GET /health` → `{ ok, ia, catalogo }`
- `POST /api/ia` → `{ prompt, imagens?, urlsImagem?, nivel? }` → `{ texto, imagensUsadas }`
- `POST /api/pagina` → `{ url }` → dados do produto ou lista de produtos da página; na página geral da loja (home), `tipo: "secoes"` com `secoes: [{ nome, url }]` tiradas do menu
  - Tira parâmetros de rastreio (`utm_*`, `_gl`, `gclid`, `fbclid`…) antes de buscar. Coleções de lojas Shopify (`/collections/<handle>`) são lidas pelo catálogo estruturado (`products.json`, até 500 produtos): uma entrada por produto e cor, com tamanhos disponíveis e até 8 `etiquetas` (`fonte: "shopify"`, até 500 entradas, `totalNaLoja`); produto Shopify ganha `cor`, `cores` e `tamanhos` pelo `/products/<handle>.js`.
- `GET /api/imagem?url=` → bytes da imagem (para reduzir a foto no navegador)

## Limites e proteções

- CORS só para as origens da lista; POST de outra origem (ou sem origem) recebe 403.
- Limites de uso em memória (zeram quando o servidor reinicia); estouro → 429.
- Busca de páginas e imagens protegida contra SSRF: só http/https, portas 80/443, sem usuário/senha na URL, recusa IPs privados, locais e de metadados (inclusive após redirecionamentos, até 4), tempo máximo de 12 s, teto de 3 MB por página e 5 MB por imagem.
- Corpo JSON até 12 MB; prompt até 200 KB; até 6 imagens enviadas e 8 por URL.
- Erros da Anthropic não são repassados ao navegador (só status e tipo no log).

## Catálogo de lojas

O servidor mantém **em memória** um catálogo de roupas das lojas parceiras (feeds de afiliado da Awin; padrão C&A e Renner), usado para buscar produtos e para montar looks com produtos de loja conforme a ficha de estilo. Código em `server/catalogo.js`; sem dependências e sem banco de dados.

- Na subida (sem atrasar o `listen`) e a cada `CATALOGO_HORAS`: baixa a lista de feeds, escolhe os feeds `active` das lojas configuradas e atualizados há menos de `CATALOGO_DIAS_VALIDADE` dias, e importa um por vez (gzip + CSV em streaming; 180 s e 400 MB descompactados no máximo por feed; feed com erro não derruba os outros). Só baixa de `https://ui.awin.com` e `https://productdata.awin.com`.
- Descarta: sem nome/link/imagem/preço, fora de estoque, infantil, casa/beleza/eletrônicos, roupa íntima e de dormir, conjuntos e o que não cair numa categoria do app. Classifica gênero, categoria, família de cor, estampa e formalidade por regras de palavras. Variações por tamanho (e o mesmo produto em dois feeds) viram um item só, com os tamanhos unidos e o menor preço.
- O catálogo novo é montado à parte e trocado de uma vez; durante a atualização as buscas usam o anterior. Se a atualização falhar (ou perder mais da metade dos produtos por erro de feed), o anterior continua.
- Cache para reinícios em `os.tmpdir()/guarda-roupa-catalogo.jsonl.gz`: se tiver menos de `CATALOGO_HORAS`, o servidor carrega dele em vez de baixar.
- **Memória:** cerca de 750 bytes por produto (teste com feed sintético de 150 mil linhas → 40 mil produtos: +29 MB de heap, importação em ~3 s, busca em 2 a 11 ms). No teto padrão de 150 mil produtos, ~110 MB de heap.
- **O link de cada produto (`link`) é de afiliado** (`aw_deep_link` da Awin): compras por ele geram comissão.

| Variável | Padrão | Para quê |
|---|---|---|
| `AWIN_LISTA_FEEDS` | (vazia) | URL secreta da lista de feeds da Awin (`.../publisher/<id>/<chave>/1/feedList`). Sem ela o catálogo fica desligado (rotas → 503 `sem_catalogo`). Nunca é logada; logs mascaram a chave e a `apikey`. |
| `CATALOGO_LOJAS` | `C&A BR;Renner` | Anunciantes, separados por `;`; casa por "contém", sem diferenciar maiúsculas. |
| `CATALOGO_MAX_PRODUTOS` | `150000` | Teto de produtos (após agrupar variações). Ao atingir, para de importar e marca `limiteAtingido` no status. |
| `CATALOGO_HORAS` | `24` | Intervalo entre atualizações (e validade do cache). |
| `CATALOGO_DIAS_VALIDADE` | `30` | Ignora feeds cujo `Last Imported` é mais antigo que isso. |
| `CATALOGO_URL_TESTE_LOCAL` | (desligado) | `1` só em testes: aceita `http://localhost` nas URLs da Awin. |

Rotas (mesmo CORS e regras de origem das demais):

- `GET /api/catalogo/status` → `{ ligado, atualizando, total, porLoja, porGenero, porCategoria, atualizadoEm, feeds: [{ loja, feed, linhas, aceitos, erro? }], limiteAtingido?, erro? }`
- `POST /api/catalogo/buscar` → `{ genero?, categorias?, cores?, precoMax?, tamanho?, texto?, lojas?, limite?, semente? }` → `{ total, produtos: [...] }` (conta no limite de páginas por IP)
- `POST /api/catalogo/looks` → `{ perfil, ocasiao, clima?, modo, pecas?, precoMaxPorPeca?, quantidade?, foco?, semente? }` → `{ looks: [{ titulo, porque, produtos, pecas, total }], aviso, candidatos }` (uma chamada de IA; conta no limite de IA)
- `GET /health` também traz `catalogo: <total de produtos>`.

Erros: 400 `entrada`/`json`, 429 `limite`, 502 `ia`, 503 `sem_catalogo`, `atualizando` (primeira carga em andamento) ou `sem_chave`.

## O que não funciona

- Lojas que bloqueiam robôs (Cloudflare, captcha, 403) → o app pede o print do produto.
- Páginas montadas só por JavaScript, sem dados no HTML → o app pede o link do produto ou o print.
- Fora do Claude, os dados ficam só no navegador em que foram salvos.
