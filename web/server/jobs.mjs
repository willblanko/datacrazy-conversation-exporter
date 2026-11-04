// =============================================================================
// Gerenciador de exportações em segundo plano, isolado por usuário.
//
// Cada exportação (job) roda em background no processo do servidor; o
// usuário pode fechar o navegador e voltar depois para ver o progresso ou
// baixar o .zip quando terminar. A chave DataCrazy usada é a única chave
// compartilhada da instalação (ver web/server/settings.mjs), passada pelo
// app para cada job — o usuário não digita nem vê essa chave. Se o servidor
// reiniciar no meio de um job, ele fica marcado como "interrompida" e é só
// clicar em Continuar (o servidor reusa a chave compartilhada; conversas já
// exportadas são puladas automaticamente).
// =============================================================================

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import archiver from "archiver";
import {
  createDcClient, listInstances, listConversations, exportConversation,
} from "../../lib/datacrazy-core.mjs";
import { DATA_DIR, LOGO_PATH } from "./config.mjs";

const MAX_CONCURRENT_JOBS = Math.max(1, Number(process.env.DCEXPORT_MAX_CONCURRENT_JOBS || 2));

fs.mkdirSync(DATA_DIR, { recursive: true });

const jobs = new Map(); // jobId -> job (espelha o _job.json em disco)
let runningCount = 0;
const queue = [];
const cancelRequested = new Set(); // jobIds que o usuário pediu para interromper

function safePart(s) {
  return String(s).replace(/[^a-zA-Z0-9_.-]+/g, "_").slice(0, 60) || "user";
}
function userDir(username) {
  const dir = path.join(DATA_DIR, safePart(username));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function jobDir(username, jobId) {
  return path.join(userDir(username), jobId);
}
function outDirFor(job) {
  return path.join(jobDir(job.username, job.id), "conversas");
}
function manifestFor(job) {
  return path.join(outDirFor(job), "_integridade.csv");
}
export function zipPathFor(job) {
  return path.join(jobDir(job.username, job.id), "export.zip");
}
function dirSizeBytes(dir) {
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        total += dirSizeBytes(fullPath);
      } else if (entry.isFile()) {
        total += fs.statSync(fullPath).size;
      }
    }
  } catch {
    return total;
  }
  return total;
}
function exportSizeBytes(job) {
  const zipPath = zipPathFor(job);
  try {
    if (job.zipReady && fs.existsSync(zipPath)) {
      return fs.statSync(zipPath).size;
    }
  } catch {
    return 0;
  }
  return dirSizeBytes(outDirFor(job));
}
function jobForDashboard(job) {
  return { ...job, sizeBytes: exportSizeBytes(job) };
}
function saveJob(job) {
  fs.mkdirSync(jobDir(job.username, job.id), { recursive: true });
  fs.writeFileSync(path.join(jobDir(job.username, job.id), "_job.json"), JSON.stringify(job, null, 2), "utf8");
}

// Repovoa a lista de jobs a partir do disco quando o servidor sobe (assim o
// histórico de exportações de cada usuário sobrevive a um restart do app).
export function loadJobsFromDisk() {
  if (!fs.existsSync(DATA_DIR)) return;
  for (const username of fs.readdirSync(DATA_DIR)) {
    const uDir = path.join(DATA_DIR, username);
    if (!fs.statSync(uDir).isDirectory()) continue;
    for (const jobId of fs.readdirSync(uDir)) {
      const jPath = path.join(uDir, jobId, "_job.json");
      if (!fs.existsSync(jPath)) continue;
      try {
        const job = JSON.parse(fs.readFileSync(jPath, "utf8"));
        if (job.status === "executando" || job.status === "na_fila") {
          job.status = "interrompida";
          job.error = "O servidor foi reiniciado antes de terminar. Clique em Continuar para retomar.";
          saveJob(job);
        }
        jobs.set(job.id, job);
      } catch {
        // job corrompido/incompleto: ignora
      }
    }
  }
}

export function listJobsForUser(username) {
  return [...jobs.values()]
    .filter((j) => j.username === username)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .map(jobForDashboard);
}

const PAGE_SIZES = [5, 10, 15, 20];

// Página de exportações do usuário (mais recentes primeiro). Evita que a lista
// cresça indefinidamente na tela quando muitas exportações se acumulam.
export function listJobsPage(username, page = 1, pageSize = 10) {
  const all = listJobsForUser(username);
  const total = all.length;
  const ps = PAGE_SIZES.includes(pageSize) ? pageSize : 10;
  const totalPages = Math.max(1, Math.ceil(total / ps));
  const p = Math.min(Math.max(1, Math.floor(page) || 1), totalPages);
  const start = (p - 1) * ps;
  return { jobs: all.slice(start, start + ps), total, page: p, pageSize: ps, totalPages };
}

export function getJob(username, jobId) {
  const j = jobs.get(jobId);
  if (!j || j.username !== username) return null;
  return j;
}

export function createJob({ username, instanceSelection, instanceLabel, downloadAttachments = true }) {
  const id = crypto.randomUUID();
  const job = {
    id, username, createdAt: new Date().toISOString(), startedAt: null, finishedAt: null,
    status: "na_fila", instanceSelection, instanceLabel, downloadAttachments,
    total: 0, done: 0, ok: 0, fail: 0, skipped: 0, error: null, zipReady: false,
  };
  saveJob(job);
  jobs.set(id, job);
  return job;
}

// Inicia (ou retoma) o processamento de um job. O token só existe no
// closure desta chamada, nunca é anexado ao objeto `job` (que é persistido
// em disco).
export function runJob(job, token) {
  job.status = "na_fila";
  job.error = null;
  saveJob(job);
  queue.push({ job, token });
  pump();
}

