import { Controller, Get, Param, Query, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiQuery, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { IsISO8601, IsOptional, Matches } from 'class-validator';
import { AllowScope, MONITORING_READ } from '../../common/decorators/allow-scope.decorator';
import { TenantInterceptor } from '../../common/interceptors/tenant.interceptor';
import { JwtOrApiKeyGuard } from '../auth/guards/jwt-or-api-key.guard';
import { MonitoringService } from './monitoring.service';

class DispatchesQueryDto {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date deve ser AAAA-MM-DD' })
  @IsISO8601({ strict: true }, { message: 'date não existe no calendário' })
  date?: string;
}

/**
 * Consultas de monitoramento. Único grupo de rotas aberto pra API Key com
 * escopo "monitoring:read". Só GET: nada aqui envia, edita ou apaga.
 */
@ApiTags('monitoring')
@ApiBearerAuth()
@ApiSecurity('ApiKey')
@AllowScope(MONITORING_READ)
@UseGuards(JwtOrApiKeyGuard)
@UseInterceptors(TenantInterceptor)
@Controller('monitoring')
export class MonitoringController {
  constructor(private svc: MonitoringService) {}

  @Get('links')
  @ApiOperation({
    summary: 'Grupos de cada link: atual, futuros e anteriores que recebem disparo',
    description: 'Lista os links que têm disparo recorrente ativo. `aliases` são outros links que hoje levam ao mesmo grupo.',
  })
  links() {
    return this.svc.links();
  }

  @Get('chips')
  @ApiOperation({
    summary: 'Números do pool e conexão testada na hora',
    description: '`active` é o que está marcado no painel; `connected` é o teste real. `connected: null` = não deu pra testar.',
  })
  chips() {
    return this.svc.chips();
  }

  @Get('links/:slug/coverage')
  @ApiParam({ name: 'slug', example: 'aula-10h' })
  @ApiOperation({
    summary: 'Quais números são admin em cada grupo do link',
    description: 'Consulta o WhatsApp, com cache de 5 minutos. Se `complete` vier false, repita em 20 segundos: o restante segue carregando.',
  })
  coverage(@Param('slug') slug: string) {
    return this.svc.coverage(slug);
  }

  @Get('links/:slug/dispatches')
  @ApiParam({ name: 'slug', example: 'aula-10h' })
  @ApiQuery({ name: 'date', required: false, example: '2026-12-18', description: 'Dia em horário de Brasília. Padrão: hoje.' })
  @ApiOperation({
    summary: 'Disparos do dia e o resultado em cada grupo',
    description: '`sent` quer dizer que o WhatsApp aceitou o envio, não que a mensagem apareceu no grupo.',
  })
  dispatches(@Param('slug') slug: string, @Query() q: DispatchesQueryDto) {
    return this.svc.dispatches(slug, q.date);
  }
}
