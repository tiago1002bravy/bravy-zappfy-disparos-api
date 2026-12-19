import 'reflect-metadata';
import { config as loadEnv } from 'dotenv';
loadEnv();

import { FlowProducer, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { Client as MinioClient } from 'minio';
import { GroupUpdateSchedule, PrismaClient } from '@prisma/client';

import {
  QUEUE_SEND_MESSAGE,
  QUEUE_SEND_MESSAGE_FINALIZE,
  QUEUE_SEND_MESSAGE_SINGLE,
  QUEUE_UPDATE_GROUP,
  SendMessageFinalizeJobData,
  SendMessageJobData,
  SendMessageSingleJobData,
  UpdateGroupJobData,
} from './queue/queue.constants';
import { decryptToken } from './common/crypto.util';
import { ZappfyClient } from './modules/zappfy/zappfy.client';
import { notifyFailure } from './queue/webhook-notify.util';
import { getOrderedPool, recordInstanceFailure, recordInstanceSuccess } from './common/instance-pool.util';
import { resolveShortlinkRotation } from './common/shortlink-rotation.util';
import { createContactSyncWorker, registerContactSyncRepeatables } from './workers/contact-sync.worker';
import { createCampaignWorkers } from './workers/campaign.worker';
import { createFlowWorkers, registerFlowScheduler } from './workers/flow.worker';
import { createGroupBufferWorker, registerGroupBufferRepeatables } from './workers/group-buffer.worker';
import { createOptOutSyncWorker, registerOptOutSyncRepeatables } from './workers/opt-out-sync.worker';
import { CloudApiClient } from './modules/meta/cloud-api.client';
import { StorageService } from './modules/media/storage.service';

const log = (msg: string, extra?: unknown) =>
  console.log(`[worker] ${msg}`, extra ?? '');

// Anti-ban: cada child é enfileirado com delay escalonado (em vez de sleep dentro do job).
// Envio em grupo: 60-120s entre um grupo e o próximo (era 15-30s; 16/12/2026 o 1258 caiu
// depois de 268 envios com mediana de 20s entre eles). Ajustável por env sem mexer em código.
// Rename/descrição/foto (group update) mantém 15-30s.
const envMs = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};
const SEND_DELAY_MIN_MS = envMs('SEND_DELAY_MIN_MS', 60_000);
const SEND_DELAY_MAX_MS = Math.max(SEND_DELAY_MIN_MS, envMs('SEND_DELAY_MAX_MS', 120_000));
const UPDATE_DELAY_MIN_MS = envMs('UPDATE_DELAY_MIN_MS', 15_000);
const UPDATE_DELAY_MAX_MS = Math.max(UPDATE_DELAY_MIN_MS, envMs('UPDATE_DELAY_MAX_MS', 30_000));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const randomBetween = (min: number, max: number) => min + Math.floor(Math.random() * (max - min + 1));
const randomDelay = () => randomBetween(SEND_DELAY_MIN_MS, SEND_DELAY_MAX_MS);
const randomUpdateDelay = () => randomBetween(UPDATE_DELAY_MIN_MS, UPDATE_DELAY_MAX_MS);

// Cursor global do rodízio: segue girando entre disparos (não volta ao pool[0] a cada
// schedule), senão 3 schedules no mesmo minuto mandariam o 1º grupo pelo mesmo número.
let roundRobinCursor = 0;

const connection = new IORedis({
  host: process.env.REDIS_HOST ?? 'localhost',
  port: Number(process.env.REDIS_PORT ?? 6379),
  password: process.env.REDIS_PASSWORD || undefined,
  maxRetriesPerRequest: null,
});

const prisma = new PrismaClient();
const zappfy = new ZappfyClient();
const storage = new StorageService();
const flowProducer = new FlowProducer({ connection });

const minio = new MinioClient({
  endPoint: process.env.MINIO_ENDPOINT ?? 'localhost',
  port: Number(process.env.MINIO_PORT ?? 9000),
  useSSL: process.env.MINIO_USE_SSL === 'true',
  accessKey: process.env.MINIO_ACCESS_KEY ?? 'zappfy',
  secretKey: process.env.MINIO_SECRET_KEY ?? 'zappfy123',
});
const BUCKET = process.env.MINIO_BUCKET ?? 'zappfy-disparos';

