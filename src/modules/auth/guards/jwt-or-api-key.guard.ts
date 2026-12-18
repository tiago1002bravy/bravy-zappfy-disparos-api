import { ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { ALLOW_SCOPE_KEY } from '../../../common/decorators/allow-scope.decorator';

const reflector = new Reflector();

/**
 * Aceita JWT (Authorization: Bearer) OU X-Api-Key.
 * Tenta API Key primeiro se header presente, senão JWT.
 *
 * Escopos da API Key: vazio (chaves antigas) ou "*" = acesso total. Qualquer
 * outro valor torna a chave restrita: ela só entra em rota marcada com
 * @AllowScope(<escopo da chave>); todo o resto responde 403.
 */
@Injectable()
export class JwtOrApiKeyGuard extends AuthGuard(['api-key', 'jwt']) {
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const ok = (await super.canActivate(ctx)) as boolean;
    if (!ok) return false;

    const user = ctx.switchToHttp().getRequest().user as { scopes?: string[] } | undefined;
    const scopes = user?.scopes ?? [];
    if (scopes.length === 0 || scopes.includes('*')) return true;

    const allowed = reflector.getAllAndOverride<string | undefined>(ALLOW_SCOPE_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (allowed && scopes.includes(allowed)) return true;
    throw new ForbiddenException(`Esta API Key só tem acesso a: ${scopes.join(', ')}`);
  }
}
