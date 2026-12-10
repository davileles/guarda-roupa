// Servidor do Guarda-roupa virtual: IA (Anthropic) e leitura de páginas de lojas.
// Node 20+, sem dependências: só módulos nativos e o fetch global.
import http from 'node:http';
import dns from 'node:dns';
import net from 'node:net';
import * as catalogo from './catalogo.js';

/* ---------- Configuração ---------- */
const PORT = Number(process.env.PORT) || 3000;
const CHAVE = process.env.ANTHROPIC_API_KEY || '';
const ANTHROPIC_URL = process.env.ANTHROPIC_URL || 'https://api.anthropic.com/v1/messages'; // só testes trocam
const ORIGENS = (process.env.ORIGENS || 'https://davileles.github.io').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
const MODELO_PADRAO = process.env.MODELO_PADRAO || 'claude-sonnet-5-5';
const MODELO_RAPIDO = process.env.MODELO_RAPIDO || 'claude-haiku-5-5';
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : d; };
const LIMITE_HORA_IP = num(process.env.LIMITE_HORA_IP, 30);
const LIMITE_DIA = num(process.env.LIMITE_DIA, 400);
const LIMITE_PAGINAS_HORA_IP = num(process.env.LIMITE_PAGINAS_HORA_IP, 60);
const LIMITE_IMAGENS_HORA_IP = num(process.env.LIMITE_IMAGENS_HORA_IP, 600); // o garimpo mede a cor de até 60 fotos por página
const PERMITIR_LOCAL = process.env.PERMITIR_LOCAL === '1'; // só testes: libera IPs privados e outras portas

const MAX_CORPO = 12 * 1024 * 1024;
const MAX_PROMPT = 200 * 1024;
const MAX_PAGINA = 3 * 1024 * 1024;
const MAX_IMAGEM = 5 * 1024 * 1024;
const MAX_JSON_COLECAO = 6 * 1024 * 1024;
const MAX_JSON_PRODUTO = 2 * 1024 * 1024;
const MAX_IMG_IA = Math.floor(3.75 * 1024 * 1024); // base64 fica abaixo de 5 MB, o teto por imagem da API
const MAX_TOTAL_IMG_IA = 20 * 1024 * 1024;
const TEMPO_BUSCA = 12000;
const TEMPO_IA = 120000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';

/* ---------- Respostas ---------- */
class ErroApi extends Error {
  constructor(status, erro, mensagem) { super(mensagem || erro); this.status = status; this.erro = erro; this.mensagem = mensagem || erro; }
}
const MENSAGENS = {
  url_invalida: 'Link inválido.', bloqueado: 'A página recusou o acesso.', tempo: 'A resposta demorou demais.',
  sem_conteudo: 'Não há conteúdo legível na página.', falha: 'Não foi possível abrir a página.',
  sem_chave: 'A IA não está configurada.', limite: 'Limite de uso atingido.', ia: 'A IA não respondeu.',
  origem: 'Origem não permitida.', json: 'Corpo inválido.', grande: 'Corpo grande demais.',
  nao_encontrado: 'Rota não encontrada.', entrada: 'Dados de entrada inválidos.', tipo: 'O link não é uma imagem.',
  sem_catalogo: 'O catálogo de lojas não está disponível.', atualizando: 'O catálogo de lojas está sendo carregado. Tente em alguns minutos.'
};
function corsHeaders(req) {
  const o = req.headers.origin;
  if (o && origemPermitida(o)) return { 'Access-Control-Allow-Origin': o, 'Vary': 'Origin' };
  return { 'Vary': 'Origin' };
}
function enviarJson(req, res, status, obj) {
  if (res.headersSent) { res.end(); return; }
  const corpo = JSON.stringify(obj);
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }, corsHeaders(req)));
  res.end(corpo);
}
function enviarErro(req, res, e) {
  if (e instanceof catalogo.ErroCatalogo) e = new ErroApi(e.status, e.erro);
  if (e instanceof ErroApi) return enviarJson(req, res, e.status, { erro: e.erro, mensagem: MENSAGENS[e.erro] || e.mensagem });
  console.error('erro interno:', e && e.message);
  enviarJson(req, res, 500, { erro: 'falha', mensagem: 'Erro interno.' });
}

/* ---------- CORS ---------- */
function origemPermitida(o) {
  if (typeof o !== 'string') return false;
  const limpa = o.replace(/\/+$/, '');
  if (ORIGENS.includes(limpa)) return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(limpa);
}

/* ---------- Limites de uso (em memória) ---------- */
const contadores = new Map();
const horaAtual = () => Math.floor(Date.now() / 3600000);
const diaAtual = () => new Date().toISOString().slice(0, 10);
function contar(chave, limite) {
  const n = contadores.get(chave) || 0;
  if (n >= limite) return false;
  contadores.set(chave, n + 1);
  return true;
}
function verificarLimiteIA(ip) {
  const kh = 'ia|' + ip + '|' + horaAtual(), kd = 'dia|' + diaAtual();
  if ((contadores.get(kh) || 0) >= LIMITE_HORA_IP || (contadores.get(kd) || 0) >= LIMITE_DIA) throw new ErroApi(429, 'limite');
  contar(kh, LIMITE_HORA_IP); contar(kd, LIMITE_DIA);
}
function verificarLimitePaginas(ip) {
  if (!contar('pg|' + ip + '|' + horaAtual(), LIMITE_PAGINAS_HORA_IP)) throw new ErroApi(429, 'limite');
}
function verificarLimiteImagens(ip) {
  if (!contar('im|' + ip + '|' + horaAtual(), LIMITE_IMAGENS_HORA_IP)) throw new ErroApi(429, 'limite');
}
setInterval(() => {
  const h = String(horaAtual()), d = diaAtual();
  for (const k of contadores.keys()) {
    const fim = k.slice(k.lastIndexOf('|') + 1);
    if (fim !== h && fim !== d) contadores.delete(k);
  }
}, 10 * 60 * 1000).unref();
function ipDe(req) {
  const xff = req.headers['x-forwarded-for'];
  const primeiro = typeof xff === 'string' ? xff.split(',')[0].trim() : '';
  return primeiro || req.socket.remoteAddress || 'desconhecido';
}

