import { Injectable, Logger } from '@nestjs/common';
import axios, { AxiosInstance } from 'axios';

export interface ZappfyGroup {
  id: string;
  name: string;
  description?: string;
  pictureUrl?: string;
  participantsCount?: number;
}

export interface ZappfySendTextOpts {
  number: string; // group remote id (ex: 123@g.us)
  text: string;
  /** "all" pra mencionar todos OU CSV de números "5511999999999,5511888888888" */
  mentions?: string;
}

export type ZappfyMediaType =
  | 'image'
  | 'video'
  | 'audio'
  | 'ptt'
  | 'myaudio'
  | 'ptv'
  | 'document'
  | 'sticker';

export interface ZappfySendMediaOpts {
  number: string;
  /** URL pública OU data URI base64 (data:mime;base64,...) OU base64 puro */
  file: string;
  mime: string;
  /** Se omitido, detecta pelo mime. Use ptt pra áudio "gravado". */
  type?: ZappfyMediaType;
  caption?: string;
  filename?: string;
  mentions?: string;
}

export interface ZappfyGroupInfo {
  id: string;
  name: string;
  participants: string[]; // phone numbers normalizados
  inviteLink?: string;
  description?: string;
  pictureUrl?: string;
}

export interface ZappfyGroupRoster {
  name: string;
  participants: number;
  onlyAdminsSend: boolean;
  suspended: boolean;
  members: Set<string>;
  admins: Set<string>;
}

export interface ZappfyUpdateGroupOpts {
  groupId: string;
  name?: string;
  description?: string;
  pictureUrl?: string;
}

const BASE = process.env.ZAPPFY_BASE_URL ?? 'https://free.uazapi.com';

/**
 * Cliente Zappfy. Cada chamada recebe `instanceToken` (header `token`).
 * O `instanceName` é opcional (algumas rotas só precisam do token).
 */
@Injectable()
export class ZappfyClient {
  private readonly log = new Logger('ZappfyClient');

  private http(token: string, timeoutMs = 90_000): AxiosInstance {
    return axios.create({
      baseURL: BASE,
      timeout: timeoutMs,
      headers: { token, 'Content-Type': 'application/json' },
    });
  }

  async createGroup(
    token: string,
    name: string,
    participants: string[],
    pictureDataUri?: string,
  ): Promise<ZappfyGroup> {
    const body: Record<string, unknown> = { name, participants };
    // Best-effort: a Uazapi aceita o campo (não retorna erro), mas /group/info
    // não confirma de volta se a foto realmente aplicou (limitação conhecida) —
    // por isso o caller ainda deve chamar updateGroupPicture como garantia.
    if (pictureDataUri) body.image = pictureDataUri;
    const { data } = await this.http(token).post('/group/create', body);
    const g = data?.group ?? data;
    return {
      id: String(g.JID ?? g.id ?? ''),
      name: String(g.Name ?? g.name ?? name),
      description: g.Topic ?? g.description,
      pictureUrl: g.imgUrl ?? g.pictureUrl,
      participantsCount: g.ParticipantCount ?? g.participantsCount,
    };
  }

  async listGroups(token: string): Promise<ZappfyGroup[]> {
    // /group/list é paginado (limit 50 se omitido, com pagination.totalRecords).
    // Ler só a 1ª página escondia os grupos mais novos e o sync desativava o resto.
    const PAGE = 500; // 1 chamada cobre o caso normal; cada página custa ~25-40s na Uazapi
    const arr: Record<string, unknown>[] = [];
    for (let offset = 0; offset < 5000; offset += PAGE) {
      const { data } = await this.http(token).post('/group/list', { limit: PAGE, offset });
      const page: Record<string, unknown>[] = Array.isArray(data) ? data : (data?.groups ?? []);
      arr.push(...page);
      const total = data?.pagination?.totalRecords;
      if (Array.isArray(data) || typeof total !== 'number' || page.length === 0) break;
      if (arr.length >= total) break;
    }
    return arr.map((g: Record<string, unknown>) => ({
      id: String(g.id ?? g.JID ?? g.jid ?? ''),
      name: String(g.name ?? g.subject ?? g.Name ?? ''),
      description: (g.description as string) ?? (g.desc as string),
      pictureUrl: (g.imgUrl as string) ?? (g.pictureUrl as string),
      participantsCount: (g.participantsCount as number) ?? undefined,
    }));
  }