async function objectAsDataUri(key: string, mime: string): Promise<string> {
  const stream = await minio.getObject(BUCKET, key);
  const chunks: Buffer[] = [];
  for await (const c of stream as AsyncIterable<Buffer>) chunks.push(c);
  const b64 = Buffer.concat(chunks).toString('base64');
  return `data:${mime};base64,${b64}`;
}

const PUBLIC_API_URL = process.env.PUBLIC_API_URL?.replace(/\/$/, '');

/**
 * Monta a URL pública assinada da mídia (endpoint /media/raw/:id) pro campo
 * `file` do /send/media da Uazapi.
 *
 * Por que não data URI: confirmado empiricamente (2026-08) que a Uazapi
 * rejeita vídeo MP4 em base64 inline ("invalid video format"), mesmo sendo
 * um MP4 válido. URL pública funciona — a Uazapi baixa o arquivo ela mesma.
 */
function buildPublicMediaUrl(mediaId: string): string {
  if (!PUBLIC_API_URL) {
    throw new Error(
      'PUBLIC_API_URL não configurada — necessária para enviar mídia de campanha (a Uazapi busca o arquivo por URL pública)',
    );
  }
  return `${PUBLIC_API_URL}${storage.buildSignedRawUrl(mediaId, 'raw')}`;
}

/**
 * Retorna os remoteIds dos grupos que estão recebendo tráfego dos shortlinks
 * do tenant AGORA — o primeiro item ACTIVE de cada shortlink (ordenado por
 * `order asc`), que é onde o resolver manda o próximo clique cair.
 *
 * O orchestrator usa essa lista pra REORDENAR os targets do disparo, colocando
 * esses grupos no início da fila. Motivo: pessoas que clicaram no shortlink
 * agora estão chegando nesses grupos — a mensagem (especialmente "AO VIVO"
 * às 20h) precisa chegar nelas ANTES de chegar nos grupos vazios, pra não
 * perderem o início da live por causa do anti-ban delay incremental.
 *
 * Falha silenciosa: se algo der errado consultando, retorna `[]` e o disparo
 * segue a ordem original do schedule. Nunca bloqueia o send.
 */
async function getShortlinkPriorityRemoteIds(tenantId: string): Promise<string[]> {
  try {
    const shortlinks = await prisma.groupShortlink.findMany({
      where: { tenantId, active: true },
      select: {
        items: {
          where: { status: 'ACTIVE' },
          orderBy: { order: 'asc' },
          take: 1,
          select: { group: { select: { remoteId: true } } },
        },
      },
    });
    const ids: string[] = [];
    for (const sl of shortlinks) {
      if (sl.items.length) ids.push(sl.items[0].group.remoteId);
    }
    return ids;
  } catch (err) {
    log(`getShortlinkPriorityRemoteIds failed: ${(err as Error).message}`);
    return [];
  }
}

/**
 * ORCHESTRATOR — disparado no horário do schedule pelo BullMQ.
 *
 * Responsabilidades:
 * 1. Carrega o schedule e expande os targets (groupRemoteIds + groupListIds)
 * 2. Cria um flow: 1 parent (FINALIZE) + N children (SINGLE)
 * 3. Children rodam isolados, com delay escalonado (anti-ban natural via BullMQ)
 * 4. Quando todos os children terminam, o parent FINALIZE marca o schedule como COMPLETED
 *
 * Esse handler é sub-segundo (apenas enfileira), sem risco de stall.
 */
