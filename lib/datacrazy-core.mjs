// =============================================================================
// Núcleo compartilhado do exportador DataCrazy -> PDF.
// Usado tanto pelo script de terminal (datacrazy-export-pdf.mjs) quanto pelo
// app web (web/server). Fica tudo aqui para não duplicar (e não desalinhar)
// a lógica de auto-throttle, download de anexos, geração de PDF e o
// manifesto de integridade entre os dois.
// =============================================================================

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import PDFDocument from "pdfkit";

export const BASE = "https://api.g1.datacrazy.io/api/v1";
export const API_PAGE_SIZE = 1000;
// Host interno do multiatendimento (o mesmo que o CRM web usa). Ao contrário da
// rota pública /api/v1/.../messages — que devolve no máximo as 20 últimas
// mensagens e ignora paginação — esta rota aceita skip/take e devolve o
// histórico COMPLETO, autenticando com a MESMA chave dc_.
export const MESSAGING_BASE = "https://messaging.g1.datacrazy.io/api/messaging";
export const MESSAGES_PAGE_SIZE = 100;
const TIMEOUT_MS = 30000;
const MAX_RETRIES = 6; // tentativas em caso de 429/erro de rede antes de desistir
const ATTACH_CONCURRENCY = 3; // downloads de anexos em paralelo, por conversa
const EMOJI_CACHE_DIR = process.env.DCEXPORT_EMOJI_CACHE_DIR || path.resolve("./.data/emoji-cache");
const TWEMOJI_BASE_URL = "https://cdnjs.cloudflare.com/ajax/libs/twemoji/14.0.2/72x72";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Number(null) vira 0 (não NaN), então sem isso um header ausente seria lido
// como "0 restante" e travaria o auto-throttle achando a cota zerada.
function numOrNaN(v) {
  return v === null || v === undefined || v === "" ? NaN : Number(v);
}

function routeKey(pathUrl) {
  // normaliza: remove querystring e troca o {id} por :id para agrupar a rota
  const p = pathUrl.split("?")[0];
  return p.replace(/\/conversations\/[^/]+\//, "/conversations/:id/");
}

// Cria um cliente da API isolado, com seu próprio estado de rate-limit.
// Importante no app web: vários usuários (tokens diferentes) podem estar
// exportando ao mesmo tempo no mesmo processo Node, e cada token tem sua
// própria cota na DataCrazy. Se o estado fosse global, o throttle de um
// usuário atrapalharia (ou mascararia) o de outro.
export function createDcClient(token) {
  const rateState = new Map(); // routeKey -> { remaining, limit, resetAt }

  async function rateGate(key) {
    const st = rateState.get(key);
    if (!st) return;
    const msLeft = Math.max(0, st.resetAt - Date.now());
    if (st.remaining <= 0) {
      if (msLeft > 0) await sleep(msLeft + 300);
    } else {
      const spacing = msLeft / (st.remaining + 1);
      if (spacing > 0) await sleep(Math.min(spacing, 1500));
    }
  }

  function updateRate(key, res) {
    const remaining = numOrNaN(res.headers.get("x-ratelimit-remaining"));
    const reset = numOrNaN(res.headers.get("x-ratelimit-reset"));
    const limit = numOrNaN(res.headers.get("x-ratelimit-limit"));
    if (Number.isFinite(remaining)) {
      rateState.set(key, {
        remaining,
        limit: Number.isFinite(limit) ? limit : undefined,
        resetAt: Date.now() + (Number.isFinite(reset) ? reset * 1000 : 60000),
      });
    }
  }

  async function dcFetch(pathUrl, attempt = 1) {
    const key = routeKey(pathUrl);
    await rateGate(key);

    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      // pathUrl absoluto (http...) vai direto; caso contrário, prefixa a BASE
      // pública. Permite usar hosts internos como MESSAGING_BASE reaproveitando
      // rate-limit, retries e o token deste cliente.
      const target = /^https?:\/\//.test(pathUrl) ? pathUrl : `${BASE}${pathUrl}`;
      const res = await fetch(target, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: ctrl.signal,
      });

      updateRate(key, res);

      if (res.status === 429) {
        if (attempt > MAX_RETRIES) {
          throw new Error("HTTP 429 (limite de requisições) após várias tentativas");
        }
        const retryAfter = numOrNaN(res.headers.get("retry-after"));
        const reset = numOrNaN(res.headers.get("x-ratelimit-reset"));
        const secs = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter
          : Number.isFinite(reset) && reset > 0
            ? reset
            : Math.min(2 * attempt, 15);
        rateState.set(key, { remaining: 0, resetAt: Date.now() + secs * 1000 });
        await sleep(secs * 1000 + 300);
        return dcFetch(pathUrl, attempt + 1);
      }

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status} ${res.statusText} ${body.slice(0, 300)}`);
      }
      return res.json();
    } catch (err) {
      const isAbort = err?.name === "AbortError";
      const isNetwork = isAbort || err?.code === "ENOTFOUND" || err?.code === "ECONNRESET" ||
        /fetch failed|network/i.test(err?.message || "");
      if (isNetwork && attempt <= MAX_RETRIES) {
        await sleep(Math.min(2000 * attempt, 15000));
        return dcFetch(pathUrl, attempt + 1);
      }
      throw err;
    } finally {
      clearTimeout(t);
    }
  }

  // Baixa o binário de um anexo (URL direta do S3 da DataCrazy). Não passa
  // pelo limitador de requisições da API porque não é uma rota da API.
  async function downloadBinary(url, attempt = 1) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      let res = await fetch(url, { signal: ctrl.signal });
      if (res.status === 401 || res.status === 403) {
        res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: ctrl.signal });
      }
      if (res.status === 429) {
        if (attempt > MAX_RETRIES) throw new Error("HTTP 429 ao baixar anexo");
        const retryAfter = numOrNaN(res.headers.get("retry-after"));
        const secs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : Math.min(2 * attempt, 15);
        await sleep(secs * 1000 + 300);
        return downloadBinary(url, attempt + 1);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} ao baixar anexo`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      const isAbort = err?.name === "AbortError";
      const isNetwork = isAbort || err?.code === "ENOTFOUND" || err?.code === "ECONNRESET" ||
        /fetch failed|network/i.test(err?.message || "");
      if (isNetwork && attempt <= MAX_RETRIES) {
        await sleep(Math.min(2000 * attempt, 15000));
        return downloadBinary(url, attempt + 1);
      }
      throw err;
    } finally {
      clearTimeout(t);
    }
  }

  return { dcFetch, downloadBinary, getRouteLimit: (key) => rateState.get(key), rateState };
}