/* ---------- Proteção contra SSRF ---------- */
function ipv4Privado(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(x => !Number.isInteger(x) || x < 0 || x > 255)) return true;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127 ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
    a >= 224; // multicast e reservados
}
function ipv6Privado(ip) {
  let s = ip.toLowerCase().split('%')[0];
  if (s === '::1' || s === '::') return true;
  const mapeado = s.match(/^(?:0{0,4}:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/) || s.match(/^::(\d+\.\d+\.\d+\.\d+)$/);
  if (mapeado) return ipv4Privado(mapeado[1]);
  const hexMap = s.match(/^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMap) {
    const a = parseInt(hexMap[1], 16), b = parseInt(hexMap[2], 16);
    return ipv4Privado([a >> 8, a & 255, b >> 8, b & 255].join('.'));
  }
  const primeiro = parseInt(s.split(':')[0] || '0', 16);
  if ((primeiro & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((primeiro & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((primeiro & 0xff00) === 0xff00) return true; // multicast
  return false;
}
function ipPrivado(ip) {
  const v = net.isIP(ip);
  if (v === 4) return ipv4Privado(ip);
  if (v === 6) return ipv6Privado(ip);
  return true;
}
function validarUrl(bruta) {
  let u;
  try { u = new URL(String(bruta)); } catch { throw new ErroApi(400, 'url_invalida'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ErroApi(400, 'url_invalida');
  if (u.username || u.password) throw new ErroApi(400, 'url_invalida');
  if (u.port && u.port !== '80' && u.port !== '443' && !PERMITIR_LOCAL) throw new ErroApi(400, 'url_invalida');
  if (!u.hostname) throw new ErroApi(400, 'url_invalida');
  return u;
}
async function validarDestino(u) {
  if (PERMITIR_LOCAL) return;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) throw new ErroApi(400, 'url_invalida');
  if (net.isIP(host)) { if (ipPrivado(host)) throw new ErroApi(400, 'url_invalida'); return; }
  let enderecos;
  try { enderecos = await dns.promises.lookup(host, { all: true }); }
  catch { throw new ErroApi(502, 'falha'); }
  if (!enderecos.length || enderecos.some(e => ipPrivado(e.address))) throw new ErroApi(400, 'url_invalida');
}

/* ---------- Busca segura ---------- */
function silenciar(fn) { try { const p = fn(); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch {} }
async function lerCorpoLimitado(resp, max, ctrl) {
  const len = Number(resp.headers.get('content-length'));
  if (Number.isFinite(len) && len > max) { ctrl.abort(); throw new ErroApi(502, 'falha', 'grande'); }
  if (!resp.body) return Buffer.alloc(0);
  const leitor = resp.body.getReader();
  const partes = []; let total = 0;
  for (;;) {
    const { done, value } = await leitor.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { ctrl.abort(); silenciar(() => leitor.cancel()); throw new ErroApi(502, 'falha', 'grande'); }
    partes.push(Buffer.from(value));
  }
  return Buffer.concat(partes);
}
async function buscaSegura(urlBruta, { tipo = 'pagina', max = MAX_PAGINA, tempo = TEMPO_BUSCA } = {}) {
  let u = validarUrl(urlBruta);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), tempo);
  const accept = tipo === 'imagem'
    ? 'image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8'
    : tipo === 'json' ? 'application/json,text/javascript;q=0.9,*/*;q=0.5'
    : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
  try {
    for (let salto = 0; salto <= 4; salto++) {
      await validarDestino(u);
      let resp;
      try {
        resp = await fetch(u.href, {
          redirect: 'manual', signal: ctrl.signal,
          headers: {
            'User-Agent': UA, 'Accept': accept, 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.6',
            'Accept-Encoding': 'gzip, deflate, br', 'Upgrade-Insecure-Requests': '1'
          }
        });
      } catch (e) {
        if (ctrl.signal.aborted) throw new ErroApi(504, 'tempo');
        throw new ErroApi(502, 'falha');
      }
      if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
        silenciar(() => resp.body?.cancel());
        if (salto === 4) throw new ErroApi(502, 'falha');
        let prox;
        try { prox = new URL(resp.headers.get('location'), u); } catch { throw new ErroApi(502, 'falha'); }
        u = validarUrl(prox.href);
        continue;
      }
      if ([401, 403, 429, 503].includes(resp.status)) {
        silenciar(() => resp.body?.cancel());
        throw new ErroApi(502, 'bloqueado');
      }
      if (!resp.ok) { silenciar(() => resp.body?.cancel()); throw new ErroApi(502, 'falha'); }
      let corpo;
      try { corpo = await lerCorpoLimitado(resp, max, ctrl); }
      catch (e) {
        if (e instanceof ErroApi) throw e;
        if (ctrl.signal.aborted) throw new ErroApi(504, 'tempo');
        throw new ErroApi(502, 'falha');
      }
      return { urlFinal: u.href, status: resp.status, contentType: (resp.headers.get('content-type') || '').toLowerCase(), corpo };
    }
    throw new ErroApi(502, 'falha');
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- Imagens ---------- */
function tipoPorBytes(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length > 6 && b.slice(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  if (b.length > 12 && b.slice(0, 4).toString('ascii') === 'RIFF' && b.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}
async function baixarImagem(url) {
  const r = await buscaSegura(url, { tipo: 'imagem', max: MAX_IMAGEM });
  if (!r.contentType.startsWith('image/')) throw new ErroApi(415, 'tipo');
  return r;
}

// CDN da Shopify redimensiona pela query width; em outros hosts a URL fica como veio
function ehCdnShopify(u) { return u.hostname.toLowerCase() === 'cdn.shopify.com' || u.pathname.includes('/cdn/shop/'); }
function comLarguraShopify(bruta, largura, soSeFaltar) {
  let u;
  try { u = new URL(bruta); } catch { return bruta; }
  if (!ehCdnShopify(u)) return bruta;
  if (soSeFaltar && u.searchParams.has('width')) return bruta;
  u.searchParams.set('width', String(largura));
  return u.href;
}
function larguraValida(v) {
  if (typeof v !== 'string' || !/^\d{2,4}$/.test(v)) return 0;
  const n = Number(v);
  return n >= 64 && n <= 1200 ? n : 0;
}

/* ---------- HTML: utilidades ---------- */
const ENTIDADES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ordm: 'º', ordf: 'ª', reg: '®', copy: '©', trade: '™', hellip: '…', mdash: '—', ndash: '–', laquo: '«', raquo: '»', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', middot: '·', bull: '•', deg: '°', euro: '€', szlig: 'ß', times: '×' };
const ACENTOS = { acute: '́', grave: '̀', circ: '̂', tilde: '̃', uml: '̈', cedil: '̧' };
function decodificarEntidades(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m; } catch { return m; }
    }
    if (ENTIDADES[e] != null) return ENTIDADES[e];
    if (ENTIDADES[e.toLowerCase()] != null && /^[a-z]+$/.test(e)) return ENTIDADES[e.toLowerCase()];
    const k = e.match(/^([a-zA-Z])(acute|grave|circ|tilde|uml|cedil)$/);
    if (k) return (k[1] + ACENTOS[k[2]]).normalize('NFC');
    return m;
  });
}
const limpar = (s, max = 500) => decodificarEntidades(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, max);
function atributos(tag) {
  const out = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  const corpo = tag.replace(/^<\s*[a-zA-Z0-9]+/, '').replace(/\/?>$/, '');
  while ((m = re.exec(corpo))) {
    const nome = m[1].toLowerCase();
    if (!(nome in out)) out[nome] = decodificarEntidades(m[3] ?? m[4] ?? m[5] ?? '');
  }
  return out;
}
function absoluta(rel, base) {
  if (typeof rel !== 'string') return '';
  const r = rel.trim();
  if (!r || r.startsWith('data:') || r.startsWith('javascript:') || r.startsWith('blob:')) return '';
  try {
    const u = new URL(r, base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : '';
  } catch { return ''; }
}
function maiorDoSrcset(srcset) {
  if (!srcset) return '';
  let melhor = '', peso = -1;
  for (const parte of srcset.split(/,\s+(?=\S)/)) {
    const [url, desc] = parte.trim().split(/\s+/);
    if (!url) continue;
    const n = desc ? parseFloat(desc) * (desc.endsWith('x') ? 1000 : 1) : 1;
    if (n > peso) { peso = n; melhor = url; }
  }
  return melhor;
}
function imagemDeTag(attrs, base) {
  const candidatos = [maiorDoSrcset(attrs['data-srcset'] || attrs.srcset), attrs['data-src'], attrs['data-lazy-src'], attrs['data-original'], attrs.src];
  for (const c of candidatos) {
    const a = absoluta(c, base);
    if (a && !/\.svg(\?|$)/i.test(a) && !/(pixel|spacer|blank|placeholder|loading)\.(gif|png)/i.test(a)) return a;
  }
  return '';
}
function decodificarHtml(buf, contentType) {
  let cs = (contentType.match(/charset=["']?([\w-]+)/i) || [])[1];
  if (!cs) {
    const ini = buf.slice(0, 4096).toString('latin1');
    cs = (ini.match(/<meta[^>]+charset=["']?([\w-]+)/i) || [])[1];
  }
  try { return new TextDecoder((cs || 'utf-8').toLowerCase()).decode(buf); }
  catch { return new TextDecoder('utf-8').decode(buf); }
}
const RE_PRECO = /R\$\s?\d{1,3}(?:\.\d{3})*(?:,\d{2})?|R\$\s?\d+(?:,\d{2})?/;

/* ---------- Extração ---------- */
function tiposDe(n) { const t = n && n['@type']; return (Array.isArray(t) ? t : [t]).filter(x => typeof x === 'string').map(x => x.replace(/^.*[/#]/, '')); }
function coletarNos(v, out, prof = 0) {
  if (prof > 8 || v == null) return;
  if (Array.isArray(v)) { for (const x of v) coletarNos(x, out, prof + 1); return; }
  if (typeof v !== 'object') return;
  if (v['@type']) out.push(v);
  if (v['@graph']) coletarNos(v['@graph'], out, prof + 1);
  for (const k of ['mainEntity', 'itemListElement', 'item', 'hasVariant']) if (v[k] && typeof v[k] === 'object') coletarNos(v[k], out, prof + 1);
}
function lerJsonLd(html) {
  const nos = [];
  const re = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    const bruto = m[1].trim().replace(/^<!--|-->$/g, '').replace(/^\s*\/\*<!\[CDATA\[\*\/|\/\*\]\]>\*\/\s*$/g, '');
    let dado;
    try { dado = JSON.parse(bruto); }
    catch { try { dado = JSON.parse(bruto.replace(/[\u0000-\u001f]+/g, ' ')); } catch { continue; } }
    coletarNos(dado, nos);
  }
  return nos;
}
function imagensLd(img, base) {
  const out = [];
  const add = x => {
    if (typeof x === 'string') { const a = absoluta(x, base); if (a) out.push(a); }
    else if (x && typeof x === 'object') add(x.contentUrl || x.url);
  };
  if (Array.isArray(img)) img.forEach(add); else add(img);
  return out;
}
function precoLd(offers) {
  const lista = Array.isArray(offers) ? offers : offers ? [offers] : [];
  for (const o of lista) {
    if (!o || typeof o !== 'object') continue;
    let p = o.price ?? o.lowPrice ?? (o.priceSpecification && (Array.isArray(o.priceSpecification) ? o.priceSpecification[0]?.price : o.priceSpecification.price));
    if (p == null && o.offers) return precoLd(o.offers);
    if (p == null || p === '') continue;
    const moeda = o.priceCurrency || (o.priceSpecification && o.priceSpecification.priceCurrency) || '';
    const n = typeof p === 'number' ? p : parseFloat(String(p).replace(/[^\d.,]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.'));
    if (Number.isFinite(n) && (moeda === 'BRL' || !moeda)) return 'R$ ' + n.toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    return (moeda ? moeda + ' ' : '') + String(p);
  }
  return '';
}
const marcaLd = b => typeof b === 'string' ? b : b && typeof b === 'object' ? (Array.isArray(b) ? marcaLd(b[0]) : b.name || '') : '';
function lerMetas(html) {
  const m = {};
  const re = /<meta\b[^>]*>/gi;
  let x;
  while ((x = re.exec(html))) {
    const a = atributos(x[0]);
    const k = (a.property || a.name || a.itemprop || '').toLowerCase();
    if (k && a.content != null && !(k in m)) m[k] = a.content;
  }
  return m;
}
function textoVisivel(html) {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|head|iframe)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  s = decodificarEntidades(s).replace(/[ \t\r\f\v ]+/g, ' ').replace(/\s*\n\s*/g, '\n').replace(/\n{2,}/g, '\n').trim();
  return s.slice(0, 6000);
}
// Rótulos de cor em cartões de vitrine (só para completar o campo cor; compostos antes dos simples)
const semAcento = v => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const CORES_ROTULO = ['azul midnight', 'azul marinho', 'azul claro', 'azul royal', 'verde militar', 'verde musgo', 'verde oliva', 'cinza mescla', 'off white', 'off-white',
  'preto', 'branco', 'cinza', 'grafite', 'azul', 'marinho', 'verde', 'vinho', 'bordô', 'vermelho', 'rosa', 'bege', 'caqui', 'caramelo', 'marrom', 'amarelo', 'mostarda', 'laranja', 'roxo', 'lilás'];
const CORES_RE = CORES_ROTULO.map(c => ({ rotulo: c === 'off-white' ? 'off white' : c, re: new RegExp('(^|[^a-z0-9])' + semAcento(c).replace(/[-\s]/g, '[-\\s]') + '(?![a-z0-9])', 'g') }));
const iniciais = s => s.replace(/(^|\s)\S/g, x => x.toUpperCase());
function corDoRotulo(textos, nome) {
  let t = ' ' + semAcento(textos.filter(Boolean).join(' ')) + ' ';
  const achadas = new Set();
  for (const c of CORES_RE) {
    c.re.lastIndex = 0;
    if (!c.re.test(t)) continue;
    achadas.add(c.rotulo);
    c.re.lastIndex = 0;
    t = t.replace(c.re, '$1 ');
  }
  if (achadas.size !== 1) return ''; // nenhuma ou várias (amostras de cor): não arrisca
  const cor = [...achadas][0];
  const n = ' ' + semAcento(nome) + ' ';
  if (CORES_RE.find(c => c.rotulo === cor).re.test(n)) return '';
  for (const c of CORES_RE) c.re.lastIndex = 0;
  return iniciais(cor);
}
const RUIDO_HREF = /(login|entrar|carrinho|cart|checkout|conta|account|minha-conta|wishlist|favorito|ajuda|help|atendimento|politica|privacy|termos|blog|instagram|facebook|twitter|youtube|whatsapp|tiktok|pinterest)/i;
function pareceProduto(href, base) {
  try {
    const u = new URL(href), b = new URL(base);
    if (u.href.split('#')[0] === b.href.split('#')[0]) return false;
    if (u.pathname === '/' || u.pathname === '') return false;
    if (RUIDO_HREF.test(u.pathname)) return false;
    return /\/p(\/|$|\?)|\/produto|\/product|\/item|\/dp\/|-p-|\d{4,}|\.html?$|\/[^/]+-[^/]+-[^/]+/i.test(u.pathname + u.search);
  } catch { return false; }
}
function produtosHeuristica(html, base) {
  const out = [];
  const re = /<a\b[^>]*href\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)[^>]*>([\s\S]*?)<\/a>/gi;
  const ancoras = [];
  let m;
  while ((m = re.exec(html)) && ancoras.length < 2000) {
    if (!/<img\b/i.test(m[1])) continue;
    ancoras.push({ ini: m.index, fim: re.lastIndex, tag: m[0].match(/^<a\b[^>]*>/i)[0], dentro: m[1] });
  }
  for (let i = 0; i < ancoras.length; i++) {
    const a = ancoras[i];
    const at = atributos(a.tag);
    const url = absoluta(at.href, base);
    if (!url || !pareceProduto(url, base)) continue;
    const imgTag = (a.dentro.match(/<img\b[^>]*>/i) || [''])[0];
    const ia = atributos(imgTag);
    const imagem = imagemDeTag(ia, base);
    const textoDentro = limpar(a.dentro, 200);
    let nome = limpar(ia.alt || '', 160) || limpar(at.title || '', 160) || limpar(ia.title || '', 160) || textoDentro.replace(RE_PRECO, '').trim();
    const proximoIni = i + 1 < ancoras.length ? ancoras[i + 1].ini : a.fim + 1500;
    const depois = limpar(html.slice(a.fim, Math.min(a.fim + 1500, Math.max(proximoIni, a.fim + 200))), 800);
    if (!nome) nome = depois.split(/R\$/)[0].trim().slice(0, 120);
    const preco = ((textoDentro.match(RE_PRECO) || depois.match(RE_PRECO) || [''])[0]).replace(/\s+/g, ' ');
    if (!nome && !imagem) continue;
    let cor = '';
    try { cor = corDoRotulo([textoDentro, ia.alt, at.title, ia.title], nome); } catch { cor = ''; }
    out.push({ nome: nome.slice(0, 160), url, imagem, preco, cor });
  }
  return out;
}
// Seções da loja (menu) a partir dos links internos, para páginas gerais como a home
const SECAO_FORA = /\/(pages|blogs|policies)\/|(^|\/)(account|cart|checkout|login|search|wishlist|institucional|ajuda|atendimento|trocas|contato|sobre|politica|termos|blog|faq)($|[/._-])/i;
const SECAO_PRODUTO = /\/(products?|produtos?)\/|\/p(\/|$)/i;
const SECAO_CAMINHO = /\/(categoria|categorias|category|c|departamento|colecao|colecoes|shop)\/[^/]/i;
const SECAO_VOCAB = new RegExp('(^|[^a-z0-9])(' + ['roupa', 'camiseta', 'camisa', 'polo', 'calca', 'bermuda', 'short', 'saia', 'vestido', 'macacao', 'jaqueta', 'casaco', 'blazer',
  'moletom', 'malha', 'tricot', 'sueter', 'calcado', 'sapato', 'tenis', 'sandalia', 'bota', 'acessorio', 'bolsa', 'cinto', 'masculin', 'feminin', 'homem', 'mulher',
  'alfaiataria', 'jeans', 'praia', 'fitness', 'esportivo', 'novidade', 'lancamento', 'sale', 'outlet', 'promoc', 'verao', 'inverno', 'colecao', 'kit', 'best seller', 'mais vendido'].join('|') + ')');
const semWww = h => String(h || '').toLowerCase().replace(/^www\./, '');
function extrairSecoes(html, base) {
  let b;
  try { b = new URL(base); } catch { return []; }
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const vistos = new Set(), secoes = [], todas = [];
  let m, n = 0;
  while ((m = re.exec(html)) && n++ < 5000) {
    const at = atributos('<a' + m[1] + '>');
    const href = (at.href || '').trim();
    if (!href || href.startsWith('#') || /^(mailto|tel|javascript|data|blob):/i.test(href)) continue;
    const nome = limpar(m[2], 200) || limpar(at['aria-label'] || at.title || '', 200);
    if (nome.length < 2 || nome.length > 32) continue;
    const abs = absoluta(href, base);
    if (!abs) continue;
    let u;
    try { u = new URL(limparUrl(abs)); } catch { continue; }
    if (semWww(u.hostname) !== semWww(b.hostname) || u.port !== b.port) continue;
    let caminho = u.pathname;
    try { caminho = decodeURIComponent(caminho); } catch {}
    caminho = semAcento(caminho).replace(/\/+$/, '');
    if (!caminho) continue; // a própria home
    if (SECAO_FORA.test(caminho) || SECAO_PRODUTO.test(caminho)) continue;
    const ultimo = caminho.slice(caminho.lastIndexOf('/') + 1).replace(/[-_+.]+/g, ' ');
    const colecao = caminho.match(/\/collections\/([^/]+)/);
    const ehSecao = (colecao && colecao[1] !== 'all') || SECAO_CAMINHO.test(caminho) || SECAO_VOCAB.test(semAcento(nome)) || SECAO_VOCAB.test(ultimo);
    const ehTodas = !!colecao && colecao[1] === 'all';
    if (!ehSecao && !ehTodas) continue;
    const chave = caminho + u.search;
    if (vistos.has(chave)) continue;
    vistos.add(chave);
    (ehSecao ? secoes : todas).push({ nome, url: u.href });
  }
  return (secoes.length ? secoes : todas).slice(0, 30);
}
function dedup(lista, chave) {
  const vistos = new Set(), out = [];
  for (const x of lista) { const k = chave(x); if (!k || vistos.has(k)) continue; vistos.add(k); out.push(x); }
  return out;
}
function produtoDeNo(n, base) {
  const url = absoluta(n.url || (n.offers && !Array.isArray(n.offers) && n.offers.url) || '', base);
  return { nome: limpar(n.name || '', 160), url, imagem: imagensLd(n.image, base)[0] || '', preco: precoLd(n.offers) };
}
function extrair(html, urlFinal) {
  const nos = lerJsonLd(html);
  const metas = lerMetas(html);
  const tituloTag = limpar((html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '', 300);
  const produtosLd = nos.filter(n => tiposDe(n).some(t => t === 'Product' || t === 'ProductGroup'));
  const listas = nos.filter(n => tiposDe(n).includes('ItemList'));

  let principal = produtosLd.find(p => tiposDe(p).includes('ProductGroup')) || produtosLd[0] || null;
  const variosProdutos = produtosLd.filter(p => tiposDe(p).includes('Product')).length >= 3 && !tiposDe(principal || {}).includes('ProductGroup');

  // Itens de listas (ItemList) e da heurística
  const itensLista = [];
  for (const l of listas) {
    for (const el of Array.isArray(l.itemListElement) ? l.itemListElement : []) {
      if (!el || typeof el !== 'object') continue;
      const it = el.item && typeof el.item === 'object' ? el.item : el;
      const urlIt = typeof el.item === 'string' ? el.item : it.url || el.url;
      const p = produtoDeNo(Object.assign({}, it, { url: urlIt }), urlFinal);
      if (!p.nome && el.name) p.nome = limpar(el.name, 160);
      if (p.url || p.nome) itensLista.push(p);
    }
  }
  if (variosProdutos) for (const p of produtosLd) itensLista.push(produtoDeNo(p, urlFinal));
  const heur = produtosHeuristica(html, urlFinal);
  // Completa os itens do JSON-LD com imagem e preço da heurística, quando faltam
  const porUrl = new Map(heur.map(p => [p.url, p]));
  for (const p of itensLista) {
    const hh = porUrl.get(p.url);
    if (hh) { if (!p.imagem) p.imagem = hh.imagem; if (!p.preco) p.preco = hh.preco; if (!p.nome) p.nome = hh.nome; if (!p.cor && hh.cor && !semAcento(p.nome).includes(semAcento(hh.cor))) p.cor = hh.cor; }
  }
  let produtos = dedup([...itensLista, ...heur].filter(p => p.url), p => p.url).slice(0, 48)
    .map(p => Object.assign(p, { cor: p.cor || '', tamanhos: Array.isArray(p.tamanhos) ? p.tamanhos : [], descricao: '', imagens: [], tipoProduto: '' }));

  const ogType = (metas['og:type'] || '').toLowerCase();
  let titulo = '', descricao = '', preco = '', marca = '', imagens = [];
  if (principal && !variosProdutos) {
    titulo = limpar(principal.name || '', 300);
    descricao = limpar(principal.description || '', 1500);
    preco = precoLd(principal.offers) || (Array.isArray(principal.hasVariant) ? precoLd(principal.hasVariant.map(v => v && v.offers).filter(Boolean).flat()) : '');
    marca = limpar(marcaLd(principal.brand), 120);
    imagens = imagensLd(principal.image, urlFinal);
    if (!imagens.length && Array.isArray(principal.hasVariant)) for (const v of principal.hasVariant) imagens.push(...imagensLd(v && v.image, urlFinal));
  }
  titulo = titulo || limpar(metas['og:title'] || metas['twitter:title'] || '', 300) || tituloTag;
  descricao = descricao || limpar(metas['og:description'] || metas.description || metas['twitter:description'] || '', 1500);
  if (!preco) {
    const pm = metas['product:price:amount'] || metas['og:price:amount'];
    const moeda = (metas['product:price:currency'] || metas['og:price:currency'] || 'BRL').toUpperCase();
    if (pm) preco = precoLd({ price: pm, priceCurrency: moeda });
  }
  marca = marca || limpar(metas['product:brand'] || metas['og:brand'] || '', 120);
  for (const k of ['og:image:secure_url', 'og:image', 'twitter:image', 'twitter:image:src']) { const a = absoluta(metas[k], urlFinal); if (a) imagens.push(a); }
  imagens = dedup(imagens, x => x).slice(0, 6);
  const texto = textoVisivel(html);
  if (!preco && (principal || ogType.includes('product'))) preco = ((texto.match(RE_PRECO) || [''])[0]).replace(/\s+/g, ' ');

  let tipo = 'desconhecido';
  if (principal && !variosProdutos) tipo = 'produto';
  else if ((listas.length || variosProdutos) && produtos.length) tipo = 'lista';
  else if (ogType.includes('product')) tipo = 'produto';
  else if (produtos.length >= 6) tipo = 'lista';
  else if (preco && imagens.length) tipo = 'produto';
  if (tipo === 'produto') produtos = [];
  // Página geral (home): poucos produtos e não é produto; o menu vira a lista de seções
  let secoes = [];
  if (tipo !== 'produto' && !produtosLd.length && !ogType.includes('product') && produtos.length < 6) {
    secoes = extrairSecoes(html, urlFinal);
    if (secoes.length >= 3) tipo = 'secoes';
  }
  const dados = { urlFinal, tipo, titulo, descricao, preco, marca, imagens, produtos, texto };
  if (tipo === 'secoes') dados.secoes = secoes;
  return dados;
}
function pareceDesafio(html, titulo, texto) {
  if (/cf-challenge|challenge-platform|cf_chl_|__cf_chl/i.test(html)) return true;
  if (/^(just a moment|attention required|um momento|access denied|acesso negado|verify you are human|are you a robot)/i.test(titulo)) return true;
  if (texto.length < 1500 && /captcha/i.test(html)) return true;
  return false;
}

/* ---------- Limpeza de URL ---------- */
// Tira parâmetros de rastreio e o fragmento; o resto da query fica como veio (mesma codificação)
const RASTREIO = /^(_gl|_ga|_gcl_.*|gclid|gbraid|wbraid|fbclid|msclkid|utm_.*|mc_cid|mc_eid|srsltid|igshid|ttclid)$/i;
function limparUrl(bruta) {
  const u = new URL(String(bruta));
  u.hash = '';
  if (u.search) {
    const partes = u.search.slice(1).split('&').filter(par => {
      if (!par) return false;
      let k = par.split('=')[0];
      try { k = decodeURIComponent(k.replace(/\+/g, ' ')); } catch {}
      return !RASTREIO.test(k);
    });
    u.search = partes.length ? '?' + partes.join('&') : '';
  }
  return u.href;
}

/* ---------- Shopify: catálogo estruturado ---------- */
const NOMES_OPCAO_COR = ['cor', 'cores', 'color', 'colour', 'colors'];
const NOMES_OPCAO_TAM = ['tamanho', 'tam', 'size', 'numeracao'];
const MAX_SHOPIFY = 500;
const arr = v => Array.isArray(v) ? v : [];
function reaisBR(n) { return 'R$ ' + n.toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.'); }
function numeroPreco(v, centavos) {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(',', '.'));
  if (!Number.isFinite(n) || n <= 0) return null;
  return centavos ? n / 100 : n;
}
function imagemShopify(x, origem) {
  const src = typeof x === 'string' ? x : x && typeof x === 'object' ? x.src || x.url || '' : '';
  if (typeof src !== 'string' || !src) return '';
  const a = absoluta(src.startsWith('//') ? 'https:' + src : src, origem);
  return a ? a.replace(/^http:/i, 'https:') : '';
}
// Descobre as opções de cor e de tamanho: { cor: {pos, valores}, tam: {pos} } (pos = 1..3)
function opcoesShopify(prod) {
  const out = { cor: null, tam: null };
  arr(prod.options).forEach((o, i) => {
    if (!o || typeof o !== 'object') return;
    const nome = semAcento(o.name);
    const pos = Number.isInteger(o.position) && o.position >= 1 && o.position <= 3 ? o.position : i + 1;
    const valores = arr(o.values).filter(v => typeof v === 'string' && v.trim()).map(v => v.trim());
    if (!out.cor && NOMES_OPCAO_COR.includes(nome)) out.cor = { pos, valores };
    else if (!out.tam && NOMES_OPCAO_TAM.includes(nome)) out.tam = { pos, valores };
  });
  return out;
}
const valorOpcao = (v, pos) => v && typeof v['option' + pos] === 'string' ? v['option' + pos].trim() : '';
function tamanhosDisponiveis(variantes, op) {
  if (!op.tam) return [];
  const disp = new Set(variantes.filter(v => v.available === true).map(v => valorOpcao(v, op.tam.pos)).filter(Boolean));
  const ordem = op.tam.valores.filter(t => disp.has(t));
  for (const t of disp) if (!ordem.includes(t)) ordem.push(t);
  return ordem.slice(0, 20);
}
// Até 3 fotos da cor, na ordem do produto; a primeira é a principal.
// Com uma cor só, todas servem. Com várias, segue a partir da foto ligada à cor até a próxima foto ligada a outra cor.
function fotosDaCor(imagens, ids, variantes, principal, varias, origem) {
  const semQuery = s => s.split('?')[0];
  const out = [principal];
  const add = src => { if (src && src.startsWith('https:') && !out.some(x => semQuery(x) === semQuery(src))) out.push(src); };
  const lista = imagens.map(x => ({ src: imagemShopify(x, origem), vids: arr(x.variant_ids) }));
  if (!varias) { for (const x of lista) { if (out.length >= 3) break; add(x.src); } return out.filter(x => x.startsWith('https:')).slice(0, 3); }
  const todos = new Set(variantes.map(v => v.id));
  let ini = lista.findIndex(x => x.vids.some(id => ids.has(id)));
  if (ini < 0) ini = lista.findIndex(x => x.src && semQuery(x.src) === semQuery(principal));
  if (ini >= 0) {
    for (let i = ini; i < lista.length && out.length < 3; i++) {
      const x = lista[i];
      if (i > ini && x.vids.some(id => todos.has(id) && !ids.has(id))) break;
      add(x.src);
    }
  }
  return out.filter(x => x.startsWith('https:')).slice(0, 3);
}
// Até 8 tags curtas; as que parecem internas (mais de 24 caracteres ou só dígitos) ficam de fora
function etiquetasShopify(tags) {
  const lista = Array.isArray(tags) ? tags : typeof tags === 'string' ? tags.split(',') : [];
  const out = [];
  for (const t of lista) {
    if (typeof t !== 'string') continue;
    const x = limpar(t, 60);
    if (!x || x.length > 24 || /^\d+$/.test(x) || out.includes(x)) continue;
    out.push(x);
    if (out.length >= 8) break;
  }
  return out;
}
// Uma entrada por (produto, cor), na ordem da coleção
function entradasShopify(prod, origem, soDisponiveis) {
  if (!prod || typeof prod !== 'object' || typeof prod.handle !== 'string' || !prod.handle) return [];
  const variantes = arr(prod.variants).filter(v => v && typeof v === 'object');
  const imagens = arr(prod.images).filter(x => x && typeof x === 'object');
  const op = opcoesShopify(prod);
  let cores = op.cor ? (op.cor.valores.length ? op.cor.valores : [...new Set(variantes.map(v => valorOpcao(v, op.cor.pos)).filter(Boolean))]) : [''];
  if (!cores.length) cores = [''];
  const varias = cores.length > 1;
  const base = origem + '/products/' + encodeURIComponent(prod.handle).replace(/%2F/gi, '/');
  const etiquetas = etiquetasShopify(prod.tags);
  const out = [];
  for (const cor of cores) {
    const vs = cor ? variantes.filter(v => valorOpcao(v, op.cor.pos) === cor) : variantes;
    if (!vs.length && variantes.length) continue;
    const disponivel = vs.some(v => v.available === true);
    if (soDisponiveis && !disponivel) continue;
    const ids = new Set(vs.map(v => v.id));
    let imagem = '';
    for (const v of vs) { imagem = imagemShopify(v.featured_image, origem); if (imagem) break; }
    if (!imagem) { const im = imagens.find(x => arr(x.variant_ids).some(id => ids.has(id))); if (im) imagem = imagemShopify(im, origem); }
    if (!imagem) imagem = imagemShopify(imagens[0] || prod.image, origem);
    const fotos = imagem ? fotosDaCor(imagens, ids, variantes, imagem, varias, origem) : [];
    const comPreco = (disponivel ? vs.filter(v => v.available === true) : vs).map(v => ({ v, p: numeroPreco(v.price) })).filter(x => x.p !== null);
    const menor = comPreco.sort((a, b) => a.p - b.p)[0];
    const de = menor ? numeroPreco(menor.v.compare_at_price) : null;
    const primeiraDisp = vs.find(v => v.available === true) || vs[0];
    out.push({
      nome: limpar(prod.title || '', 160), cor: limpar(cor, 60),
      url: varias && primeiraDisp && primeiraDisp.id != null ? base + '?variant=' + encodeURIComponent(String(primeiraDisp.id)) : base,
      imagem, preco: menor ? reaisBR(menor.p) : '', precoDe: menor && de !== null && de > menor.p ? reaisBR(de) : '',
      tamanhos: tamanhosDisponiveis(vs, op), disponivel, marca: limpar(prod.vendor || '', 120),
      descricao: limpar(prod.body_html || '', 300), imagens: fotos.slice(0, 2), tipoProduto: limpar(prod.product_type || '', 80),
      etiquetas
    });
  }
  return out;
}
async function lerJsonRemoto(url, max, tempo) {
  const r = await buscaSegura(url, { tipo: 'json', max, tempo });
  return JSON.parse(r.corpo.toString('utf8'));
}
// Coleção Shopify por /collections/<handle>/products.json; null quando não der (cai no HTML)
async function colecaoShopify(urlLimpa) {
  const u = new URL(urlLimpa);
  if (/\/products\//i.test(u.pathname)) return null;
  const m = u.pathname.match(/^(.*?\/collections\/[^/]+)/i);
  if (!m || /\.(json|js|xml|atom|oembed)$/i.test(m[1])) return null;
  const caminho = m[1];
  const handle = (() => { try { return decodeURIComponent(caminho.slice(caminho.lastIndexOf('/') + 1)); } catch { return caminho.slice(caminho.lastIndexOf('/') + 1); } })();
  const soDisponiveis = u.searchParams.get('filter.v.availability') === '1';
  const produtos = [];
  for (let pagina = 1; pagina <= 2; pagina++) {
    let dados;
    try { dados = await lerJsonRemoto(u.origin + caminho + '/products.json?limit=250&page=' + pagina, MAX_JSON_COLECAO); }
    catch { if (pagina === 1) return null; break; }
    if (!dados || typeof dados !== 'object' || !Array.isArray(dados.products)) { if (pagina === 1) return null; break; }
    produtos.push(...dados.products);
    if (dados.products.length < 250) break;
  }
  const entradas = [];
  for (const p of produtos) { try { entradas.push(...entradasShopify(p, u.origin, soDisponiveis)); } catch {} }
  const validas = entradas.filter(e => e.nome || e.imagem);
  if (!validas.length) return null;
  const titulo = limpar(handle.replace(/[-_]+/g, ' '), 120).replace(/^./, c => c.toUpperCase());
  return {
    urlFinal: urlLimpa, tipo: 'lista', titulo, descricao: '', preco: '', marca: '', imagens: [],
    produtos: validas.slice(0, MAX_SHOPIFY), texto: '', fonte: 'shopify', totalNaLoja: validas.length
  };
}
// Produto Shopify: lê /products/<handle>.js para saber cor, cores e tamanhos; null em qualquer falha
async function produtoShopify(urlLimpa) {
  try {
    const u = new URL(urlLimpa);
    const m = u.pathname.match(/^(.*?)\/products\/([^/]+)/i);
    if (!m || /\.(json|js|xml|oembed)$/i.test(m[2])) return null;
    const dados = await lerJsonRemoto(u.origin + '/products/' + m[2] + '.js', MAX_JSON_PRODUTO, 8000);
    if (!dados || typeof dados !== 'object' || !Array.isArray(dados.variants)) return null;
    const op = opcoesShopify(dados);
    const variantes = dados.variants.filter(v => v && typeof v === 'object');
    const idVar = u.searchParams.get('variant');
    const escolhida = (idVar && variantes.find(v => String(v.id) === idVar)) || variantes.find(v => v.available === true) || variantes[0];
    const cor = op.cor && escolhida ? valorOpcao(escolhida, op.cor.pos) : '';
    const daCor = cor ? variantes.filter(v => valorOpcao(v, op.cor.pos) === cor) : variantes;
    return {
      cor: limpar(cor, 60),
      cores: op.cor ? op.cor.valores.map(v => limpar(v, 60)).filter(Boolean).slice(0, 30) : [],
      tamanhos: tamanhosDisponiveis(daCor, op),
      descricao: limpar(dados.description || '', 1500),
      imagens: arr(dados.images).map(x => imagemShopify(x, u.origin)).filter(Boolean).slice(0, 6)
    };
  } catch { return null; }
}

/* ---------- Corpo JSON ---------- */
function lerJson(req) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length']);
    if (Number.isFinite(len) && len > MAX_CORPO) { reject(new ErroApi(413, 'grande')); req.resume(); return; }
    const partes = []; let total = 0, estourou = false;
    req.on('data', c => {
      if (estourou) return;
      total += c.length;
      if (total > MAX_CORPO) { estourou = true; reject(new ErroApi(413, 'grande')); return; }
      partes.push(c);
    });
    req.on('end', () => {
      if (estourou) return;
      try { const v = JSON.parse(Buffer.concat(partes).toString('utf8') || '{}'); resolve(v && typeof v === 'object' ? v : {}); }
      catch { reject(new ErroApi(400, 'json')); }
    });
    req.on('error', () => reject(new ErroApi(400, 'json')));
  });
}

/* ---------- Anthropic ---------- */
// Uma chamada à API de mensagens; devolve o texto da resposta. Erros viram ErroApi.
async function chamarAnthropic(blocos, modelo, maxTokens = 4096) {
  return (await chamarAnthropicCompleto(blocos, modelo, maxTokens)).texto;
}
// Igual, mas diz também se a resposta parou no limite de tokens
async function chamarAnthropicCompleto(blocos, modelo, maxTokens = 4096) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TEMPO_IA);
  let resp;
  try {
    resp = await fetch(ANTHROPIC_URL, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'x-api-key': CHAVE, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: modelo, max_tokens: maxTokens, messages: [{ role: 'user', content: blocos }] })
    });
  } catch (e) {
    clearTimeout(timer);
    if (ctrl.signal.aborted) throw new ErroApi(504, 'tempo');
    console.error('anthropic: falha de rede');
    throw new ErroApi(502, 'ia');
  }
  let dados = null;
  try { dados = await resp.json(); } catch { dados = null; }
  clearTimeout(timer);
  if (!resp.ok) {
    console.error('anthropic: status', resp.status, 'tipo', dados && dados.error && dados.error.type);
    if (resp.status === 429 || resp.status === 529) throw new ErroApi(429, 'limite');
    if (resp.status === 401 || resp.status === 403) throw new ErroApi(503, 'sem_chave');
    throw new ErroApi(502, 'ia');
  }
  const texto = (dados && Array.isArray(dados.content) ? dados.content : []).filter(b => b && b.type === 'text').map(b => b.text).join('');
  if (!texto) throw new ErroApi(502, 'ia');
  return { texto, cortada: !!(dados && dados.stop_reason === 'max_tokens') };
}

/* ---------- Rotas ---------- */
async function rotaIA(req, res, ip) {
  const c = await lerJson(req);
  if (!CHAVE) throw new ErroApi(503, 'sem_chave');
  const prompt = typeof c.prompt === 'string' ? c.prompt : '';
  if (!prompt.trim() || Buffer.byteLength(prompt) > MAX_PROMPT) throw new ErroApi(400, 'entrada');
  const imagens = Array.isArray(c.imagens) ? c.imagens : [];
  const urls = Array.isArray(c.urlsImagem) ? c.urlsImagem : [];
  if (imagens.length > 6 || urls.length > 14) throw new ErroApi(400, 'entrada');
  const TIPOS = ['image/jpeg', 'image/png', 'image/webp'];
  const blocos = [];
  let totalImg = 0;
  for (const im of imagens) {
    if (!im || !TIPOS.includes(im.tipo) || typeof im.dados !== 'string' || !/^[A-Za-z0-9+/=\s]+$/.test(im.dados)) throw new ErroApi(400, 'entrada');
    const dados = im.dados.replace(/\s+/g, '');
    totalImg += dados.length;
    blocos.push({ type: 'image', source: { type: 'base64', media_type: im.tipo, data: dados } });
  }
  verificarLimiteIA(ip);
  // Baixa as imagens por URL em paralelo, mantendo a ordem; as que falham ficam de fora
  const baixadas = await Promise.all(urls.map(async u => {
    if (typeof u !== 'string' || u.length > 2000) return null;
    try {
      const r = await buscaSegura(comLarguraShopify(u, 900, true), { tipo: 'imagem', max: MAX_IMAGEM });
      const declarado = r.contentType.split(';')[0].trim();
      if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(declarado)) return null;
      const real = tipoPorBytes(r.corpo);
      if (!real || r.corpo.length > MAX_IMG_IA) return null;
      return { media_type: real, data: r.corpo.toString('base64') };
    } catch { return null; }
  }));
  for (const b of baixadas) {
    if (!b) continue;
    if (totalImg + b.data.length > MAX_TOTAL_IMG_IA) continue;
    totalImg += b.data.length;
    blocos.push({ type: 'image', source: { type: 'base64', media_type: b.media_type, data: b.data } });
  }
  blocos.push({ type: 'text', text: prompt });
  const modelo = c.nivel === 'rapido' ? MODELO_RAPIDO : MODELO_PADRAO;
  const pedido = Number(c.maxTokens);
  const maxTokens = Number.isFinite(pedido) ? Math.min(8000, Math.max(256, Math.round(pedido))) : 4096;
  const r = await chamarAnthropicCompleto(blocos, modelo, maxTokens);
  const saida = { texto: r.texto, imagensUsadas: blocos.length - 1 };
  if (r.cortada) saida.cortada = true;
  enviarJson(req, res, 200, saida);
}

async function rotaPagina(req, res, ip) {
  const c = await lerJson(req);
  if (typeof c.url !== 'string' || c.url.length > 2000) throw new ErroApi(400, 'url_invalida');
  validarUrl(c.url);
  const url = limparUrl(c.url);
  verificarLimitePaginas(ip);
  // Coleção de loja Shopify: catálogo estruturado antes do HTML (falha volta ao caminho de sempre)
  if (/\/collections\/[^/]+/i.test(new URL(url).pathname)) {
    const col = await colecaoShopify(url).catch(() => null);
    if (col) return enviarJson(req, res, 200, col);
  }
  const ehProdutoShopify = /\/products\/[^/]+/i.test(new URL(url).pathname);
  const extraProduto = ehProdutoShopify ? produtoShopify(url) : null;
  const r = await buscaSegura(url, { tipo: 'pagina', max: MAX_PAGINA });
  if (r.contentType && !/html|xml|text\/plain/.test(r.contentType)) throw new ErroApi(422, 'sem_conteudo');
  const html = decodificarHtml(r.corpo, r.contentType);
  let urlFinal = r.urlFinal;
  try { urlFinal = limparUrl(r.urlFinal); } catch {}
  const dados = extrair(html, urlFinal);
  if (pareceDesafio(html, dados.titulo, dados.texto)) throw new ErroApi(502, 'bloqueado');
  const textoUtil = dados.texto.length >= 200;
  if (dados.tipo === 'secoes') { dados.fonte = 'html'; return enviarJson(req, res, 200, dados); }
  if (!dados.titulo && !dados.produtos.length && !textoUtil) throw new ErroApi(422, 'sem_conteudo');
  if (dados.tipo === 'desconhecido' && !textoUtil && !dados.imagens.length && !dados.produtos.length) throw new ErroApi(422, 'sem_conteudo');
  dados.fonte = 'html';
  if (extraProduto) {
    const x = await extraProduto;
    if (x) {
      dados.cor = x.cor; dados.cores = x.cores; dados.tamanhos = x.tamanhos;
      if (!dados.descricao && x.descricao) dados.descricao = x.descricao;
      if (!dados.imagens.length && x.imagens.length) dados.imagens = x.imagens;
    }
  }
  enviarJson(req, res, 200, dados);
}

async function rotaImagem(req, res, ip, u) {
  const alvo = u.searchParams.get('url') || '';
  if (!alvo || alvo.length > 2000) throw new ErroApi(400, 'url_invalida');
  validarUrl(alvo);
  verificarLimiteImagens(ip);
  const largura = larguraValida(u.searchParams.get('largura'));
  const r = await baixarImagem(largura ? comLarguraShopify(alvo, largura, false) : alvo);
  const tipo = tipoPorBytes(r.corpo) || r.contentType.split(';')[0].trim();
  res.writeHead(200, Object.assign({
    'Content-Type': tipo, 'Content-Length': r.corpo.length,
    'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'"
  }, corsHeaders(req)));
  res.end(r.corpo);
}

async function rotaCatalogoBuscar(req, res, ip) {
  const c = await lerJson(req);
  catalogo.validarBusca(c);
  catalogo.garantirDisponivel();
  verificarLimitePaginas(ip);
  enviarJson(req, res, 200, catalogo.buscarPublico(c));
}

async function rotaCatalogoLooks(req, res, ip) {
  const c = await lerJson(req);
  const e = catalogo.validarLooks(c);
  catalogo.garantirDisponivel();
  if (!CHAVE) throw new ErroApi(503, 'sem_chave');
  const prep = catalogo.prepararLooks(e);
  if (!prep.candidatos.length) return enviarJson(req, res, 200, { looks: [], aviso: 'O catálogo não tem produtos para esse pedido.', candidatos: 0 });
  verificarLimiteIA(ip);
  const texto = await chamarAnthropic([{ type: 'text', text: prep.prompt }], MODELO_PADRAO, 3000);
  enviarJson(req, res, 200, catalogo.finalizarLooks(texto, e, prep));
}

const servidor = http.createServer(async (req, res) => {
  const inicio = Date.now();
  const ip = ipDe(req);
  let u;
  try { u = new URL(req.url, 'http://x'); } catch { u = new URL('http://x/'); }
  res.on('finish', () => { console.log(req.method, u.pathname, res.statusCode, (Date.now() - inicio) + 'ms'); });
  try {
    const origem = req.headers.origin;
    if (req.method === 'OPTIONS') {
      if (!origem || !origemPermitida(origem)) { res.writeHead(403, { 'Vary': 'Origin' }); res.end(); return; }
      res.writeHead(204, {
        'Access-Control-Allow-Origin': origem, 'Vary': 'Origin',
        'Access-Control-Allow-Methods': 'GET,POST', 'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '600'
      });
      res.end();
      return;
    }
    if (req.method === 'POST' && !origemPermitida(origem)) throw new ErroApi(403, 'origem');
    if (req.method === 'GET' && origem && !origemPermitida(origem) && u.pathname !== '/health') throw new ErroApi(403, 'origem');

    if (req.method === 'GET' && u.pathname === '/health') return enviarJson(req, res, 200, { ok: true, ia: !!CHAVE, catalogo: catalogo.estado().total });
    if (req.method === 'GET' && u.pathname === '/api/catalogo/status') return enviarJson(req, res, 200, catalogo.status());
    if (req.method === 'POST' && u.pathname === '/api/catalogo/buscar') return await rotaCatalogoBuscar(req, res, ip);
    if (req.method === 'POST' && u.pathname === '/api/catalogo/looks') return await rotaCatalogoLooks(req, res, ip);
    if (req.method === 'POST' && u.pathname === '/api/ia') return await rotaIA(req, res, ip);
    if (req.method === 'POST' && u.pathname === '/api/pagina') return await rotaPagina(req, res, ip);
    if (req.method === 'GET' && u.pathname === '/api/imagem') return await rotaImagem(req, res, ip, u);
    throw new ErroApi(404, 'nao_encontrado');
  } catch (e) {
    enviarErro(req, res, e);
  }
});
process.on('unhandledRejection', e => { console.error('promessa rejeitada:', e && e.name); });
servidor.requestTimeout = 180000;
servidor.headersTimeout = 30000;
servidor.listen(PORT, '0.0.0.0', () => {
  console.log('guarda-roupa-api na porta', PORT, '| IA', CHAVE ? 'configurada' : 'sem chave', '| origens', ORIGENS.join(', '), PERMITIR_LOCAL ? '| PERMITIR_LOCAL ligado' : '');
  catalogo.iniciarCatalogo(); // não bloqueia: carrega do cache ou importa em segundo plano
});