const sendOrchestratorWorker = new Worker<SendMessageJobData>(
  QUEUE_SEND_MESSAGE,
  async (job) => {
    const { scheduleId, tenantId } = job.data;
    log(`orchestrator processing ${job.id} for schedule ${scheduleId}`);

    const sched = await prisma.schedule.findFirst({
      where: { id: scheduleId, tenantId },
      select: {
        id: true,
        type: true,
        status: true,
        groupRemoteIds: true,
        groupListIds: true,
        shortlinkRotationEnabled: true,
        shortlinkSlugs: true,
        shortlinkPrevCount: true,
      },
    });
    if (!sched) {
      log(`schedule ${scheduleId} not found, skipping`);
      return;
    }
    if (sched.status !== 'ACTIVE') {
      log(`schedule ${scheduleId} not ACTIVE (${sched.status}), skipping`);
      return;
    }

    // Expande listas → remoteIds e dedupe
    const targetSet = new Set<string>(sched.groupRemoteIds);
    if (sched.groupListIds.length) {
      const memberships = await prisma.groupListMembership.findMany({
        where: { groupListId: { in: sched.groupListIds } },
        include: { group: true },
      });
      for (const m of memberships) {
        if (m.group.tenantId === tenantId) targetSet.add(m.group.remoteId);
      }
    }

    // Rotação dinâmica via shortlinks ativos (ativo + N anteriores). Quando
    // sched.shortlinkRotationEnabled=true e tem slugs configurados, resolve no
    // momento do disparo pra evitar lista grande de grupos antigos com leads
    // frios. Comportamento: pra cada slug, pega o item ACTIVE atual + os
    // shortlinkPrevCount items anteriores (status=FULL, order desc).
    if (sched.shortlinkRotationEnabled && sched.shortlinkSlugs.length) {
      const resolved = await resolveShortlinkRotation(
        prisma, tenantId, sched.shortlinkSlugs, sched.shortlinkPrevCount ?? 2, log, `schedule ${scheduleId}`,
      );
      for (const r of resolved) targetSet.add(r.remoteId);
    }
    const rawTargets = Array.from(targetSet);
    if (rawTargets.length === 0) {
      log(`schedule ${scheduleId} has no targets, marking COMPLETED`);
      if (sched.type === 'ONCE') {
        await prisma.schedule.update({
          where: { id: scheduleId },
          data: { status: 'COMPLETED' },
        });
      }
      return;
    }

    // Prioriza grupos que estão recebendo tráfego dos shortlinks do tenant (primeiro
    // ACTIVE item de cada shortlink ativo). Esses grupos têm gente nova entrando
    // agora — precisam receber a mensagem ANTES dos outros pra não ver delay.
    // Os demais grupos do schedule mantêm a ordem original depois.
    const priorityRemoteIds = await getShortlinkPriorityRemoteIds(tenantId);
    const targetsLookup = new Set(rawTargets);
    const priorityInTargets = priorityRemoteIds.filter((id) => targetsLookup.has(id));
    const prioritySet = new Set(priorityInTargets);
    const targets = [
      ...priorityInTargets,
      ...rawTargets.filter((id) => !prioritySet.has(id)),
    ];
    if (priorityInTargets.length) {
      log(
        `orchestrator priorizou ${priorityInTargets.length} grupos do shortlink no schedule ${scheduleId}: ${priorityInTargets.join(', ')}`,
      );
    }

    // Anti-ban: delay escalonado entre children (SEND_DELAY_MIN_MS-SEND_DELAY_MAX_MS entre cada)
    let cumulativeDelay = 0;
    const runId = `${scheduleId}-${Date.now()}`;

    // Round-robin de instância por grupo: grupo[0]→pool[0], grupo[1]→pool[1], ...
    // Sem isso, todo grupo tentava a MESMA ordem de pool (a instância mais
    // saudável primeiro), e o tráfego real convergia quase todo pra 1 número só.
    // O pool inteiro continua como fallback em getOrderedPool se a atribuída falhar.
    const instancePool = await getOrderedPool(prisma, tenantId);
    const rrStart = roundRobinCursor;
    roundRobinCursor += targets.length;
    const assignedInstanceFor = (idx: number): string | undefined =>
      instancePool.length ? instancePool[(rrStart + idx) % instancePool.length].instanceName : undefined;

    await flowProducer.add({
      name: `finalize-${runId}`,
      queueName: QUEUE_SEND_MESSAGE_FINALIZE,
      data: {
        scheduleId,
        tenantId,
        type: sched.type,
        expectedCount: targets.length,
      } satisfies SendMessageFinalizeJobData,
      opts: {
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 100 },
      },
      children: targets.map((groupRemoteId, idx) => {
        if (idx > 0) cumulativeDelay += randomDelay();
        return {
          name: `single-${runId}-${idx}`,
          queueName: QUEUE_SEND_MESSAGE_SINGLE,
          data: {
            scheduleId,
            tenantId,
            groupRemoteId,
            assignedInstanceName: assignedInstanceFor(idx),
          } satisfies SendMessageSingleJobData,
          opts: {
            delay: cumulativeDelay,
            attempts: 2,
            backoff: { type: 'exponential', delay: 5_000 },
            // Child failed NÃO bloqueia o parent finalize. Sem isso, qualquer
            // falha deixaria o schedule preso ACTIVE pra sempre.
            ignoreDependencyOnFailure: true,
            removeOnComplete: { count: 100 },
            removeOnFail: { count: 100 },
          },
        };
      }),
    });
    log(
      `orchestrator round-robin: pool=[${instancePool.map((p) => p.instanceName).join(', ')}] para ${targets.length} grupos`,
    );

    log(
      `orchestrator enqueued ${targets.length} children for schedule ${scheduleId}, last delay=${cumulativeDelay}ms`,
    );
  },
  {
    connection,
    concurrency: 4,
    lockDuration: 60_000,
  },
);

