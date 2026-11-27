import {
  ArgumentsHost,
  BadRequestException,
  Body,
  Catch,
  Controller,
  ExceptionFilter,
  Get,
  HttpCode,
  HttpException,
  Param,
  Post,
  UseFilters,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtPayload } from '../../auth/dto/auth.dto';
import { FirmarHuellaDto } from './firmar-huella.dto';
import { FirmaHuellaService } from './firma-huella.service';

/**
 * El filtro global responde `{ success, error }`. Estas rutas añaden además
 * `message`, que es donde el contrato pone `CERTIFICADO_VENCIDO`. Los errores
 * que no son HTTP (500) siguen yendo al filtro global.
 */
@Catch(HttpException)
export class ErrorConMensajeFilter implements ExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost): void {
    const cuerpo = exception.getResponse();
    const message =
      typeof cuerpo === 'string'
        ? cuerpo
        : (cuerpo as { message?: unknown }).message || exception.message;

    host
      .switchToHttp()
      .getResponse<Response>()
      .status(exception.getStatus())
      .json({ success: false, error: message, message });
  }
}

@ApiTags('Certificates')
@ApiBearerAuth('JWT')
@UseFilters(ErrorConMensajeFilter)
@Controller('certificates')
export class FirmaHuellaController {
  constructor(private readonly firmaHuellaService: FirmaHuellaService) {}

  @Get('firma/:ruc')
  @ApiOperation({ summary: 'Estado del certificado del emisor para firmar' })
  async estado(@Param('ruc') ruc: string, @CurrentUser() user: JwtPayload) {
    if (!/^\d{13}$/.test(ruc)) {
      throw new BadRequestException('El RUC debe tener exactamente 13 dígitos');
    }
    return {
      success: true,
      data: await this.firmaHuellaService.estado(ruc, user),
    };
  }

  @Post('firmar-huella')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Firmar la huella SHA-256 de un documento (CMS separado)',
  })
  async firmar(@Body() body: FirmarHuellaDto, @CurrentUser() user: JwtPayload) {
    return {
      success: true,
      data: await this.firmaHuellaService.firmar(body.ruc, body.sha256, user),
    };
  }
}
