import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { decryptToken } from '../../common/crypto.util';
import { requireTenantId } from '../../common/tenant-context';
import { PrismaService } from '../../prisma/prisma.service';
import { occurrencesInRange } from '../schedules/cron.util';
import { splitBuffer } from '../shortlinks/buffer.util';
import { ZappfyClient, ZappfyGroupRoster } from '../zappfy/zappfy.client';

const TZ = 'America/Sao_Paulo';
const CACHE_TTL_MS = 5 * 60_000;
// Menor que o TimeoutInterceptor (20s): devolve o que já tem e o resto segue pro cache.
const COVERAGE_DEADLINE_MS = 14_000;
const MAX_PARALLEL_WHATSAPP_CALLS = 4;
// Fila de 10 grupos leva até ~20 min (60-120s entre grupos). Antes disso é "em andamento".
const DISPATCH_WINDOW_MS = 30 * 60_000;
const MIN_ADMIN_CHIPS = 2;

type LinkWithItems = Prisma.GroupShortlinkGetPayload<{ include: { items: { include: { group: true } } } }>;
type LinkItem = LinkWithItems['items'][number];
type Role = 'current' | 'future' | 'previous';

interface Chip {
  id: string;
  label: string;
  instanceName: string;
  token: string;
  active: boolean;
  phone: string | null;
  /** null = a consulta falhou, não dá pra afirmar nada. */
  connected: boolean | null;
}

interface CacheEntry<T> {
  at: number;
  promise: Promise<T>;
  value?: T;
  error?: boolean;
}

