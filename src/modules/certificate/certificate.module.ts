import { Module, forwardRef } from '@nestjs/common';
import { CertificateController } from './certificate.controller';
import { CertificateService } from './certificate.service';
import { FirmaHuellaController } from './firma/firma-huella.controller';
import { FirmaHuellaService } from './firma/firma-huella.service';
import { SriModule } from '../sri/sri.module';
import { EmisoresModule } from '../emisores/emisores.module';

@Module({
  imports: [forwardRef(() => SriModule), EmisoresModule],
  controllers: [CertificateController, FirmaHuellaController],
  providers: [CertificateService, FirmaHuellaService],
  exports: [CertificateService],
})
export class CertificateModule {}