// ---------- normalização ----------
export function asArray(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object") {
    if (Array.isArray(payload.data)) return payload.data;
    if (Array.isArray(payload.messages)) return payload.messages;
    if (payload.id) return [payload];
  }
  return [];
}

// Fuso usado para exibir as datas no PDF. A API devolve os horários em UTC;
// sem fixar o fuso, o horário sairia no fuso do processo (ex.: UTC), ficando
// adiantado em relação ao horário local. Padrão Brasil; configurável via
// DCEXPORT_TIMEZONE para outras regiões (ex.: "America/Manaus").
export const DISPLAY_TZ = process.env.DCEXPORT_TIMEZONE || "America/Sao_Paulo";

export function fmtDate(s) {
  if (!s) return "sem data";
  const d = new Date(s);
  if (isNaN(d.getTime())) return "sem data";
  return d.toLocaleString("pt-BR", {
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit",
    timeZone: DISPLAY_TZ,
  });
}

// Extrai o nome de um atendente. Serve tanto para o objeto de cada mensagem
// enviada (m.attendant) quanto para os itens de conversation.attendants[] —
// ambos têm o formato { userId, name, email, ... }.
export function attendantName(a) {
  if (!a) return "";
  if (typeof a === "string") return a;
  return a.name || a.user?.name || a.fullName || "";
}

export function safeName(s) {
  return (s || "conversa")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-zA-Z0-9-_]+/g, "_").slice(0, 60);
}

// Mantém a extensão original do arquivo (importante para o SO reconhecer o
// tipo do anexo ao abrir pelo link do PDF).
export function safeFileName(name, fallbackExt) {
  const original = name || `arquivo${fallbackExt || ""}`;
  const ext = path.extname(original).slice(0, 10);
  const base = path.basename(original, ext) || "arquivo";
  const cleanBase = base.normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-zA-Z0-9-_]+/g, "_").slice(0, 60) || "arquivo";
  const cleanExt = (ext || fallbackExt || "").replace(/[^a-zA-Z0-9.]/g, "").slice(0, 10);
  return cleanBase + cleanExt;
}