@Injectable()
export class MonitoringService {
  private readonly cache = new Map<string, CacheEntry<unknown>>();
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    private prisma: PrismaService,
    private zappfy: ZappfyClient,
  ) {}

  async links() {
    const { links, prevCountBySlug } = await this.load();
    const currentOf = (l: LinkWithItems) => splitBuffer(l.items).current?.groupId;
    return {
      generatedAt: new Date().toISOString(),
      links: links
        .filter((l) => prevCountBySlug.has(l.slug))
        .map((l) => {
          const window = this.window(l, prevCountBySlug.get(l.slug)!);
          const pick = (role: Role) => window.filter((w) => w.role === role).map((w) => this.groupView(w.item));
          const current = pick('current')[0] ?? null;
          const future = pick('future');
          const alerts: string[] = [];
          if (!l.active) alerts.push('Link desativado: ninguém consegue entrar por ele');
          if (!current) alerts.push('Sem grupo atual: o link não leva a lugar nenhum e nenhum grupo recebe disparo');
          else if (!current.inviteUrl) alerts.push('Grupo atual sem convite');
          if (future.length === 0) alerts.push('Sem grupo futuro: se o atual lotar ou cair, não há substituto');
          return {
            slug: l.slug,
            path: `/g/${l.slug}`,
            hardCap: l.hardCap,
            autoCreate: l.autoCreate,
            previousThatReceive: prevCountBySlug.get(l.slug)!,
            aliases: links
              .filter((o) => o.id !== l.id && o.active && current && currentOf(o) === currentOf(l))
              .map((o) => o.slug),
            current,
            future,
            previous: pick('previous'),
            alerts,
          };
        }),
    };
  }

  async chips() {
    const chips = await this.loadChips();
    const inPool = chips.filter((c) => c.active);
    const connected = inPool.filter((c) => c.connected);
    const alerts: string[] = [];
    for (const c of inPool) {
      if (c.connected === false) alerts.push(`${c.label}: ativo no painel, mas desconectado`);
      if (c.connected === null) alerts.push(`${c.label}: não foi possível testar a conexão`);
    }
    if (connected.length < MIN_ADMIN_CHIPS) alerts.push(`Só ${connected.length} chip(s) conectado(s) no rodízio`);
    return {
      generatedAt: new Date().toISOString(),
      connectedInPool: connected.length,
      chips: chips.map(({ id, label, phone, active, connected: ok }) => ({ id, label, phone, active, connected: ok })),
      alerts,
    };
  }

  async coverage(slug: string) {
    const { link, prevCount } = await this.findLink(slug);
    const tenantId = requireTenantId();
    const pool = (await this.loadChips()).filter((c) => c.active);
    const usable = pool.filter((c) => c.connected);
    const window = this.window(link, prevCount);

    // Convite só do atual e do próximo: são os que recebem gente.
    const inviteItems = [
      window.find((w) => w.role === 'current'),
      window.find((w) => w.role === 'future'),
    ].flatMap((w) => (w?.item.currentInviteUrl ? [w.item] : []));

    const rosters = new Map(
      window.map(({ item }) => {
        const jid = item.group.remoteId;
        return [item.id, this.cached(`${tenantId}:roster:${jid}`, () => this.fetchRoster(usable, jid))];
      }),
    );
    const invites = new Map(
      inviteItems.map((item) => {
        const url = item.currentInviteUrl!;
        return [
          item.id,
          this.cached(`${tenantId}:invite:${url}`, () =>
            this.firstThatAnswers(usable, (token) => this.zappfy.getInviteTarget(token, url)),
          ),
        ];
      }),
    );

    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...rosters.values(), ...invites.values()].map((e) => e.promise)),
      new Promise((resolve) => (timer = setTimeout(resolve, COVERAGE_DEADLINE_MS))),
    ]);
    clearTimeout(timer);

    const alerts: string[] = [];
    let complete = true;
    const groups = window.map(({ item, role }) => {
      const entry = rosters.get(item.id)!;
      const roster = entry.value;
      const invite = invites.get(item.id);
      const pending = (e?: CacheEntry<unknown>) => Boolean(e && e.value === undefined && !e.error);
      if (pending(entry) || pending(invite)) complete = false;

      // undefined = não testado ou sem resposta; null = convite revogado
      const inviteOk = invite?.value === undefined ? null : invite.value === item.group.remoteId;
      const name = roster?.name || item.group.name;
      const label = `${ROLE_LABEL[role]} "${name}"`;
      if (inviteOk === false) alerts.push(`${label}: convite quebrado, quem clica no link não entra`);

      const base = {
        role,
        remoteId: item.group.remoteId,
        panelName: item.group.name,
        inviteOk,
      };
      if (!roster) {
        if (entry.error) alerts.push(`${label}: nenhum chip conectado conseguiu consultar o grupo`);
        return {
          ...base,
          checked: false,
          whatsappName: null,
          participants: null,
          onlyAdminsSend: null,
          suspended: null,
          connectedAdmins: null,
          chips: [],
        };
      }

      const chips = pool.map((c) => ({
        label: c.label,
        phone: c.phone,
        connected: c.connected,
        // Sem telefone conhecido não dá pra localizar o chip na lista do grupo.
        role: !c.phone
          ? ('unknown' as const)
          : roster.admins.has(c.phone)
            ? ('admin' as const)
            : roster.members.has(c.phone)
              ? ('member' as const)
              : ('absent' as const),
      }));
      const connectedAdmins = chips.filter((c) => c.connected && c.role === 'admin');
      if (roster.suspended) alerts.push(`${label}: suspenso pelo WhatsApp`);
      if (connectedAdmins.length === 0) alerts.push(`${label}: nenhum chip conectado é admin, o disparo não chega`);
      else if (connectedAdmins.length < MIN_ADMIN_CHIPS) {
        alerts.push(`${label}: depende só do chip ${connectedAdmins[0].label}`);
      }
      return {
        ...base,
        checked: true,
        whatsappName: roster.name,
        participants: roster.participants,
        onlyAdminsSend: roster.onlyAdminsSend,
        suspended: roster.suspended,
        connectedAdmins: connectedAdmins.length,
        chips,
      };
    });

    return { generatedAt: new Date().toISOString(), slug, complete, groups, alerts };
  }

  async dispatches(slug: string, date?: string) {
    const { link, prevCount } = await this.findLink(slug);
    const tenantId = requireTenantId();
    const now = new Date();
    const day = date ?? now.toLocaleDateString('en-CA', { timeZone: TZ });
    const from = new Date(`${day}T00:00:00-03:00`); // Brasília não tem horário de verão desde 2019
    const to = new Date(from.getTime() + 24 * 60 * 60_000 - 1);

    const [schedules, instances] = await Promise.all([
      this.prisma.schedule.findMany({
        where: {
          tenantId,
          shortlinkRotationEnabled: true,
          shortlinkSlugs: { has: slug },
          startAt: { lte: to },
          OR: [{ endAt: null }, { endAt: { gte: from } }],
        },
        select: {
          id: true,
          type: true,
          status: true,
          cron: true,
          timezone: true,
          startAt: true,
          endAt: true,
          updatedAt: true,
          message: { select: { name: true, text: true } },
        },
      }),
      this.prisma.instance.findMany({ where: { tenantId }, select: { instanceName: true, label: true } }),
    ]);
    const executions = await this.prisma.execution.findMany({
      where: { tenantId, scheduleId: { in: schedules.map((s) => s.id) }, ranAt: { gte: from, lte: to } },
      orderBy: { ranAt: 'asc' },
      select: { scheduleId: true, ranAt: true, status: true, groupRemoteId: true, instanceName: true, errorMessage: true },
    });
    const labelOf = new Map(instances.map((i) => [i.instanceName, i.label]));
    const readable = (msg: string | null) =>
      msg ? [...labelOf].reduce((m, [name, label]) => m.split(name).join(label), msg).slice(0, 400) : null;

    const window = this.window(link, prevCount).filter((w) => w.role !== 'future');
    const alerts: string[] = [];
    const dispatches = schedules
      .flatMap((s) => {
        const execs = executions.filter((e) => e.scheduleId === s.id);
        const planned = plannedTimes(s, from, to);
        const firstRun = execs[0]?.ranAt;
        // Rodou hoje, mas o horário foi editado depois: usa a hora em que rodou.
        if (firstRun && !planned.some((p) => p <= firstRun)) planned.unshift(firstRun);
        return planned.flatMap((at, i) => {
          const until = planned[i + 1];
          const mine = execs.filter((e) => e.ranAt >= at && (!until || e.ranAt < until));
          // Agendamento pausado, encerrado ou mexido depois do horário: sem execução não é falha.
          const expectedToRun = s.status === 'ACTIVE' && s.updatedAt <= at;
          if (mine.length === 0 && at <= now && !expectedToRun) return [];
          if (mine.length === 0 && at > now && s.status !== 'ACTIVE') return [];

          const byGroup = new Map(mine.map((e) => [e.groupRemoteId, e])); // a última tentativa vence
          const results = [...byGroup.values()];
          const sent = results.filter((e) => e.status === 'SUCCESS').length;
          const failed = results.filter((e) => e.status === 'FAILED').length;
          const open = now.getTime() - at.getTime() < DISPATCH_WINDOW_MS && results.length < window.length;
          const status =
            at > now
              ? 'scheduled'
              : open
                ? 'in_progress'
                : results.length === 0
                  ? 'missing'
                  : failed === 0
                    ? 'ok'
                    : sent === 0
                      ? 'failed'
                      : 'partial';
          return [
            {
              at,
              message: s.message.name,
              preview: s.message.text?.slice(0, 160) ?? null,
              status,
              sent,
              failed,
              groupsInWindow: window.length,
              failures: results
                .filter((e) => e.status === 'FAILED')
                .map((e) => ({ remoteId: e.groupRemoteId, error: readable(e.errorMessage) })),
            },
          ];
        });
      })
      .sort((a, b) => a.at.getTime() - b.at.getTime());

    for (const d of dispatches) {
      const hour = d.at.toLocaleTimeString('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
      if (d.status === 'missing') alerts.push(`${hour} "${d.message}": passou do horário e não foi para nenhum grupo`);
      else if (d.failed > 0) alerts.push(`${hour} "${d.message}": falhou em ${d.failed} grupo(s)`);
    }

    const groups = window.map(({ item, role }) => {
      const mine = executions.filter((e) => e.groupRemoteId === item.group.remoteId);
      const sent = mine.filter((e) => e.status === 'SUCCESS');
      const last = sent[sent.length - 1];
      return {
        role,
        remoteId: item.group.remoteId,
        panelName: item.group.name,
        sent: sent.length,
        failed: mine.filter((e) => e.status === 'FAILED').length,
        lastSentAt: last?.ranAt ?? null,
        lastSentBy: last?.instanceName ? (labelOf.get(last.instanceName) ?? null) : null,
      };
    });

    return { generatedAt: now.toISOString(), slug, date: day, timezone: TZ, dispatches, groups, alerts };
  }

  private async load() {
    const tenantId = requireTenantId();
    const [links, schedules] = await Promise.all([
      this.prisma.groupShortlink.findMany({
        where: { tenantId },
        orderBy: { slug: 'asc' },
        include: { items: { include: { group: true } } },
      }),
      this.prisma.schedule.findMany({
        where: { tenantId, status: 'ACTIVE', type: { not: 'ONCE' }, shortlinkRotationEnabled: true },
        select: { shortlinkSlugs: true, shortlinkPrevCount: true },
      }),
    ]);
    const prevCountBySlug = new Map<string, number>();
    for (const s of schedules) {
      for (const slug of s.shortlinkSlugs) {
        prevCountBySlug.set(slug, Math.max(prevCountBySlug.get(slug) ?? 0, s.shortlinkPrevCount));
      }
    }
    return { links, prevCountBySlug };
  }

  private async findLink(slug: string) {
    const { links, prevCountBySlug } = await this.load();
    const link = links.find((l) => l.slug === slug);
    const prevCount = prevCountBySlug.get(slug);
    if (!link || prevCount === undefined) {
      throw new NotFoundException(
        `Link "${slug}" não tem disparo recorrente. Disponíveis: ${[...prevCountBySlug.keys()].sort().join(', ')}`,
      );
    }
    return { link, prevCount };
  }

  /** Mesma janela do worker (resolveShortlinkRotation), mais os futuros. Não deixar divergir. */
  private window(link: LinkWithItems, prevCount: number): Array<{ role: Role; item: LinkItem }> {
    const { current, future } = splitBuffer(link.items);
    const previous = current
      ? link.items
          .filter((i) => i.status === 'FULL' && i.order < current.order)
          .sort((a, b) => b.order - a.order)
          .slice(0, prevCount)
      : [];
    return [
      ...(current ? [{ role: 'current' as const, item: current }] : []),
      ...future.map((item) => ({ role: 'future' as const, item })),
      ...previous.map((item) => ({ role: 'previous' as const, item })),
    ];
  }

  private groupView(item: LinkItem) {
    return {
      remoteId: item.group.remoteId,
      panelName: item.group.name,
      inviteUrl: item.currentInviteUrl,
      participants: item.participantsCount ?? item.group.participantsCount,
      participantsCheckedAt: item.lastCheckedAt,
      clicks: item.clicks,
      lastClickedAt: item.lastClickedAt,
    };
  }

  /** Chips de grupo (Uazapi) com a conexão testada agora. Os da API oficial não entram em grupo. */
  private async loadChips(): Promise<Chip[]> {
    const tenantId = requireTenantId();
    const rows = await this.prisma.instance.findMany({
      where: { tenantId, provider: 'UAZAPI' },
      orderBy: [{ active: 'desc' }, { priority: 'asc' }, { createdAt: 'desc' }],
    });
    // Desativados antigos passam de 30 e só geram ruído: mantém os que falharam nos últimos 7 dias.
    const recent = Date.now() - 7 * 24 * 60 * 60_000;
    const relevant = rows.filter((r) => r.active || (r.lastFailedAt && r.lastFailedAt.getTime() > recent));
    return Promise.all(
      relevant.map(async (r) => {
        const token = decryptToken(r.instanceTokenEnc);
        const status = await this.limited(() => this.zappfy.getInstanceStatus(token, 6_000)).catch(() => null);
        return {
          id: r.id,
          label: r.label,
          instanceName: r.instanceName,
          token,
          active: r.active,
          phone: status?.phone ?? null,
          connected: status?.connected ?? null,
        };
      }),
    );
  }

  private fetchRoster(chips: Chip[], groupId: string): Promise<ZappfyGroupRoster> {
    return this.firstThatAnswers(chips, (token) => this.zappfy.getGroupRoster(token, groupId));
  }

  /** Tenta um chip por vez, na ordem do pool, até um responder. */
  private async firstThatAnswers<T>(chips: Chip[], fn: (token: string) => Promise<T>): Promise<T> {
    for (const c of chips) {
      try {
        return await this.limited(() => fn(c.token));
      } catch {
        // chip fora do grupo ou instável: tenta o próximo
      }
    }
    throw new Error('nenhum chip conectado respondeu');
  }

  /** Cache curto por tenant, pra consulta repetida não virar chamada ao WhatsApp. Erro não fica guardado. */
  private cached<T>(key: string, fn: () => Promise<T>): CacheEntry<T> {
    const now = Date.now();
    for (const [k, e] of this.cache) if (now - e.at > CACHE_TTL_MS) this.cache.delete(k);
    const hit = this.cache.get(key) as CacheEntry<T> | undefined;
    if (hit) return hit;
    const entry: CacheEntry<T> = { at: now, promise: fn() };
    entry.promise.then(
      (v) => (entry.value = v),
      () => {
        entry.error = true;
        this.cache.delete(key);
      },
    );
    this.cache.set(key, entry);
    return entry;
  }

  private async limited<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= MAX_PARALLEL_WHATSAPP_CALLS) await new Promise<void>((r) => this.waiting.push(r));
    else this.running++;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}

const ROLE_LABEL: Record<Role, string> = { current: 'Atual', future: 'Futuro', previous: 'Anterior' };

function plannedTimes(
  s: { type: string; cron: string | null; timezone: string; startAt: Date; endAt: Date | null },
  from: Date,
  to: Date,
): Date[] {
  if (s.type === 'ONCE') return s.startAt >= from && s.startAt <= to ? [s.startAt] : [];
  if (!s.cron) return [];
  // -1ms: o cron-parser só devolve horários depois de `from`, e 00:00 conta.
  const lower = new Date(Math.max(from.getTime(), s.startAt.getTime()) - 1);
  const upper = s.endAt && s.endAt < to ? s.endAt : to;
  try {
    return occurrencesInRange(s.cron, lower, upper, s.timezone);
  } catch {
    return []; // cron inválido não roda no worker
  }
}