  /** Webhooks configurados na instância (GET /webhook). */
  async listWebhooks(token: string): Promise<Array<{ id?: string; url?: string; events?: string[]; enabled?: boolean }>> {
    const { data } = await this.http(token, 15_000).get('/webhook');
    return Array.isArray(data) ? data : data ? [data] : [];
  }

  /** Adiciona um webhook na instância sem mexer nos existentes (action=add). */
  async addWebhook(token: string, url: string, events: string[]) {
    const { data } = await this.http(token, 15_000).post('/webhook', {
      action: 'add',
      enabled: true,
      url,
      events,
      excludeMessages: [],
    });
    return data;
  }

  async sendText(token: string, opts: ZappfySendTextOpts) {
    const body: Record<string, unknown> = {
      number: opts.number,
      text: opts.text,
    };
    if (opts.mentions) body.mentions = opts.mentions;
    const { data } = await this.http(token).post('/send/text', body);
    return data;
  }

  async sendMedia(token: string, opts: ZappfySendMediaOpts) {
    const type: ZappfyMediaType =
      opts.type ??
      (opts.mime.startsWith('image/')
        ? 'image'
        : opts.mime.startsWith('video/')
          ? 'video'
          : opts.mime.startsWith('audio/')
            ? 'audio'
            : 'document');
    const body: Record<string, unknown> = {
      number: opts.number,
      type,
      file: opts.file,
      text: opts.caption,
      docName: opts.filename,
    };
    if (opts.mentions) body.mentions = opts.mentions;
    const { data } = await this.http(token).post('/send/media', body);
    return data;
  }

  /**
   * Pega info do grupo, incluindo participantes e invite link (opcional).
   */
  async getGroupInfo(
    token: string,
    groupId: string,
    opts: { getInviteLink?: boolean; force?: boolean; timeoutMs?: number } = {},
  ): Promise<ZappfyGroupInfo> {
    const { data } = await this.http(token, opts.timeoutMs).post('/group/info', {
      groupjid: groupId,
      getInviteLink: opts.getInviteLink ?? false,
      force: opts.force ?? false,
    });
    const g = data?.group ?? data;
    const participants = (g?.Participants ?? g?.participants ?? []) as Array<Record<string, unknown>>;
    const numbers = participants
      .map((p) => {
        const pn = (p.PhoneNumber as string) ?? (p.JID as string) ?? (p.jid as string) ?? '';
        return String(pn).replace(/@.*$/, '').replace(/\D/g, '');
      })
      .filter((n) => n.length >= 10 && n.length <= 15);
    return {
      id: String(g?.JID ?? g?.id ?? groupId),
      name: String(g?.Name ?? g?.name ?? ''),
      participants: numbers,
      inviteLink:
        (g?.invite_link as string) ??
        (g?.InviteLink as string) ??
        (g?.inviteLink as string) ??
        (data?.inviteLink as string) ??
        undefined,
      description: (g?.Topic as string) ?? (g?.description as string) ?? (g?.desc as string) ?? undefined,
      pictureUrl: (g?.imgUrl as string) ?? (g?.pictureUrl as string) ?? undefined,
    };
  }

  /** Estado da conexão do número (GET /instance/status). Só leitura. */
  async getInstanceStatus(token: string, timeoutMs = 10_000): Promise<{ connected: boolean; phone: string | null }> {
    const { data } = await this.http(token, timeoutMs).get('/instance/status');
    const phone = String(data?.instance?.owner ?? '').replace(/@.*$/, '').replace(/\D/g, '');
    return { connected: data?.instance?.status === 'connected', phone: phone || null };
  }

