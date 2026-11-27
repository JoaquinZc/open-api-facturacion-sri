/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument */
/**
 * Firma de una huella con un `.p12` autofirmado que genera la propia prueba.
 * Pasa por HTTP con los servicios reales; solo la base y el descifrado son
 * dobles. La verificación se hace con `node:crypto` y con `openssl cms`.
 */
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Test } from '@nestjs/testing';
import { execFileSync, spawnSync } from 'child_process';
import {
  createHash,
  generateKeyPairSync,
  verify,
  X509Certificate,
} from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as forge from 'node-forge';
import request from 'supertest';
import { DatabaseService } from '../../../database';
import { EncryptionService } from '../../../common/services/encryption.service';
import { XmlSignerService } from '../../sri/services/xml-signer.service';
import { EmisoresService } from '../../emisores/emisores.service';
import { AllExceptionsFilter } from '../../../common/filters/http-exception.filter';
import { UserRole } from '../../auth/dto/auth.dto';
import { FirmaHuellaController } from './firma-huella.controller';
import { FirmaHuellaService } from './firma-huella.service';
import {
  firmarHuellaCms,
  leerIdentidadFirmante,
  MAX_BYTES_FIRMA,
} from './cms-huella';

const CLAVE = 'secreta-de-prueba';
const RUC = '0990000000001';
const DIA = 24 * 3600 * 1000;

// El RSA de forge es JavaScript puro: firmar certificados tarda.
jest.setTimeout(30000);

// ── Generación del .p12 ───────────────────────────────────────

function parDeClaves() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  return {
    privada: forge.pki.privateKeyFromPem(privateKey),
    publica: forge.pki.publicKeyFromPem(publicKey),
  };
}

type Par = ReturnType<typeof parDeClaves>;

function certificado(
  cn: string,
  par: Par,
  emisor: { cert: forge.pki.Certificate; par: Par } | null,
  extensiones: object[],
  serie: string,
  hasta = new Date(Date.now() + 365 * DIA),
): forge.pki.Certificate {
  const cert = forge.pki.createCertificate();
  cert.publicKey = par.publica;
  cert.serialNumber = serie;
  cert.validity.notBefore = new Date(Date.now() - 30 * DIA);
  cert.validity.notAfter = hasta;
  const sujeto = [
    { name: 'commonName', value: cn, valueTagClass: forge.asn1.Type.UTF8 },
    { name: 'organizationName', value: 'Pruebas' },
    { name: 'countryName', value: 'EC' },
  ] as forge.pki.CertificateField[];
  cert.setSubject(sujeto);
  cert.setIssuer(emisor ? emisor.cert.subject.attributes : sujeto);
  cert.setExtensions(extensiones);
  cert.sign((emisor?.par ?? par).privada, forge.md.sha256.create());
  return cert;
}

/** `.p12` armado a mano: forge solo sabe exportar un par de claves. */
function armarP12(
  claves: Par[],
  certs: forge.pki.Certificate[],
  password = CLAVE,
): Buffer {
  const { asn1, pki } = forge;
  const nodo = (
    tipo: forge.asn1.Type,
    valor: string | forge.asn1.Asn1[],
    clase = asn1.Class.UNIVERSAL,
  ) => asn1.create(clase, tipo, Array.isArray(valor), valor);
  const seq = (...h: forge.asn1.Asn1[]) => nodo(asn1.Type.SEQUENCE, h);
  const oid = (v: string) => nodo(asn1.Type.OID, asn1.oidToDer(v).getBytes());
  const explicito = (h: forge.asn1.Asn1) =>
    nodo(0 as forge.asn1.Type, [h], asn1.Class.CONTEXT_SPECIFIC);
  const octetos = (bytes: string) => nodo(asn1.Type.OCTETSTRING, bytes);

  const bolsas = [
    ...claves.map((par) =>
      seq(
        oid(pki.oids.pkcs8ShroudedKeyBag),
        explicito(
          pki.encryptPrivateKeyInfo(
            pki.wrapRsaPrivateKey(pki.privateKeyToAsn1(par.privada)),
            password,
            { algorithm: '3des' },
          ),
        ),
      ),
    ),
    ...certs.map((cert) =>
      seq(
        oid(pki.oids.certBag),
        explicito(
          seq(
            oid(pki.oids.x509Certificate),
            explicito(
              octetos(asn1.toDer(pki.certificateToAsn1(cert)).getBytes()),
            ),
          ),
        ),
      ),
    ),
  ];

  const datos = (hijo: forge.asn1.Asn1) =>
    seq(oid(pki.oids.data), explicito(octetos(asn1.toDer(hijo).getBytes())));
  const pfx = seq(
    nodo(asn1.Type.INTEGER, asn1.integerToDer(3).getBytes()),
    datos(seq(datos(seq(...bolsas)))),
  );
  return Buffer.from(asn1.toDer(pfx).getBytes(), 'binary');
}