export function humanSize(bytes) {
  if (!Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDuration(minutes) {
  if (minutes < 1) return "menos de 1 min";
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (h === 0) return `${m} min`;
  return `${h}h ${String(m).padStart(2, "0")}min`;
}

export function mimeCategory(att) {
  const mt = (att.mimeType || "").toLowerCase();
  if (mt.startsWith("image/")) return "imagem";
  if (mt.startsWith("audio/")) return "audio";
  if (mt.startsWith("video/")) return "video";
  if (mt) return "documento";
  const t = (att.type || "").toLowerCase();
  if (t.includes("image")) return "imagem";
  if (t.includes("audio")) return "audio";
  if (t.includes("video")) return "video";
  return "documento";
}

// ---------- manifesto de integridade (cadeia de custódia) ----------
export function csvEscape(s) {
  const str = String(s ?? "");
  if (/[",\n]/.test(str)) return '"' + str.replace(/"/g, '""') + '"';
  return str;
}
export const MANIFEST_HEADER = "tipo,instancia,conversa,conversa_id,arquivo,caminho,mime_type,tamanho_bytes,sha256,data_hora_extracao\n";

export function ensureManifest(manifestPath) {
  if (!fs.existsSync(manifestPath)) {
    fs.writeFileSync(manifestPath, MANIFEST_HEADER, "utf8");
  }
}
export function appendManifestRows(manifestPath, rows) {
  if (rows.length === 0) return;
  const lines = rows.map((r) => [
    r.tipo, r.instancia, r.conversa, r.conversaId, r.arquivo, r.caminho,
    r.mimeType || "", r.tamanho ?? "", r.sha256, r.dataHora,
  ].map(csvEscape).join(",")).join("\n") + "\n";
  fs.appendFileSync(manifestPath, lines, "utf8");
}
export function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}
export function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

const EXT_NOTE = { imagem: ".jpg", audio: ".ogg", video: ".mp4" };
const CAT_LABEL = { imagem: "imagem", audio: "áudio", video: "vídeo", documento: "documento" };

function attachmentLabel(att, catLabel) {
  const sizeTxt = att.size ? `, ${humanSize(Number(att.size))}` : "";
  return `${sanitizePdfText(att.fileName) || "arquivo"} (${catLabel}${sizeTxt})`;
}

// As fontes padrão do PDF (Helvetica etc.) só suportam a tabela WinAnsi
// (ASCII + Latin-1 + alguns símbolos tipográficos). Caracteres fora dela —
// emojis, por exemplo — sairiam como lixo ("Ø=ÜF..."). Para não corromper o
// PDF, removemos o que a fonte não consegue representar. (Suporte real a emoji
// exigiria embutir uma fonte Unicode dedicada — ver README, seção de
// contribuição.)
const WINANSI_SPECIALS = new Set(
  [..."€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ"]
    .map((c) => c.codePointAt(0))
);
export function sanitizePdfText(s) {
  if (s == null) return s;
  let out = "";
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0);
    if (cp === 0x09 || cp === 0x0A || cp === 0x0D ||   // tab / quebras de linha
        (cp >= 0x20 && cp <= 0x7E) ||                   // ASCII imprimível
        (cp >= 0xA0 && cp <= 0xFF) ||                   // Latin-1 (á, ç, ã, ...)
        WINANSI_SPECIALS.has(cp)) {                     // aspas curvas, travessão, ...
      out += ch;
    }
    // demais (emoji, símbolos fora da tabela): omitidos, para não gerar lixo
  }
  return out;
}

function graphemes(s) {
  const text = String(s || "");
  if (typeof Intl?.Segmenter === "function") {
    return [...new Intl.Segmenter("pt-BR", { granularity: "grapheme" }).segment(text)]
      .map((part) => part.segment);
  }
  return [...text];
}

function hasEmoji(s) {
  return /\p{Extended_Pictographic}/u.test(String(s || ""));
}

function emojiCodepoints(emoji, stripVariation = false) {
  return [...emoji]
    .map((ch) => ch.codePointAt(0))
    .filter((cp) => cp !== 0xFE0E && (!stripVariation || cp !== 0xFE0F))
    .map((cp) => cp.toString(16))
    .join("-");
}

async function downloadEmojiPng(codepoints, filePath) {
  const res = await fetch(`${TWEMOJI_BASE_URL}/${codepoints}.png`, { headers: { Accept: "image/png" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
  return filePath;
}

async function prepareEmojiAssets(texts) {
  const assets = new Map();
  const unique = new Set();
  for (const text of texts) {
    for (const g of graphemes(text)) {
      if (hasEmoji(g)) unique.add(g);
    }
  }

  for (const emoji of unique) {
    const candidates = [emojiCodepoints(emoji), emojiCodepoints(emoji, true)]
      .filter(Boolean)
      .filter((value, index, arr) => arr.indexOf(value) === index);

    for (const codepoints of candidates) {
      const filePath = path.join(EMOJI_CACHE_DIR, `${codepoints}.png`);
      try {
        if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
          await downloadEmojiPng(codepoints, filePath);
        }
        assets.set(emoji, filePath);
        break;
      } catch {
        // tenta a próxima variante; se nenhuma baixar, o render cai no texto alternativo
      }
    }
  }
  return assets;
}

function richTextUnits(text, emojiAssets) {
  const units = [];
  let buffer = "";
  function flushBuffer() {
    if (!buffer) return;
    for (const part of buffer.split(/(\s+)/).filter(Boolean)) {
      units.push({ type: "text", text: part, whitespace: /^\s+$/.test(part) });
    }
    buffer = "";
  }
  for (const g of graphemes(text)) {
    if (g === "\r") continue;
    if (g === "\n") {
      flushBuffer();
      units.push({ type: "newline" });
      continue;
    }
    if (hasEmoji(g) && emojiAssets?.has(g)) {
      flushBuffer();
      units.push({ type: "emoji", path: emojiAssets.get(g), alt: g });
      continue;
    }
    const clean = sanitizePdfText(g);
    if (clean) buffer += clean;
  }
  flushBuffer();
  return units;
}

function splitLongTextUnit(doc, unit, maxWidth) {
  if (unit.type !== "text" || unit.whitespace || doc.widthOfString(unit.text) <= maxWidth) return [unit];
  return [...unit.text].map((text) => ({ type: "text", text, whitespace: false }));
}

function measureRichText(doc, text, opts = {}) {
  const { width, font = "Helvetica", fontSize = 10, emojiAssets } = opts;
  const lineHeight = Math.max(fontSize * 1.35, fontSize + 4);
  const emojiSize = fontSize + 3;
  let lineWidth = 0;
  let lines = 1;
  doc.font(font).fontSize(fontSize);
  for (const originalUnit of richTextUnits(text, emojiAssets)) {
    const expandedUnits = originalUnit.type === "text" ? splitLongTextUnit(doc, originalUnit, width) : [originalUnit];
    for (const unit of expandedUnits) {
      if (unit.type === "newline") {
        lines++;
        lineWidth = 0;
        continue;
      }
      const w = unit.type === "emoji" ? emojiSize : doc.widthOfString(unit.text);
      if (unit.whitespace && lineWidth === 0) continue;
      if (lineWidth > 0 && lineWidth + w > width) {
        lines++;
        lineWidth = 0;
        if (unit.whitespace) continue;
      }
      lineWidth += w;
    }
  }
  return lines * lineHeight;
}

function drawRichText(doc, text, x, y, opts = {}) {
  const { width, font = "Helvetica", fontSize = 10, color = "#111111", emojiAssets } = opts;
  const lineHeight = Math.max(fontSize * 1.35, fontSize + 4);
  const emojiSize = fontSize + 3;
  let cx = x;
  let cy = y;
  doc.font(font).fontSize(fontSize).fillColor(color);
  for (const originalUnit of richTextUnits(text, emojiAssets)) {
    const expandedUnits = originalUnit.type === "text" ? splitLongTextUnit(doc, originalUnit, width) : [originalUnit];
    for (const unit of expandedUnits) {
      if (unit.type === "newline") {
        cx = x;
        cy += lineHeight;
        continue;
      }
      const w = unit.type === "emoji" ? emojiSize : doc.widthOfString(unit.text);
      if (unit.whitespace && cx === x) continue;
      if (cx > x && cx + w > x + width) {
        cx = x;
        cy += lineHeight;
        if (unit.whitespace) continue;
      }
      if (unit.type === "emoji") {
        try {
          doc.image(unit.path, cx, cy - 1, { fit: [emojiSize, emojiSize] });
        } catch (e) {
          if (process.env.DCEXPORT_DEBUG_EMOJI) console.warn(`Falha ao renderizar emoji ${unit.alt}: ${e.message}`);
          doc.text("□", cx, cy, { lineBreak: false });
        }
      } else {
        doc.text(unit.text, cx, cy, { lineBreak: false });
      }
      cx += w;
    }
  }
  doc.fillColor("#000000");
  return cy + lineHeight - y;
}

// opts.logoPath: caminho de um arquivo de imagem para o topo do PDF (opcional).
// opts.downloadMode: true = anexos baixados e embutidos/linkados localmente;
//                     false = anexos ficam só como link direto para a URL original.
export async function buildPdf(conv, messages, tmpPath, opts = {}) {
  const { logoPath, downloadMode = true, exportWarnings = [] } = opts;
  const emojiAssets = await prepareEmojiAssets(messages.map((m) => m.body || ""));

  await new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: "A4", bufferPages: true });
    const stream = fs.createWriteStream(tmpPath);
    doc.pipe(stream);
    stream.on("finish", resolve);
    stream.on("error", reject);
    doc.on("error", reject);

    const usableWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const bubbleMaxWidth = Math.floor(usableWidth * 0.68);
    const bubblePad = 10;
    const textWidth = bubbleMaxWidth - bubblePad * 2;

    // ---------- cabeçalho ----------
    if (logoPath && fs.existsSync(logoPath)) {
      try {
        doc.image(logoPath, doc.page.margins.left, doc.y, { fit: [140, 50] });
        doc.y = Math.max(doc.y, doc.page.margins.top + 55);
      } catch { /* segue sem logo se o arquivo estiver corrompido */ }
    }

    doc.font("Helvetica-Bold").fontSize(16).fillColor("#000000")
      .text(sanitizePdfText(conv.name || conv.id), doc.page.margins.left, doc.y, { width: usableWidth });
    doc.moveDown(0.3);
    doc.font("Helvetica").fontSize(9).fillColor("#555555");
    doc.text(`Instancia: ${sanitizePdfText(conv.instance?.name) || "-"}`);
    if (conv.contact?.phone) doc.text(`Telefone: ${conv.contact.phone}`);
    doc.text(`ID da conversa: ${conv.id}`);
    doc.text(`Exportado em: ${new Date().toLocaleString("pt-BR", { timeZone: DISPLAY_TZ })}`);
    doc.text(`Total de mensagens: ${messages.length}`);
    for (const warning of exportWarnings) {
      doc.fillColor("#8a4b00").text(sanitizePdfText(`Aviso: ${warning}`));
      doc.fillColor("#000000");
    }
    doc.fillColor("#000000");
    doc.moveDown(0.8);
    doc.moveTo(doc.page.margins.left, doc.y)
      .lineTo(doc.page.width - doc.page.margins.right, doc.y)
      .strokeColor("#cccccc").stroke();
    doc.moveDown(0.8);

    // Rótulo de reserva para o lado do negócio (mensagens enviadas), usado
    // quando a mensagem não traz o atendente (ex.: mensagens automáticas/bot).
    // Prioridade: atendente(s) da conversa -> DCEXPORT_AGENT_LABEL -> "Atendente".
    const convAttendants = (Array.isArray(conv.attendants) ? conv.attendants : [])
      .map(attendantName).filter(Boolean);
    const agentLabel = sanitizePdfText(convAttendants.join(", "))
      || process.env.DCEXPORT_AGENT_LABEL || "Atendente";

    const sorted = [...messages].sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));

    for (const m of sorted) {
      const isAgent = !m.received;
      const isInternal = !!m.isInternal;
      // Recebida: nome do contato. Enviada: nome do atendente daquela mensagem
      // (m.attendant); se não houver (mensagem automática), cai no agentLabel.
      const senderName = sanitizePdfText(
        m.received
          ? (m.contact?.name || conv.contact?.name || conv.name || "Contato")
          : (attendantName(m.attendant) || agentLabel)
      );
      const time = fmtDate(m.createdAt);
      const bodyText = (m.body || "").trim();
      const atts = Array.isArray(m.attachments) ? m.attachments : [];

      // --- mede a altura necessária antes de desenhar qualquer coisa ---
      doc.font("Helvetica-Bold").fontSize(8.5);
      let contentHeight = doc.heightOfString(senderName, { width: textWidth }) + 4;
      if (isInternal) contentHeight += 12;

      if (bodyText) {
        doc.font("Helvetica").fontSize(10);
        contentHeight += measureRichText(doc, bodyText, { width: textWidth, fontSize: 10, emojiAssets }) + 4;
      }
      if (m.location) {
        doc.font("Helvetica").fontSize(8.5);
        const locTxt = sanitizePdfText(`[LOCALIZACAO] ${m.location.name || ""} ${m.location.address || ""}`.trim());
        contentHeight += doc.heightOfString(locTxt, { width: textWidth }) + 4;
      }
      if (Array.isArray(m.vcard) && m.vcard.length) {
        contentHeight += 14;
      }

      const attMeta = [];
      for (const att of atts) {
        const category = mimeCategory(att);
        const catLabel = CAT_LABEL[category];
        const label = attachmentLabel(att, catLabel);
        const embeddable = downloadMode && !!att._local?.embeddable;
        let h = embeddable ? 224 : 0;
        doc.font("Helvetica").fontSize(8.5);
        const linkText = downloadMode
          ? (att._local ? `> Abrir anexo: ${label}` : `> ${label} (FALHA AO BAIXAR)`)
          : `> ${label}${EXT_NOTE[category] ? " — salve como " + EXT_NOTE[category] : ""}`;
        h += doc.heightOfString(linkText, { width: textWidth }) + 6;
        attMeta.push({ att, embeddable, linkText, h });
        contentHeight += h;
      }
      contentHeight += 12; // linha do horário
      contentHeight += bubblePad * 2;

      if (doc.y + contentHeight > doc.page.height - doc.page.margins.bottom) doc.addPage();

      const bubbleTop = doc.y;
      const bubbleX = isAgent
        ? doc.page.width - doc.page.margins.right - bubbleMaxWidth
        : doc.page.margins.left;

      doc.roundedRect(bubbleX, bubbleTop, bubbleMaxWidth, contentHeight, 8)
        .fillAndStroke(isInternal ? "#fff3cd" : (isAgent ? "#dcf8c6" : "#ffffff"), isInternal ? "#e0a800" : (isAgent ? "#c5edac" : "#e0e0e0"));

      let cy = bubbleTop + bubblePad;
      const cx = bubbleX + bubblePad;

      if (isInternal) {
        doc.font("Helvetica-Bold").fontSize(7.5).fillColor("#9a6b00");
        doc.text("MENSAGEM INTERNA - nao enviada ao cliente", cx, cy, { width: textWidth });
        cy += doc.heightOfString("MENSAGEM INTERNA - nao enviada ao cliente", { width: textWidth }) + 2;
      }
      doc.font("Helvetica-Bold").fontSize(8.5).fillColor(isInternal ? "#9a6b00" : (isAgent ? "#2e7d32" : "#075e54"));
      doc.text(senderName, cx, cy, { width: textWidth });
      cy += doc.heightOfString(senderName, { width: textWidth }) + 4;

      if (bodyText) {
        cy += drawRichText(doc, bodyText, cx, cy, { width: textWidth, fontSize: 10, color: "#111111", emojiAssets }) + 4;
      }

      if (m.location) {
        const locTxt = sanitizePdfText(`[LOCALIZACAO] ${m.location.name || ""} ${m.location.address || ""} (${m.location.latitude}, ${m.location.longitude})`.trim());
        doc.font("Helvetica").fontSize(8.5).fillColor("#333333");
        doc.text(locTxt, cx, cy, { width: textWidth });
        cy += doc.heightOfString(locTxt, { width: textWidth }) + 4;
      }

      if (Array.isArray(m.vcard) && m.vcard.length) {
        doc.font("Helvetica").fontSize(8.5).fillColor("#333333");
        doc.text(`[CONTATO ANEXADO] ${m.vcard.length} cartao(oes) de contato`, cx, cy, { width: textWidth });
        cy += 14;
      }

      for (const meta of attMeta) {
        if (meta.embeddable) {
          try {
            doc.image(meta.att._local.path, cx, cy, { fit: [textWidth, 220] });
            cy += 224;
          } catch { /* cai para o link abaixo mesmo assim */ }
        }
        doc.font("Helvetica").fontSize(8.5);
        const linkColor = downloadMode ? (meta.att._local ? "#1a56db" : "#b91c1c") : "#1a56db";
        doc.fillColor(linkColor).text(meta.linkText, cx, cy, { width: textWidth, underline: downloadMode ? !!meta.att._local : true });
        const linkTargetUrl = downloadMode ? meta.att._local?.fileUrl : meta.att.url;
        if (linkTargetUrl) {
          doc.link(cx, cy, textWidth, doc.heightOfString(meta.linkText, { width: textWidth }), linkTargetUrl);
        }
        cy += doc.heightOfString(meta.linkText, { width: textWidth }) + 6;
      }

      doc.font("Helvetica").fontSize(7.5).fillColor("#666666");
      doc.text(time, cx, bubbleTop + contentHeight - bubblePad - 10, { width: textWidth, align: "right" });
      doc.fillColor("#000000");

      doc.y = bubbleTop + contentHeight + 10;
    }

    doc.end();
  });
}