type MessageWithMedias = {
  text: string | null;
  mentionAll: boolean;
  pollChoices: string[];
  pollSelectableCount: number | null;
  medias: Array<{ kind: string; media: { id: string; s3Key: string; mime: string } }>;
};

async function sendMessageToGroup(
  token: string,
  groupRemoteId: string,
  message: MessageWithMedias,
): Promise<void> {
  const mentions = message.mentionAll ? 'all' : undefined;
  if (message.pollChoices.length > 0) {
    await zappfy.sendPoll(token, {
      number: groupRemoteId,
      text: message.text ?? '',
      choices: message.pollChoices,
      selectableCount: message.pollSelectableCount ?? 1,
    });
  } else if (message.medias.length === 0 && message.text) {
    await zappfy.sendText(token, { number: groupRemoteId, text: message.text, mentions });
  } else {
    const kindToType: Record<string, 'image' | 'video' | 'audio' | 'ptt' | 'document'> = {
      IMAGE: 'image', VIDEO: 'video', AUDIO: 'audio', PTT: 'ptt', DOCUMENT: 'document',
    };
    for (let i = 0; i < message.medias.length; i++) {
      const mm = message.medias[i];
      const fileUrl = buildPublicMediaUrl(mm.media.id);
      const explicitType = mm.kind === 'AUTO' ? undefined : kindToType[mm.kind];
      await zappfy.sendMedia(token, {
        number: groupRemoteId,
        file: fileUrl,
        mime: mm.media.mime,
        type: explicitType,
        caption: i === 0 ? (message.text ?? undefined) : undefined,
        mentions: i === 0 ? mentions : undefined,
      });
    }
  }
}

/**
 * SINGLE SEND — processa 1 grupo por vez com failover automatico entre instancias.
 * Tenta a instancia primaria do schedule, depois as demais do pool do tenant.
 */
