import type { PrismaClient } from '@prisma/client';
import { normalizePhone } from './phone.util';

/**
 * Resposta que conta como pedido para não receber mais (case-insensitive, em
 * lower()). Cobre o botão "Não quero mais receber" dos templates e quem digita
 * só "sair", "parar", "stop"... como mensagem inteira. Frase solta tipo "vou
 * sair mais cedo" não casa: a palavra precisa ser a mensagem toda.
 */
export const OPT_OUT_TEXT_REGEX =
  '(n[aã]o quero mais receber|quero sair da lista|me (tira|remove|tire|remova) da lista|^\\s*(quero sair|n[aã]o quero mais|sair|parar|pare|stop|cancelar|descadastrar|remover)\\s*[.!]*\\s*$)';

/** Telefone canônico do opt-out (mesmo formato de CampaignMessage.phone). */
export function optOutPhone(raw: string): string | null {
  return normalizePhone(raw, ['BR', 'PY']);
}

/** true se o telefone pediu para não receber (vale para o tenant inteiro). */
export async function isOptedOut(prisma: PrismaClient, tenantId: string, phone: string): Promise<boolean> {
  const row = await prisma.phoneOptOut.findUnique({
    where: { tenantId_phone: { tenantId, phone } },
    select: { id: true },
  });
  return row !== null;
}

/** Subconjunto dos telefones que pediram para não receber. */
export async function optedOutAmong(prisma: PrismaClient, tenantId: string, phones: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < phones.length; i += 5000) {
    const rows = await prisma.phoneOptOut.findMany({
      where: { tenantId, phone: { in: phones.slice(i, i + 5000) } },
      select: { phone: true },
    });
    for (const r of rows) out.add(r.phone);
  }
  return out;
}
