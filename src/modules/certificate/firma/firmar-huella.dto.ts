import { IsString, Matches } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class FirmarHuellaDto {
  @ApiProperty({ example: '0924383631001' })
  @IsString()
  @Matches(/^\d{13}$/, { message: 'El RUC debe tener exactamente 13 dígitos' })
  ruc: string;

  @ApiProperty({ description: 'SHA-256 del documento, 64 caracteres hex' })
  @IsString()
  @Matches(/^[0-9a-fA-F]{64}$/, {
    message: 'sha256 debe ser una huella de 64 caracteres hexadecimales',
  })
  sha256: string;
}