const sendSingleWorker = new Worker<SendMessageSingleJobData>(
  QUEUE_SEND_MESSAGE_SINGLE,
  async (job) => {
    const { scheduleId, tenantId, groupRemoteId, assignedInstanceName } = job.data;

    const sched = await prisma.schedule.findFirst({
      where: { id: scheduleId, tenantId },
      include: {
        message: {
          include: { medias: { include: { media: true }, orderBy: { order: 'asc' } } },
        },
      },
    });
    if (!sched) {
      log(`single: schedule ${scheduleId} gone, skipping ${groupRemoteId}`);
      return;
    }
    if (sched.status !== 'ACTIVE') {
      log(`single: schedule ${scheduleId} not ACTIVE (${sched.status}), skipping ${groupRemoteId}`);
      return;
    }

    const message = sched.message;
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    const failureWebhookUrl = tenant?.failureWebhookUrl;

    // Round-robin: usa a instância atribuída pelo orchestrator (grupo idx % pool)
    // como primária. Sem assignedInstanceName (jobs antigos na fila, ou schedule
    // legado), cai pro comportamento anterior (sched.instanceName).
    const pool = await getOrderedPool(prisma, tenantId, assignedInstanceName ?? sched.instanceName);

    if (pool.length > 0) {
      const errors: string[] = [];
      for (const inst of pool) {
        try {
          const token = decryptToken(inst.instanceTokenEnc);
          await sendMessageToGroup(token, groupRemoteId, message);
          await recordInstanceSuccess(prisma, inst.id);
          await prisma.execution.create({
            data: { tenantId, scheduleId, status: 'SUCCESS', groupRemoteId, instanceName: inst.instanceName },
          });
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${inst.instanceName}: ${msg}`);
          log(`failover: ${inst.instanceName} falhou para ${groupRemoteId}, tentando proxima`);
          await recordInstanceFailure(prisma, inst.id);
        }
      }
      const errorMsg = `Todas as ${pool.length} instancias falharam: ${errors.join(' | ')}`;
      log(`single failed ${scheduleId} -> ${groupRemoteId}: ${errorMsg}`);
      await prisma.execution.create({
        data: { tenantId, scheduleId, status: 'FAILED', groupRemoteId, errorMessage: errorMsg },
      });
      if (failureWebhookUrl) {
        await notifyFailure(failureWebhookUrl, {
          scheduleId, groupRemoteId, error: errorMsg, ranAt: new Date().toISOString(),
        });
      }
      return;
    }

    // Fallback legacy: sem pool, usa token do schedule
    try {
      const token = decryptToken(sched.instanceTokenEnc);
      await sendMessageToGroup(token, groupRemoteId, message);
      await prisma.execution.create({
        data: { tenantId, scheduleId, status: 'SUCCESS', groupRemoteId, instanceName: sched.instanceName },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`single failed ${scheduleId} -> ${groupRemoteId}: ${msg}`);
      const isLastAttempt = (job.attemptsMade ?? 0) + 1 >= (job.opts.attempts ?? 1);
      if (isLastAttempt) {
        await prisma.execution.create({
          data: { tenantId, scheduleId, status: 'FAILED', groupRemoteId, errorMessage: msg, instanceName: sched.instanceName },
        });
        if (failureWebhookUrl) {
          await notifyFailure(failureWebhookUrl, {
            scheduleId, groupRemoteId, error: msg, ranAt: new Date().toISOString(),
          });
        }
      }
      throw err;
    }
  },
  {
    connection,
    concurrency: 1,
    lockDuration: 60_000,
  },
);

/**
 * FINALIZE — só roda depois que TODOS os children completaram (graças ao FlowProducer).
 * Marca o schedule como COMPLETED se for ONCE.
 */
const sendFinalizeWorker = new Worker<SendMessageFinalizeJobData>(
  QUEUE_SEND_MESSAGE_FINALIZE,
  async (job) => {
    const { scheduleId, type, expectedCount } = job.data;
    log(`finalize for schedule ${scheduleId} (${expectedCount} children)`);
    if (type === 'ONCE') {
      await prisma.schedule.update({
        where: { id: scheduleId },
        data: { status: 'COMPLETED' },
      });
    }
  },
  {
    connection,
    concurrency: 4,
    lockDuration: 60_000,
  },
);

async function applyGroupUpdate(
  token: string,
  sched: { groupRemoteId: string; target: string; newName: string | null; newDescription: string | null; newPictureMediaId: string | null },
  tenantId: string,
): Promise<void> {
  if (sched.target === 'NAME' && sched.newName) {
    await zappfy.updateGroupName(token, sched.groupRemoteId, sched.newName);
  } else if (sched.target === 'DESCRIPTION' && sched.newDescription !== null) {
    await zappfy.updateGroupDescription(token, sched.groupRemoteId, sched.newDescription ?? '');
  } else if (sched.target === 'PICTURE' && sched.newPictureMediaId) {
    const media = await prisma.mediaAsset.findFirst({
      where: { id: sched.newPictureMediaId, tenantId },
    });
    if (!media) throw new Error('Picture media not found');
    const dataUri = await objectAsDataUri(media.s3Key, media.mime);
    await zappfy.updateGroupPicture(token, sched.groupRemoteId, dataUri);
  }
}

/** Número do grupo ("#214") tirado do nome atual — alimenta o placeholder {N}. */
const groupNumberFromName = (name: string | null): string | null => name?.match(/#\d+/)?.[0] ?? null;

/**
 * Rename por shortlink: resolve a MESMA janela do disparo (ativo + N anteriores)
 * no momento da execução e aplica em cada grupo, trocando {N} pelo número dele.
 * Grupo que entra no disparo entra no rename sem cadastro manual.
 */
async function runRotationGroupUpdate(
  sched: GroupUpdateSchedule,
  tenantId: string,
): Promise<void> {
  const groupUpdateScheduleId = sched.id;
  const groups = await resolveShortlinkRotation(
    prisma, tenantId, sched.shortlinkSlugs, sched.shortlinkPrevCount ?? 2, log, `group update ${groupUpdateScheduleId}`,
  );
  const seen = new Set<string>();
  const targets = groups.filter((g) => !seen.has(g.remoteId) && seen.add(g.remoteId));
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  const pool = await getOrderedPool(prisma, tenantId, sched.instanceName);

  for (const [idx, g] of targets.entries()) {
    let newName = sched.newName;
    if (sched.target === 'NAME' && newName?.includes('{N}')) {
      const num = groupNumberFromName(g.name);
      if (!num) {
        const msg = `Grupo sem "#N" no nome (${g.name ?? 'sem nome'}), placeholder {N} não resolvido`;
        log(`rotation update ${groupUpdateScheduleId}: ${msg} (${g.remoteId}), pulando`);
        await prisma.execution.create({
          data: { tenantId, groupUpdateScheduleId, status: 'FAILED', groupRemoteId: g.remoteId, errorMessage: msg },
        });
        continue;
      }
      newName = newName.split('{N}').join(num);
    }

    // Primeiro grupo sai na hora (ativo do shortlink = quem está recebendo gente agora)
    if (idx > 0) await sleep(randomUpdateDelay());

    const item = { ...sched, groupRemoteId: g.remoteId, newName };
    const candidates = pool.length
      ? pool.map((inst) => ({ instanceName: inst.instanceName, tokenEnc: inst.instanceTokenEnc, poolId: inst.id as string | null }))
      : [{ instanceName: sched.instanceName, tokenEnc: sched.instanceTokenEnc, poolId: null }];
    const errors: string[] = [];
    let ok = false;
    for (const c of candidates) {
      try {
        await applyGroupUpdate(decryptToken(c.tokenEnc), item, tenantId);
        if (c.poolId) await recordInstanceSuccess(prisma, c.poolId);
        await prisma.execution.create({
          data: { tenantId, groupUpdateScheduleId, status: 'SUCCESS', groupRemoteId: g.remoteId, instanceName: c.instanceName },
        });
        ok = true;
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${c.instanceName}: ${msg}`);
        log(`failover rotation update: ${c.instanceName} falhou para ${g.remoteId}, tentando proxima`);
        if (c.poolId) await recordInstanceFailure(prisma, c.poolId);
      }
    }
    if (!ok) {
      const errorMsg = `Todas as ${candidates.length} instancias falharam: ${errors.join(' | ')}`;
      await prisma.execution.create({
        data: { tenantId, groupUpdateScheduleId, status: 'FAILED', groupRemoteId: g.remoteId, errorMessage: errorMsg },
      });
      if (tenant?.failureWebhookUrl) {
        await notifyFailure(tenant.failureWebhookUrl, {
          groupUpdateScheduleId, groupRemoteId: g.remoteId, error: errorMsg, ranAt: new Date().toISOString(),
        });
      }
    }
  }
}