const USO_FIRMA = {
  name: 'keyUsage',
  digitalSignature: true,
  nonRepudiation: true,
};
const USO_CIFRADO = {
  name: 'keyUsage',
  keyEncipherment: true,
  dataEncipherment: true,
};

const aPem = (c: forge.pki.Certificate) => forge.pki.certificateToPem(c);

describe('Firma de una huella con el certificado del emisor', () => {
  const caPar = parDeClaves();
  const firmaPar = parDeClaves();
  const cifradoPar = parDeClaves();
  const ca = certificado(
    'CA de prueba',
    caPar,
    null,
    [
      { name: 'basicConstraints', cA: true },
      { name: 'keyUsage', keyCertSign: true, cRLSign: true },
    ],
    '01',
  );
  const deFirma = certificado(
    'MARÍA PEÑA',
    firmaPar,
    { cert: ca, par: caPar },
    [USO_FIRMA],
    '00a1b2c3d4',
  );
  const deCifrado = certificado(
    'MARÍA PEÑA CIFRADO',
    cifradoPar,
    { cert: ca, par: caPar },
    [USO_CIFRADO],
    '0099',
    new Date(Date.now() + 900 * DIA),
  );
  // El par de cifrado va el último: «quedarse con el último» elegiría mal.
  const p12 = armarP12([firmaPar, cifradoPar], [deFirma, deCifrado, ca]);

  const documento = Buffer.from('%PDF-1.7\nconstancia de prueba\n%%EOF\n');
  const huella = createHash('sha256').update(documento).digest('hex');

  // ── Dobles de la base ──
  let filaEmisor: Record<string, unknown> | null;
  let filaCertificado: Record<string, unknown> | null;
  let usuario: Record<string, unknown>;
  let app: INestApplication;
  const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();

  const db = {
    query: jest.fn(() =>
      Promise.resolve({ rows: filaEmisor ? [filaEmisor] : [] }),
    ),
    queryOne: jest.fn(() => Promise.resolve(filaCertificado)),
  };
  const cifrador = { decrypt: jest.fn(() => Promise.resolve(CLAVE)) };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const modulo = await Test.createTestingModule({
      controllers: [FirmaHuellaController],
      providers: [
        FirmaHuellaService,
        XmlSignerService,
        EmisoresService,
        { provide: DatabaseService, useValue: db },
        { provide: EncryptionService, useValue: cifrador },
        { provide: ConfigService, useValue: { get: () => 3600000 } },
        { provide: CACHE_MANAGER, useValue: {} },
      ],
    }).compile();

    app = modulo.createNestApplication();
    app.use((req: any, _res: unknown, next: () => void) => {
      req.user = usuario;
      next();
    });
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    log.mockClear();
    cifrador.decrypt.mockImplementation(() => Promise.resolve(CLAVE));
    usuario = { sub: 'u1', rol: UserRole.ADMIN, tenantId: 't1' };
    filaEmisor = { ruc: RUC, tenant_id: 't1' };
    filaCertificado = {
      certificado_nombre: 'firma.p12',
      certificado_password_encrypted: 'cifrada',
      certificado_p12: p12,
    };
  });

  const firmar = (cuerpo: object = { ruc: RUC, sha256: huella }) =>
    request(app.getHttpServer())
      .post('/certificates/firmar-huella')
      .send(cuerpo);
  const estado = (ruc = RUC) =>
    request(app.getHttpServer()).get(`/certificates/firma/${ruc}`);

  /** Verificación sin openssl: atributos firmados y firma RSA. */
  function verificarConNode(der: Buffer) {
    const raiz = forge.asn1.fromDer(
      forge.util.createBuffer(der.toString('binary')),
    );
    const signedData = (raiz.value as any)[1].value[0].value;
    const signerInfo = signedData[signedData.length - 1].value[0].value;
    const atributos = signerInfo[3].value as forge.asn1.Asn1[];
    const firma = Buffer.from(signerInfo[5].value as string, 'binary');
    const comoSet = forge.asn1.create(
      forge.asn1.Class.UNIVERSAL,
      forge.asn1.Type.SET,
      true,
      atributos,
    );
    const valores = new Map<string, any>(
      atributos.map((a: any) => [
        forge.asn1.derToOid(a.value[0].value),
        a.value[1].value[0],
      ]),
    );
    return {
      firmaValida: verify(
        'sha256',
        Buffer.from(forge.asn1.toDer(comoSet).getBytes(), 'binary'),
        new X509Certificate(aPem(deFirma)).publicKey,
        firma,
      ),
      valores,
      certificados: signedData[3].value.length as number,
      sinContenido: signedData[2].value.length === 1,
    };
  }

  it('responde con la forma del contrato y firma con el par de firma', async () => {
    const res = await firmar().expect(200);

    expect(res.body).toEqual({
      success: true,
      data: {
        firmaBase64: expect.any(String),
        titular: 'MARÍA PEÑA',
        emitidoPor: 'CA de prueba',
        serie: 'A1B2C3D4',
        validoHasta: deFirma.validity.notAfter
          .toISOString()
          .replace(/\.\d{3}Z$/, '.000Z'),
      },
    });

    const der = Buffer.from(res.body.data.firmaBase64, 'base64');
    expect(der.length).toBeLessThanOrEqual(MAX_BYTES_FIRMA);

    const v = verificarConNode(der);
    expect(v.firmaValida).toBe(true);
    expect(v.sinContenido).toBe(true);
    expect(v.certificados).toBe(2); // firmante + CA, sin el de cifrado
    expect([...v.valores.keys()].sort()).toEqual(
      [
        '1.2.840.113549.1.9.16.2.47',
        '1.2.840.113549.1.9.3',
        '1.2.840.113549.1.9.4',
        '1.2.840.113549.1.9.5',
      ].sort(),
    );
    expect(
      Buffer.from(
        v.valores.get('1.2.840.113549.1.9.4').value,
        'binary',
      ).toString('hex'),
    ).toBe(huella);
  });

  const hayOpenssl = spawnSync('openssl', ['version']).status === 0;

  (hayOpenssl ? it : it.skip)(
    'openssl cms -verify -cades la acepta sobre los bytes originales y no sobre otros',
    async () => {
      const res = await firmar().expect(200);
      const dir = mkdtempSync(join(tmpdir(), 'firma-huella-'));
      try {
        const ruta = (n: string) => join(dir, n);
        writeFileSync(
          ruta('firma.der'),
          Buffer.from(res.body.data.firmaBase64, 'base64'),
        );
        writeFileSync(ruta('doc.pdf'), documento);
        writeFileSync(ruta('otro.pdf'), Buffer.concat([documento, documento]));
        writeFileSync(ruta('ca.pem'), aPem(ca));
        const verificar = (contenido: string) =>
          execFileSync(
            'openssl',
            [
              'cms',
              '-verify',
              '-cades',
              '-binary',
              '-inform',
              'DER',
              '-in',
              ruta('firma.der'),
              '-content',
              ruta(contenido),
              '-CAfile',
              ruta('ca.pem'),
              '-purpose',
              'any',
              '-out',
              ruta('salida'),
            ],
            { stdio: 'pipe' },
          );

        expect(() => verificar('doc.pdf')).not.toThrow();
        expect(() => verificar('otro.pdf')).toThrow();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('deja un log por firma, sin contraseña ni clave', async () => {
    await firmar().expect(200);

    const lineas = log.mock.calls.map((c) => String(c[0]));
    expect(lineas.filter((l) => l.startsWith('Huella firmada'))).toEqual([
      `Huella firmada: ruc=${RUC} sha256=${huella} tenant=t1`,
    ]);
    expect(lineas.join('\n')).not.toMatch(new RegExp(`${CLAVE}|PRIVATE KEY`));
  });

  it('GET informa titular y vigencia', async () => {
    const res = await estado().expect(200);
    expect(res.body).toEqual({
      success: true,
      data: {
        tieneCertificado: true,
        vigente: true,
        titular: 'MARÍA PEÑA',
        emitidoPor: 'CA de prueba',
        validoHasta: expect.any(String),
      },
    });
  });

  it('sin certificado: GET lo dice y POST responde 404', async () => {
    filaCertificado = null;
    const res = await estado().expect(200);
    expect(res.body.data).toEqual({
      tieneCertificado: false,
      vigente: false,
      titular: null,
      emitidoPor: null,
      validoHasta: null,
    });
    await firmar().expect(404);
  });

  it('un .p12 que no abre o sin par que case cuenta como sin certificado', async () => {
    filaCertificado!.certificado_p12 = armarP12([caPar], [deFirma]);
    await firmar().expect(404);
    filaCertificado!.certificado_p12 = Buffer.from('basura');
    await firmar().expect(404);
  });

  it('un fallo al descifrar la contraseña es 500, no «sin certificado»', async () => {
    cifrador.decrypt.mockImplementation(() =>
      Promise.reject(new Error('clave de cifrado incorrecta')),
    );
    await firmar().expect(500);
    await estado().expect(500);
  });

  it('vencido: 400 con message CERTIFICADO_VENCIDO y GET vigente=false', async () => {
    const vencido = certificado(
      'VENCIDO',
      firmaPar,
      { cert: ca, par: caPar },
      [USO_FIRMA],
      '05',
      new Date(Date.now() - DIA),
    );
    // El de cifrado sigue vigente, pero no se usa en lugar del de firma.
    filaCertificado!.certificado_p12 = armarP12(
      [firmaPar, cifradoPar],
      [vencido, deCifrado, ca],
    );

    const res = await firmar().expect(400);
    expect(res.body.message).toMatch(/^CERTIFICADO_VENCIDO/);
    expect(res.body.error).toBe(res.body.message);
    expect((await estado()).body.data).toMatchObject({
      tieneCertificado: true,
      vigente: false,
      titular: 'VENCIDO',
    });
  });

  it('SUPERADMIN consulta pero no firma', async () => {
    usuario = { sub: 'root', rol: UserRole.SUPERADMIN, tenantId: null };
    await estado().expect(200);
    await firmar().expect(403);
  });

  it('otro tenant y emisor sin tenant: 403; RUC inexistente: 404', async () => {
    usuario = { sub: 'u2', rol: UserRole.ADMIN, tenantId: 't2' };
    await firmar().expect(403);
    await estado().expect(403);

    filaEmisor = { ruc: RUC, tenant_id: null };
    await firmar().expect(403);
    await estado().expect(403);

    filaEmisor = null;
    await firmar().expect(404);
  });

  it('rechaza cuerpos y RUC mal formados', async () => {
    await firmar({ ruc: RUC, sha256: 'abc' }).expect(400);
    await firmar({ ruc: '123', sha256: huella }).expect(400);
    await firmar({ ruc: RUC, sha256: huella, pdf: 'x' }).expect(400);
    await estado('123').expect(400);
  });

  it('recorta la cadena antes que pasarse del hueco', () => {
    const identidad = leerIdentidadFirmante(p12, CLAVE)!;
    const relleno = identidad.cadenaDer[0];
    const { der, cadenaOmitida } = firmarHuellaCms(Buffer.from(huella, 'hex'), {
      ...identidad,
      cadenaDer: Array(40).fill(relleno),
    });
    expect(der.length).toBeLessThanOrEqual(MAX_BYTES_FIRMA);
    expect(cadenaOmitida).toBeGreaterThan(0);
  });
});