function pump() {
  while (runningCount < MAX_CONCURRENT_JOBS && queue.length > 0) {
    const { job, token } = queue.shift();
    runningCount++;
    processJob(job, token)
      .catch((e) => {
        job.status = "erro";
        job.error = e.message;
        job.finishedAt = new Date().toISOString();
        saveJob(job);
      })
      .finally(() => {
        runningCount--;
        pump();
      });
  }
}

async function processJob(job, token) {
  job.status = "executando";
  job.startedAt = job.startedAt || new Date().toISOString();
  job.done = 0; job.ok = 0; job.fail = 0; job.skipped = 0;
  saveJob(job);

  const dc = createDcClient(token);
  const outDir = outDirFor(job);
  fs.mkdirSync(outDir, { recursive: true });
  const manifestPath = manifestFor(job);

let conversations;
  let dateRange = null;

  if (job.instanceSelection?.type === "conversation") {
    // Exportação de uma única pessoa, vinda da busca por nome/telefone.
    const sel = job.instanceSelection;
    conversations = [{
      id: sel.conversationId,
      name: sel.conversationName,
      instance: { id: sel.instanceId, name: sel.instanceName },
      // inclui o nome do contato (não só o telefone), senão as mensagens
      // recebidas saem como "Contato" em vez do nome real da pessoa.
      contact: { name: sel.conversationName, phone: sel.phone },
    }];
    dateRange = (sel.dateFrom || sel.dateTo) ? { dateFrom: sel.dateFrom, dateTo: sel.dateTo } : null;
  } else {
    const instances = await listInstances(dc);
    const selectedIds = job.instanceSelection?.all
      ? []
      : (job.instanceSelection?.ids || []).filter((id) => instances.some((i) => i.id === id));

    conversations = await listConversations(dc, selectedIds, (n) => {
      job.total = n;
      saveJob(job);
    });
  }
  job.total = conversations.length;
  saveJob(job);

  if (cancelRequested.has(job.id)) return finishAsInterrupted(job);

  let cursor = 0;
  async function worker() {
    while (cursor < conversations.length) {
      if (cancelRequested.has(job.id)) return; // interrompida pelo usuário
      const c = conversations[cursor++];
      try {
        const res = await exportConversation(dc, c, outDir, manifestPath, {
          dateRange: dateRange || undefined,
          downloadMode: job.downloadAttachments !== false,
          logoPath: LOGO_PATH,
        });
        if (res.status === "skipped") job.skipped++; else job.ok++;
      } catch (err) {
        console.error(`[job ${job.id}] falha na conversa ${c?.id} (${c?.name}):`, err?.stack || err);
        job.fail++;
      }
      job.done++;
      saveJob(job);
    }
  }
  // 1 trilha: a cota da API é por token/conta, então mais trilhas não
  // aceleram — só fariam o auto-throttle esperar mais (mesmo raciocínio do
  // script de terminal).
  await worker();

  if (cancelRequested.has(job.id)) return finishAsInterrupted(job);

  job.status = "concluida";
  job.finishedAt = new Date().toISOString();
  saveJob(job);

  await buildZip(job);
}

// Marca o job como interrompido pelo usuário (retomável via "Continuar"). O
// que já foi exportado fica em disco e é pulado ao retomar.
function finishAsInterrupted(job) {
  cancelRequested.delete(job.id);
  job.status = "interrompida";
  job.error = "Interrompida por você. Clique em Continuar para retomar de onde parou.";
  job.finishedAt = new Date().toISOString();
  saveJob(job);
}

// Pede a interrupção de um job em andamento ou na fila. Se ainda está só na
// fila, tira dela na hora; se está executando, sinaliza e o worker encerra ao
// terminar a conversa atual (parada cooperativa, sem corromper arquivos).
export function cancelJob(job) {
  if (job.status !== "executando" && job.status !== "na_fila") {
    throw new Error("Só é possível interromper uma exportação em andamento ou na fila.");
  }
  cancelRequested.add(job.id);
  const qi = queue.findIndex((q) => q.job.id === job.id);
  if (qi !== -1) {
    queue.splice(qi, 1);
    finishAsInterrupted(job);
  }
}

// Remove uma exportação do servidor: apaga a pasta (PDFs, anexos, zip) e tira
// da memória. Não permite excluir enquanto está rodando/na fila.
//
// Apaga os arquivos PRIMEIRO e só então remove o job da lista: se a remoção
// falhar (no Windows, um PDF/zip aberto trava o arquivo), o job continua na
// lista e o usuário pode fechar o arquivo e tentar de novo — em vez de o
// registro sumir e a pasta ficar órfã.
export function deleteJob(job) {
  if (job.status === "executando" || job.status === "na_fila") {
    throw new Error("Interrompa a exportação antes de excluí-la.");
  }
  try {
    fs.rmSync(jobDir(job.username, job.id), { recursive: true, force: true });
  } catch (e) {
    if (["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(e.code)) {
      throw new Error(
        "Não foi possível excluir: um arquivo desta exportação está aberto " +
        "(por exemplo, um PDF ou o .zip). Feche o arquivo e tente novamente."
      );
    }
    throw e;
  }
  cancelRequested.delete(job.id);
  jobs.delete(job.id);
}

async function buildZip(job) {
  const zipPath = zipPathFor(job);
  const tmpPath = zipPath + ".tmp";
  const outDir = outDirFor(job);
  await new Promise((resolve, reject) => {
    const output = fs.createWriteStream(tmpPath);
    const archive = archiver("zip", { zlib: { level: 9 } });
    output.on("close", resolve);
    archive.on("error", reject);
    archive.pipe(output);
    archive.directory(outDir, false);
    archive.finalize();
  });
  fs.renameSync(tmpPath, zipPath);
  job.zipReady = true;
  saveJob(job);
}