// Baixa todos os anexos de uma conversa (com paralelismo limitado) e devolve
// as linhas de manifesto correspondentes. Preenche att._local em cada anexo.
// Se downloadMode=false, não baixa nada — só registra no manifesto que o
// anexo ficou como link direto (o PDF vai referenciar a URL original).
export async function downloadAttachments(dc, conv, messages, attachDir, downloadMode = true) {
  const jobs = [];
  for (const m of messages) {
    const atts = Array.isArray(m.attachments) ? m.attachments : [];
    for (const att of atts) jobs.push({ m, att });
  }
  const manifestRows = [];

  if (!downloadMode) {
    for (const { att } of jobs) {
      att._local = null;
      manifestRows.push({
        tipo: "anexo_link", instancia: conv.instance?.name || "", conversa: conv.name || conv.id,
        conversaId: conv.id, arquivo: att.fileName || "", caminho: att.url || "", mimeType: att.mimeType,
        tamanho: att.size || "", sha256: "(nao baixado - link direto no PDF)", dataHora: new Date().toISOString(),
      });
    }
    return manifestRows;
  }

  let cursor = 0;
  async function worker() {
    while (cursor < jobs.length) {
      const { m, att } = jobs[cursor++];
      const category = mimeCategory(att);
      const extGuess = category === "imagem" ? ".jpg" : category === "audio" ? ".ogg" : category === "video" ? ".mp4" : "";
      const fname = `${String(m.id).slice(0, 8)}_${safeFileName(att.fileName, extGuess)}`;
      const filePath = path.join(attachDir, fname);
      try {
        if (!att.url) throw new Error("anexo sem URL de download");
        let buf;
        if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
          buf = fs.readFileSync(filePath);
        } else {
          fs.mkdirSync(attachDir, { recursive: true });
          buf = await dc.downloadBinary(att.url);
          fs.writeFileSync(filePath, buf);
        }
        const mt = (att.mimeType || "").toLowerCase();
        att._local = {
          path: filePath,
          fileUrl: pathToFileURL(filePath).href,
          category,
          embeddable: mt === "image/jpeg" || mt === "image/jpg" || mt === "image/png",
        };
        manifestRows.push({
          tipo: "anexo", instancia: conv.instance?.name || "", conversa: conv.name || conv.id,
          conversaId: conv.id, arquivo: fname, caminho: filePath, mimeType: att.mimeType,
          tamanho: buf.length, sha256: sha256Buffer(buf), dataHora: new Date().toISOString(),
        });
      } catch (e) {
        att._local = null;
        manifestRows.push({
          tipo: "anexo_erro", instancia: conv.instance?.name || "", conversa: conv.name || conv.id,
          conversaId: conv.id, arquivo: fname, caminho: "", mimeType: att.mimeType,
          tamanho: "", sha256: `ERRO: ${e.message}`, dataHora: new Date().toISOString(),
        });
      }
    }
  }
  await Promise.all(Array.from({ length: ATTACH_CONCURRENCY }, () => worker()));
  return manifestRows;
}

