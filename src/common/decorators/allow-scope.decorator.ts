import { SetMetadata } from '@nestjs/common';

export const ALLOW_SCOPE_KEY = 'allowScope';

/** Só consultas de monitoramento (/monitoring/*). Não envia, não edita, não apaga. */
export const MONITORING_READ = 'monitoring:read';

/**
 * Libera a rota pra API Keys restritas que tenham este escopo. Rota sem o
 * decorator é negada pra chave restrita (ver JwtOrApiKeyGuard).
 */
export const AllowScope = (scope: string) => SetMetadata(ALLOW_SCOPE_KEY, scope);
