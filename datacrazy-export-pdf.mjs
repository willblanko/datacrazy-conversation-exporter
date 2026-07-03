#!/usr/bin/env node
// =============================================================================
// Exportador DataCrazy -> PDF (com anexos baixados e linkados), pensado para
// uso como prova em processos.
//
// Para cada conversa gera:
//   <instancia>/<conversa>.pdf              -> log de mensagens em PDF
//   <instancia>/<conversa>_anexos/...        -> arquivos originais baixados
//   _integridade.csv                         -> hash SHA-256 + data/hora de
//                                                cada PDF e anexo exportado
//
// Imagens (jpeg/png) aparecem embutidas no PDF. Áudio, vídeo e documentos
// viram um link clicável dentro do PDF que abre o arquivo baixado ao lado.
//
// Uso:
//   npm install                 (uma vez, instala as dependências)
//   node datacrazy-export-pdf.mjs
//   node datacrazy-export-pdf.mjs --token dc_xxx --instances id1,id2 --out ./pasta
//   node datacrazy-export-pdf.mjs --all --out ./pasta   (todas as instâncias)
//
// O token NÃO é salvo em lugar nenhum; fica só na memória do processo.
//
// A lógica de fato (chamadas à API, PDF, anexos, manifesto) mora em
// lib/datacrazy-core.mjs, compartilhada com o app web (web/server).
// =============================================================================

import readline from "node:readline";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  createDcClient, listInstances, listConversations, exportConversation,
  fileFor, fileExistsNonEmpty, formatDuration,
} from "./lib/datacrazy-core.mjs";

// ---------- args ----------
function getArg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : undefined;
}
const flagAll = process.argv.includes("--all");
const flagYes = process.argv.includes("--yes") || process.argv.includes("-y");
const CONCURRENCY = Math.max(1, Math.min(20, Number(getArg("concurrency") || 1)));
const RATE_DELAY_MS = Math.max(0, Number(getArg("delay") || 0));

// ---------- prompts ----------
function ask(query) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(query, (a) => { rl.close(); resolve(a.trim()); }));
}
function askHidden(query) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    process.stdout.write(query);
    rl.question("", (val) => { rl.close(); process.stdout.write("\n"); resolve(val.trim()); });
    rl._writeToOutput = () => {}; // não ecoa o token
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log("\n=== Exportador DataCrazy -> PDF (com anexos) ===\n");

  let token = getArg("token") || process.env.DC_TOKEN;
  if (!token) token = await askHidden("Cole o token DataCrazy (nao aparece na tela): ");
  if (!token) { console.error("Token obrigatorio."); process.exit(1); }

  const dc = createDcClient(token);

  let selectedIds = [];
  let instances = [];
  try {
    process.stdout.write("Buscando instancias... ");
    instances = await listInstances(dc);
    console.log(`${instances.length} encontrada(s).\n`);
  } catch (e) {
    console.error("\nFalha ao listar instancias:", e.message);
    process.exit(1);
  }

  const argInstances = getArg("instances");
  if (flagAll) {
    selectedIds = [];
    console.log("Selecionado: TODAS as instancias.\n");
  } else if (argInstances) {
    selectedIds = argInstances.split(",").map((s) => s.trim()).filter(Boolean);
  } else {
    instances.forEach((i, idx) =>
      console.log(`  [${idx + 1}] ${i.name}  (${i.id})${i.status ? " - " + i.status : ""}`));
    console.log("  [0] TODAS\n");
    const pick = await ask("Escolha a(s) instancia(s) (ex: 1,3 ou 0 para todas): ");
    if (pick === "0" || pick.toLowerCase() === "todas") {
      selectedIds = [];
    } else {
      selectedIds = pick.split(",").map((s) => instances[Number(s.trim()) - 1]?.id).filter(Boolean);
      if (selectedIds.length === 0) { console.error("Nenhuma instancia valida."); process.exit(1); }
    }
  }

  let outDir = getArg("out");
  if (!outDir) outDir = await ask("Pasta de destino (Enter = ./export-datacrazy-pdf): ");
  if (!outDir) outDir = "./export-datacrazy-pdf";
  outDir = path.resolve(outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const manifestPath = path.join(outDir, "_integridade.csv");
  console.log(`\nSalvando em: ${outDir}\n`);

  console.log("Carregando lista de conversas...");
  const conversations = await listConversations(dc, selectedIds, (n) => {
    process.stdout.write(`\r  ${n} conversas...`);
  });
  const total = conversations.length;
  console.log(`\n\nTotal: ${total} conversas encontradas.`);

  const jaBaixadas = conversations.filter((c) => fileExistsNonEmpty(fileFor(outDir, c).pdfFile)).length;
  const faltam = total - jaBaixadas;

  const limitState = dc.getRouteLimit("/conversations") || dc.getRouteLimit("/instances");
  const reqsPorMin = (limitState && Number.isFinite(limitState.limit)) ? limitState.limit : 30;
  const minutosEstimados = (faltam / reqsPorMin) * 1.08;

  console.log(`Ja baixadas (serao puladas): ${jaBaixadas}`);
  console.log(`Faltam baixar: ${faltam}`);
  console.log(`Limite da sua conta: ${reqsPorMin} conversas por minuto (${reqsPorMin} req/min)`);
  console.log(`\nTempo estimado: ~${formatDuration(minutosEstimados)} (varia com a quantidade/tamanho dos anexos; pode parar e continuar depois)\n`);

  if (faltam === 0) {
    console.log("Tudo ja foi baixado. Nada a fazer.");
    return;
  }

  if (!flagYes) {
    const resp = (await ask("Deseja continuar? (s/n): ")).toLowerCase();
    if (resp !== "s" && resp !== "sim" && resp !== "y" && resp !== "yes") {
      console.log("Cancelado. Nada foi baixado.");
      return;
    }
  }
  console.log(`\nBaixando e gerando PDFs (${CONCURRENCY} conversa(s) em paralelo, ritmo automatico)...\n`);

  let ok = 0, fail = 0, skipped = 0, done = 0;
  const errors = [];

  async function processOne(c) {
    try {
      const res = await exportConversation(dc, c, outDir, manifestPath);
      if (res.status === "skipped") skipped++; else ok++;
      if (RATE_DELAY_MS > 0) await sleep(RATE_DELAY_MS);
    } catch (e) {
      fail++;
      errors.push({ id: c.id, name: c.name, error: e.message });
    }
    done++;
    process.stdout.write(`\r[${done}/${total}] ok=${ok} erros=${fail} pulados=${skipped}   `);
  }

  let cursor = 0;
  async function worker() {
    while (cursor < conversations.length) {
      const c = conversations[cursor++];
      await processOne(c);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  console.log(`\n\n=== Concluido ===`);
  console.log(`Sucessos: ${ok} | Erros: ${fail} | Pulados (ja existiam): ${skipped}`);
  console.log(`Arquivos em: ${outDir}`);
  console.log(`Manifesto de integridade (hash SHA-256): ${manifestPath}`);
  if (errors.length > 0) {
    const errFile = path.join(outDir, "_erros.json");
    fs.writeFileSync(errFile, JSON.stringify(errors, null, 2), "utf8");
    console.log(`Lista de erros salva em: ${errFile}`);
  }
}

main().catch((e) => { console.error("\nErro fatal:", e.message); process.exit(1); });