// ---------- operações de alto nível ----------
export async function listInstances(dc) {
  return asArray(await dc.dcFetch("/instances"))
    .map((i) => ({ id: String(i.id ?? i._id ?? ""), name: i.name ?? "(sem nome)", status: i.status }))
    .filter((i) => i.id);
}

export async function listMultiAttendants(dc) {
  return asArray(await dc.dcFetch("/attendants/multi"))
    .map((a) => ({
      id: String(a.id ?? a._id ?? a.userId ?? ""),
      name: attendantName(a) || a.email || a.phone || "(sem nome)",
      email: a.email || "",
    }))
    .filter((a) => a.id);
}

export async function listConversations(dc, selectedIds, onPage) {
  const filterQs = selectedIds && selectedIds.length > 0
    ? `filter[instances]=${encodeURIComponent(selectedIds.join(","))}&`
    : "";
  const conversations = [];
  const seen = new Set();
  for (let page = 0; page < 100; page++) {
    const skip = page * API_PAGE_SIZE;
    const payload = await dc.dcFetch(`/conversations?${filterQs}skip=${skip}&take=${API_PAGE_SIZE}`);
    const batch = asArray(payload);
    for (const c of batch) if (c?.id && !seen.has(c.id)) { seen.add(c.id); conversations.push(c); }
    if (onPage) onPage(conversations.length);
    if (batch.length < API_PAGE_SIZE) break;
  }
  return conversations;

}