const updateWorker = new Worker<UpdateGroupJobData>(
  QUEUE_UPDATE_GROUP,
  async (job) => {
    const { groupUpdateScheduleId, tenantId } = job.data;
    log(`processing group update ${job.id}`);
    const sched = await prisma.groupUpdateSchedule.findFirst({
      where: { id: groupUpdateScheduleId, tenantId },
    });
    if (!sched || sched.status !== 'ACTIVE') return;

    if (sched.shortlinkSlugs.length) {
      await runRotationGroupUpdate(sched, tenantId);
      if (sched.type === 'ONCE') {
        await prisma.groupUpdateSchedule.update({ where: { id: groupUpdateScheduleId }, data: { status: 'COMPLETED' } });
      }
      return;
    }

    const wait = randomUpdateDelay();
    log(`anti-ban delay ${wait}ms before group update ${sched.groupRemoteId}`);
    await sleep(wait);

    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    const pool = await getOrderedPool(prisma, tenantId, sched.instanceName);

    if (pool.length > 0) {
      const errors: string[] = [];
      for (const inst of pool) {
        try {
          const token = decryptToken(inst.instanceTokenEnc);
          await applyGroupUpdate(token, sched, tenantId);
          await recordInstanceSuccess(prisma, inst.id);
          await prisma.execution.create({
            data: { tenantId, groupUpdateScheduleId, status: 'SUCCESS', groupRemoteId: sched.groupRemoteId, instanceName: inst.instanceName },
          });
          if (sched.type === 'ONCE') {
            await prisma.groupUpdateSchedule.update({ where: { id: groupUpdateScheduleId }, data: { status: 'COMPLETED' } });
          }
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${inst.instanceName}: ${msg}`);
          log(`failover update: ${inst.instanceName} falhou para ${sched.groupRemoteId}, tentando proxima`);
          await recordInstanceFailure(prisma, inst.id);
        }
      }
      const errorMsg = `Todas as ${pool.length} instancias falharam: ${errors.join(' | ')}`;
      await prisma.execution.create({
        data: { tenantId, groupUpdateScheduleId, status: 'FAILED', groupRemoteId: sched.groupRemoteId, errorMessage: errorMsg },
      });
      if (tenant?.failureWebhookUrl) {
        await notifyFailure(tenant.failureWebhookUrl, {
          groupUpdateScheduleId, groupRemoteId: sched.groupRemoteId, error: errorMsg, ranAt: new Date().toISOString(),
        });
      }
    } else {
      // Fallback legacy
      const token = decryptToken(sched.instanceTokenEnc);
      try {
        await applyGroupUpdate(token, sched, tenantId);
        await prisma.execution.create({
          data: { tenantId, groupUpdateScheduleId, status: 'SUCCESS', groupRemoteId: sched.groupRemoteId, instanceName: sched.instanceName },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await prisma.execution.create({
          data: { tenantId, groupUpdateScheduleId, status: 'FAILED', groupRemoteId: sched.groupRemoteId, errorMessage: msg, instanceName: sched.instanceName },
        });
        if (tenant?.failureWebhookUrl) {
          await notifyFailure(tenant.failureWebhookUrl, {
            groupUpdateScheduleId, groupRemoteId: sched.groupRemoteId, error: msg, ranAt: new Date().toISOString(),
          });
        }
      }
    }

    if (sched.type === 'ONCE') {
      await prisma.groupUpdateSchedule.update({
        where: { id: groupUpdateScheduleId },
        data: { status: 'COMPLETED' },
      });
    }
  },
  { connection, concurrency: 1, lockDuration: 60_000 },
);

sendOrchestratorWorker.on('failed', (job, err) =>
  log(`orchestrator failed ${job?.id}: ${err.message}`),
);
sendSingleWorker.on('failed', (job, err) =>
  log(`single failed ${job?.id} (attempt ${job?.attemptsMade}): ${err.message}`),
);
sendFinalizeWorker.on('failed', (job, err) =>
  log(`finalize failed ${job?.id}: ${err.message}`),
);
updateWorker.on('failed', (job, err) => log(`update job failed ${job?.id}: ${err.message}`));

// Sync de contatos — fonte configurada POR TENANT (Tenant.contactSourceDbUrlEnc);
// o sweep é no-op barato quando nenhum tenant tem fonte configurada.
const contactSyncWorker = createContactSyncWorker({ connection, prisma });
registerContactSyncRepeatables(connection).catch((err) =>
  log(`failed to register contact-sync repeatables: ${(err as Error).message}`),
);

// Campanhas 1:1 via Cloud API oficial
const campaignWorkers = createCampaignWorkers({
  connection,
  prisma,
  cloudApi: new CloudApiClient(),
  buildMediaUrl: buildPublicMediaUrl,
});

// Fluxos nativos (substituem a esteira n8n): agendador + runner
// Buffer proativo de grupos dos shortlinks (< 2 futuros -> cria 3)
const groupBufferWorker = createGroupBufferWorker({ connection, prisma });
registerGroupBufferRepeatables(connection).catch((err) =>
  log(`failed to register group-buffer repeatables: ${(err as Error).message}`),
);

// Opt-out ("Não quero mais receber") lido do inbox Chat BullQ a cada 5 min
const optOutSyncWorker = createOptOutSyncWorker({ connection, prisma });
registerOptOutSyncRepeatables(connection).catch((err) =>
  log(`failed to register opt-out-sync repeatables: ${(err as Error).message}`),
);

const flowWorkers = createFlowWorkers({ connection, prisma });
registerFlowScheduler(connection).catch((err) =>
  log(`failed to register flow scheduler: ${(err as Error).message}`),
);

log('worker started, waiting for jobs');

const shutdown = async () => {
  log('shutting down');
  await sendOrchestratorWorker.close();
  await sendSingleWorker.close();
  await sendFinalizeWorker.close();
  await updateWorker.close();
  await contactSyncWorker.close();
  await groupBufferWorker.close();
  await optOutSyncWorker.close();
  for (const w of campaignWorkers) await w.close();
  for (const w of flowWorkers) await w.close();
  await flowProducer.close();
  await connection.quit();
  await prisma.$disconnect();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
