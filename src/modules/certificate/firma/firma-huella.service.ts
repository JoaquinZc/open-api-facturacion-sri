import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  SinCertificadoError,
  XmlSignerService,
} from '../../sri/services/xml-signer.service';
import { EmisoresService } from '../../emisores/emisores.service';
import { JwtPayload, UserRole } from '../../auth/dto/auth.dto';
import {
  firmarHuellaCms,
  IdentidadFirmante,
  leerIdentidadFirmante,
} from './cms-huella';

export interface EstadoFirma {
  tieneCertificado: boolean;
  vigente: boolean;
  titular: string | null;
  emitidoPor: string | null;
  validoHasta: string | null;
}

export interface HuellaFirmada {
  firmaBase64: string;
  titular: string;
  emitidoPor: string;
  serie: string;
  validoHasta: string;
}

/**
 * Firma con el certificado del emisor una huella calculada fuera. El documento
 * nunca llega aquí y nada de esto habla con el SRI.
 */
@Injectable()
export class FirmaHuellaService {
  private readonly logger = new Logger(FirmaHuellaService.name);

  constructor(
    private readonly emisoresService: EmisoresService,
    private readonly xmlSignerService: XmlSignerService,
  ) {}

  async estado(ruc: string, user: JwtPayload): Promise<EstadoFirma> {
    const emisor = await this.emisoresService.validateRucAccess(ruc, user);
    // SUPERADMIN puede consultar; el resto, solo el emisor de su tenant, para
    // no anunciar disponible algo que luego `firmar` va a negar.
    if (user.rol !== UserRole.SUPERADMIN) {
      this.exigirTenantPropio(emisor.tenantId, user);
    }

    const identidad = await this.cargarIdentidad(ruc);
    if (!identidad) {
      return {
        tieneCertificado: false,
        vigente: false,
        titular: null,
        emitidoPor: null,
        validoHasta: null,
      };
    }

    const ahora = new Date();
    return {
      tieneCertificado: true,
      vigente: identidad.validoDesde <= ahora && ahora <= identidad.validoHasta,
      titular: identidad.titular,
      emitidoPor: identidad.emitidoPor,
      validoHasta: identidad.validoHasta.toISOString(),
    };
  }

  async firmar(
    ruc: string,
    sha256: string,
    user: JwtPayload,
  ): Promise<HuellaFirmada> {
    if (user.rol === UserRole.SUPERADMIN) {
      this.logger.warn(
        `Firma de huella denegada a SUPERADMIN ${user.sub} sobre RUC ${ruc}`,
      );
      throw new ForbiddenException(
        'Solo la cuenta del propio negocio puede firmar con su certificado',
      );
    }

    const emisor = await this.emisoresService.validateRucAccess(ruc, user);
    this.exigirTenantPropio(emisor.tenantId, user);

    const identidad = await this.cargarIdentidad(ruc);
    if (!identidad) {
      throw new NotFoundException(
        `El emisor con RUC ${ruc} no tiene un certificado utilizable`,
      );
    }

    const ahora = new Date();
    if (ahora > identidad.validoHasta) {
      throw new BadRequestException(
        `CERTIFICADO_VENCIDO: el certificado venció el ${identidad.validoHasta.toISOString()}`,
      );
    }
    if (ahora < identidad.validoDesde) {
      throw new BadRequestException(
        `CERTIFICADO_VENCIDO: el certificado no es válido hasta el ${identidad.validoDesde.toISOString()}`,
      );
    }

    const huella = sha256.toLowerCase();
    const { der, cadenaOmitida } = firmarHuellaCms(
      Buffer.from(huella, 'hex'),
      identidad,
      ahora,
    );

    if (cadenaOmitida > 0) {
      this.logger.warn(
        `RUC ${ruc}: se omitieron ${cadenaOmitida} certificados de la cadena para que la firma quepa`,
      );
    }
    this.logger.log(
      `Huella firmada: ruc=${ruc} sha256=${huella} tenant=${user.tenantId}`,
    );

    return {
      firmaBase64: der.toString('base64'),
      titular: identidad.titular,
      emitidoPor: identidad.emitidoPor,
      serie: identidad.serie,
      validoHasta: identidad.validoHasta.toISOString(),
    };
  }

  /** Más estricto que `validateRucAccess`: un emisor sin tenant no firma. */
  private exigirTenantPropio(
    tenantDelEmisor: string | null | undefined,
    user: JwtPayload,
  ): void {
    if (!user.tenantId || tenantDelEmisor !== user.tenantId) {
      throw new ForbiddenException('No tienes acceso a este emisor');
    }
  }

  /**
   * `null` = no hay con qué firmar (sin certificado, o el guardado no se puede
   * abrir o no trae un par RSA). Un fallo de la base o del descifrado de la
   * contraseña se propaga como error 500: se puede reintentar.
   */
  private async cargarIdentidad(
    ruc: string,
  ): Promise<IdentidadFirmante | null> {
    let guardado: { p12Buffer: Buffer; password: string };
    try {
      guardado = await this.xmlSignerService.readEmisorP12(ruc);
    } catch (error) {
      if (error instanceof SinCertificadoError) return null;
      throw error;
    }

    try {
      const identidad = leerIdentidadFirmante(
        guardado.p12Buffer,
        guardado.password,
      );
      if (!identidad) {
        this.logger.warn(
          `RUC ${ruc}: el .p12 no trae una clave RSA que case con un certificado`,
        );
      }
      return identidad;
    } catch (error) {
      this.logger.warn(
        `RUC ${ruc}: no se pudo abrir el .p12: ${(error as Error).message}`,
      );
      return null;
    }
  }
}