// Busca o histórico COMPLETO de mensagens de uma conversa.
//
// A rota pública /api/v1/conversations/{id}/messages devolve no máximo as 20
// mensagens mais recentes e ignora skip/take/page/limit/cursor (confirmado
// empiricamente em 15 conversas + ~30 variações de parâmetros). O host interno
// MESSAGING_BASE, porém, aceita skip/take e devolve tudo — usando a mesma chave.
// Paginamos em lotes de MESSAGES_PAGE_SIZE até um lote vir incompleto (fim).
export async function fetchAllMessages(dc, conversationId) {
  const id = encodeURIComponent(conversationId);
  const all = [];
  const seen = new Set();
  const MAX_PAGES = 1000; // trava de segurança (100k mensagens)
  for (let page = 0; page < MAX_PAGES; page++) {
    const skip = page * MESSAGES_PAGE_SIZE;
    const url = `/conversations/${id}/messages?skip=${skip}&take=${MESSAGES_PAGE_SIZE}`;
    const batch = asArray(await dc.dcFetch(url)); // asArray já extrai .messages
    for (const m of batch) {
      const key = m?.id ?? `${m?.createdAt || ""}|${String(m?.body || "").slice(0, 40)}`;
      if (!seen.has(key)) {
        seen.add(key);
        all.push(m);
      }
    }
    if (batch.length < MESSAGES_PAGE_SIZE) break; // último lote: acabou
  }
  return all;
}