  /**
   * Quem está no grupo e quem é admin. Diferente de getGroupInfo, guarda o papel
   * de cada participante e não mexe com link de convite. Só leitura.
   */
  async getGroupRoster(token: string, groupId: string, timeoutMs = 15_000): Promise<ZappfyGroupRoster> {
    const { data } = await this.http(token, timeoutMs).post('/group/info', {
      groupjid: groupId,
      getInviteLink: false,
      force: true,
    });
    const g = data?.group ?? data;
    const raw = g?.Participants as Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(raw)) throw new Error('resposta sem participantes');
    const admins = new Set<string>();
    const members = new Set<string>();
    for (const p of raw) {
      const phone = String(p.PhoneNumber ?? '').replace(/@.*$/, '').replace(/\D/g, '');
      if (!phone) continue;
      members.add(phone);
      if (p.IsAdmin || p.IsSuperAdmin) admins.add(phone);
    }
    return {
      name: String(g?.Name ?? ''),
      participants: raw.length,
      onlyAdminsSend: Boolean(g?.IsAnnounce),
      suspended: Boolean(g?.Suspended),
      members,
      admins,
    };
  }

  /**
   * Pra qual grupo um convite leva. `null` = convite revogado ou inválido.
   * Lança erro quando não deu pra consultar (não confundir com convite ruim).
   */
  async getInviteTarget(token: string, inviteUrl: string, timeoutMs = 10_000): Promise<string | null> {
    const invitecode = inviteUrl.split('?')[0].replace(/\/+$/, '').split('/').pop();
    try {
      const { data } = await this.http(token, timeoutMs).post('/group/inviteInfo', { invitecode });
      const g = data?.group ?? data;
      return String(g?.JID ?? g?.id ?? '') || null;
    } catch (err) {
      // A Uazapi responde 500 com o motivo no corpo quando o convite não vale mais.
      const body = axios.isAxiosError(err) ? JSON.stringify(err.response?.data ?? '') : '';
      if (/invite link/i.test(body) && /revoked|invalid|expired/i.test(body)) return null;
      throw err;
    }
  }

  async updateGroupName(token: string, groupId: string, name: string) {
    const { data } = await this.http(token).post('/group/updateName', {
      groupjid: groupId,
      name,
    });
    return data;
  }

  async updateGroupDescription(token: string, groupId: string, description: string) {
    const { data } = await this.http(token).post('/group/updateDescription', {
      groupjid: groupId,
      description,
    });
    return data;
  }

  async updateGroupPicture(token: string, groupId: string, pictureFile: string) {
    const { data } = await this.http(token).post('/group/updateImage', {
      groupjid: groupId,
      image: pictureFile,
    });
    return data;
  }

  /** locked=true → só admins editam info do grupo (nome/foto/descrição). */
  async updateGroupLocked(token: string, groupId: string, locked: boolean) {
    const { data } = await this.http(token).post('/group/updateLocked', {
      groupjid: groupId,
      locked,
    });
    return data;
  }

  /** announce=true → só admins enviam mensagem no grupo. */
  async updateGroupAnnounce(token: string, groupId: string, announce: boolean) {
    const { data } = await this.http(token).post('/group/updateAnnounce', {
      groupjid: groupId,
      announce,
    });
    return data;
  }

  /**
   * Envia uma enquete (poll) via /send/menu.
   * choices: array de opções (strings simples)
   * selectableCount: quantas opções podem ser marcadas (default 1)
   */
  async sendPoll(
    token: string,
    opts: {
      number: string;
      text: string;
      choices: string[];
      selectableCount?: number;
    },
  ) {
    const body: Record<string, unknown> = {
      number: opts.number,
      type: 'poll',
      text: opts.text,
      choices: opts.choices,
      selectableCount: opts.selectableCount ?? 1,
    };
    const { data } = await this.http(token).post('/send/menu', body);
    return data;
  }

  async updateGroupParticipants(
    token: string,
    groupId: string,
    action: 'add' | 'remove' | 'promote' | 'demote' | 'approve' | 'reject',
    participants: string[],
  ) {
    if (!participants.length) return { groupUpdated: [] };
    const { data } = await this.http(token).post('/group/updateParticipants', {
      groupjid: groupId,
      action,
      participants,
    });
    return data;
  }
}
