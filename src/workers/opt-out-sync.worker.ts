import { Queue, Worker } from 'bullmq';
import type IORedis from 'ioredis';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { OptOutSyncJobData, QUEUE_OPT_OUT_SYNC } from '../queue/queue.constants';
import { decryptToken } from '../common/crypto.util';
import { OPT_OUT_TEXT_REGEX, optOutPhone } from '../common/opt-out.util';

const log = (msg: string) => console.log(`[worker:opt-out-sync] ${msg}`);

// Relê com folga a partir do último opt-out conhecido (mensagem que chega
// atrasada no inbox, relógio diferente entre bancos). Upsert é idempotente.
const OVERLAP_MS = 24 * 60 * 60_000;

/**
 * Sincroniza os pedidos de "não quero mais receber" do inbox (Chat BullQ, o
 * mesmo banco de Tenant.chatRegisterDbUrlEnc) para PhoneOptOut. As respostas
 * aos templates vão para o Chat BullQ (webhook da Meta aponta para lá), então
 * é de lá que vem o opt-out. Só lê: nenhuma escrita no Chat BullQ.
 */
export function createOptOutSyncWorker(deps: { connection: IORedis; prisma: PrismaClient }): Worker<OptOutSyncJobData> {
  const { connection, prisma } = deps;

  const worker = new Worker<OptOutSyncJobData>(
    QUEUE_OPT_OUT_SYNC,
    async (job) => {
      const tenants = await prisma.tenant.findMany({
        where: {
          chatRegisterDbUrlEnc: { not: null },
          ...(job.data.tenantId ? { id: job.data.tenantId } : {}),
        },
        select: { id: true, slug: true, chatRegisterDbUrlEnc: true },
      });

      for (const tenant of tenants) {
        const instances = await prisma.instance.findMany({
          where: { tenantId: tenant.id, provider: 'CLOUD_API', phoneNumberId: { not: null } },
          select: { phoneNumberId: true },
        });
        const phoneNumberIds = instances.map((i) => i.phoneNumberId!).filter(Boolean);
        if (phoneNumberIds.length === 0) continue;

        const last = await prisma.phoneOptOut.findFirst({
          where: { tenantId: tenant.id, source: 'chat-bullq' },
          orderBy: { optedOutAt: 'desc' },
          select: { optedOutAt: true },
        });
        const since = last ? new Date(last.optedOutAt.getTime() - OVERLAP_MS) : new Date(0);

        const pool = new Pool({
          connectionString: decryptToken(tenant.chatRegisterDbUrlEnc!),
          max: 1,
          idleTimeoutMillis: 10_000,
          statement_timeout: 120_000,
        });
        let rows: Array<{ external_id: string; texto: string; at: Date }>;
        try {
          const res = await pool.query(
            `select cc.external_id, left(coalesce(m.content->>'text',''), 200) texto, min(m.created_at) at
               from messages m
               join conversations v on v.id = m.conversation_id
               join channels ch on ch.id = v.channel_id
               join contact_channels cc on cc.contact_id = v.contact_id and cc.channel_id = v.channel_id
              where ch.type = 'WHATSAPP_OFFICIAL'
                and ch.config::jsonb->>'phoneNumberId' = any($1)
                and m.direction = 'INBOUND'
                and m.created_at >= $2
                and cc.external_id is not null
                and lower(coalesce(m.content->>'text','')) ~ $3
              group by 1, 2`,
            [phoneNumberIds, since, OPT_OUT_TEXT_REGEX],
          );
          rows = res.rows;
        } finally {
          await pool.end().catch(() => undefined);
        }

        // 1 linha por telefone: o pedido mais antigo da janela
        const byPhone = new Map<string, { reason: string; at: Date }>();
        for (const r of rows) {
          const phone = optOutPhone(r.external_id);
          if (!phone) continue;
          const prev = byPhone.get(phone);
          if (!prev || r.at < prev.at) byPhone.set(phone, { reason: r.texto, at: r.at });
        }
        if (byPhone.size === 0) continue;

        const data = Array.from(byPhone.entries()).map(([phone, v]) => ({
          tenantId: tenant.id,
          phone,
          source: 'chat-bullq',
          reason: v.reason,
          optedOutAt: v.at,
        }));
        let created = 0;
        for (let i = 0; i < data.length; i += 1000) {
          const r = await prisma.phoneOptOut.createMany({ data: data.slice(i, i + 1000), skipDuplicates: true });
          created += r.count;
        }
        if (created > 0) log(`${tenant.slug}: +${created} opt-outs (lidos ${byPhone.size} desde ${since.toISOString()})`);
      }
    },
    { connection, concurrency: 1, lockDuration: 5 * 60_000 },
  );

  worker.on('failed', (job, err) => log(`sync failed ${job?.id}: ${err.message}`));
  return worker;
}

/** Repeatable a cada 5 min + uma rodada já no boot (idempotente). */
export async function registerOptOutSyncRepeatables(connection: IORedis): Promise<void> {
  const queue = new Queue<OptOutSyncJobData>(QUEUE_OPT_OUT_SYNC, { connection });
  await queue.add(
    'sweep',
    {},
    {
      repeat: { every: 5 * 60_000 },
      jobId: 'opt-out-sync-sweep',
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 10 },
    },
  );
  await queue.add('boot', {}, { removeOnComplete: { count: 10 }, removeOnFail: { count: 10 } });
  await queue.close();
  log('opt-out-sync registrado (a cada 5 min)');
}