async function fetchLeadByPhone(dc, phone) {
  if (!phone) return null;
  try {
    const payload = await dc.dcFetch(`/leads?search=${encodeURIComponent(phone)}&skip=0&take=10`);
    return asArray(payload).find((lead) => String(lead.phone || lead.rawPhone || "") === String(phone)) || asArray(payload)[0] || null;
  } catch {
    return null;
  }
}

function idList(value) {
  if (Array.isArray(value)) return value.map(String).map((s) => s.trim()).filter(Boolean);
  return String(value || "").split(",").map((s) => s.trim()).filter(Boolean);
}

function conversationStatus(c) {
  if (c.finished) return "finished";
  if (c.lastMessageIsAutomation) return "automation";
  if (c.isPending) return "waiting";
  return "opened";
}

function conversationDepartment(c) {
  const dept = c.currentDepartment || c.currentThread?.department || null;
  if (!dept) return { id: "", name: "" };
  const id = dept.id ? String(dept.id) : "";
  return { id, name: dept.name || id };
}

function withinLast24h(dateValue) {
  if (!dateValue) return false;
  const date = new Date(dateValue);
  return Number.isFinite(date.getTime()) && date.getTime() >= Date.now() - 24 * 60 * 60 * 1000;
}

// Busca conversas por nome ou telefone (usado na tela de "Exportação por Pessoa").
// Usa os filtros oficiais documentados para /conversations; a rota de mensagens
// continua sem paginação documentada, então a proteção de histórico truncado fica no PDF.
export async function searchConversations(dc, {
  search = "",
  instanceIds = [],
  attendantIds = [],
  departmentIds = [],
  status = "",
  openWindow = "all",
} = {}) {
  const parts = [`take=100`, `skip=0`];
  const instances = idList(instanceIds);
  const attendants = idList(attendantIds);
  const departments = idList(departmentIds);
  if (search) parts.push(`search=${encodeURIComponent(search)}`);
  if (instances.length > 0) parts.push(`filter[instances]=${encodeURIComponent(instances.join(","))}`);
  if (attendants.length > 0) parts.push(`filter[attendants]=${encodeURIComponent(attendants.join(","))}`);
  if (departments.length > 0) parts.push(`filter[departments]=${encodeURIComponent(departments.join(","))}`);
  if (status) parts.push(`filter[status]=${encodeURIComponent(status)}`);
  if (openWindow === "last24h" || openWindow === "all") parts.push(`filter[openWindow]=${openWindow}`);
  const payload = await dc.dcFetch(`/conversations?${parts.join("&")}`);
  return asArray(payload).map((c) => ({
    id: String(c.id),
    name: c.name || c.contact?.name || "(sem nome)",
    phone: c.contact?.contactId || "",
    instanceId: c.instance?.id ? String(c.instance.id) : "",
    instanceName: c.instance?.name || "(sem instância)",
    lastMessageDate: c.lastMessageDate || c.updatedAt || null,
    status: conversationStatus(c),
    finished: !!c.finished,
    department: conversationDepartment(c),
    attendantIds: (Array.isArray(c.attendants) ? c.attendants : [])
      .map((a) => String(a?.id || a?._id || a || ""))
      .filter(Boolean),
    threadCode: c.currentThread?.code || "",
  })).filter((c) => {
    if (status && c.status !== status) return false;
    if (openWindow === "last24h" && !withinLast24h(c.lastMessageDate)) return false;
    if (instances.length > 0 && !instances.includes(c.instanceId)) return false;
    if (departments.length > 0 && !departments.includes(c.department?.id)) return false;
    if (attendants.length > 0 && !c.attendantIds.some((id) => attendants.includes(id))) return false;
    return true;
  });
}

export function fileFor(outDir, c) {
  const instName = c.instance?.name ? safeName(c.instance.name) : "sem_instancia";
  const dir = path.join(outDir, instName);
  const base = `${safeName(c.name || c.id)}_${String(c.id).slice(0, 8)}`;
  return { dir, base, pdfFile: path.join(dir, `${base}.pdf`), attachDir: path.join(dir, `${base}_anexos`) };
}

export function fileExistsNonEmpty(f) {
  return fs.existsSync(f) && fs.statSync(f).size > 0;
}

// opts: { dateRange: {dateFrom, dateTo}, downloadMode: boolean, logoPath: string }
export async function exportConversation(dc, conv, outDir, manifestPath, opts = {}) {
  const { dateRange, downloadMode = true, logoPath } = opts;
  const { dir, pdfFile, attachDir } = fileFor(outDir, conv);
  fs.mkdirSync(dir, { recursive: true });

  if (fileExistsNonEmpty(pdfFile)) {
    return { status: "skipped", pdfFile };
  }

  let msgs = await fetchAllMessages(dc, conv.id);
  const exportWarnings = [];

  // (O aviso de "apenas 20 mensagens" foi removido: fetchAllMessages agora
  // pagina o histórico completo pelo host interno, então o teto de 20 acabou.)

  if (dateRange && (dateRange.dateFrom || dateRange.dateTo)) {
    const fromTs = dateRange.dateFrom ? new Date(`${dateRange.dateFrom}T00:00:00`).getTime() : -Infinity;
    const toTs = dateRange.dateTo ? new Date(`${dateRange.dateTo}T23:59:59.999`).getTime() : Infinity;
    msgs = msgs.filter((m) => {
      const t = new Date(m.createdAt || 0).getTime();
      return Number.isFinite(t) && t >= fromTs && t <= toTs;
    });
  }

  const attachRows = await downloadAttachments(dc, conv, msgs, attachDir, downloadMode);

  const tmp = pdfFile + ".tmp";
  await buildPdf(conv, msgs, tmp, { logoPath, downloadMode, exportWarnings });

  const pdfBuf = fs.readFileSync(tmp);
  const pdfRow = {
    tipo: "pdf", instancia: conv.instance?.name || "", conversa: conv.name || conv.id, conversaId: conv.id,
    arquivo: path.basename(pdfFile), caminho: pdfFile, mimeType: "application/pdf",
    tamanho: pdfBuf.length, sha256: sha256Buffer(pdfBuf), dataHora: new Date().toISOString(),
  };

  fs.renameSync(tmp, pdfFile);
  if (manifestPath) {
    ensureManifest(manifestPath);
    appendManifestRows(manifestPath, [...attachRows, pdfRow]);
  }
  return { status: "ok", pdfFile, messageCount: msgs.length };
}
