/**
 * CMS `SignedData` separado (RFC 5652) sobre una huella SHA-256 ya calculada.
 *
 * `forge.pkcs7` exige el contenido para calcular él la huella, así que aquí la
 * estructura se arma a mano en ASN.1. Funciones puras: sin base ni red.
 */
import { createHash, createPrivateKey, sign, X509Certificate } from 'crypto';
import * as forge from 'node-forge';

const OID = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  signingCertificateV2: '1.2.840.113549.1.9.16.2.47',
  sha256: '2.16.840.1.101.3.4.2.1',
  rsaEncryption: '1.2.840.113549.1.1.1',
};

/** Hueco que Business reserva en el PDF para la firma. */
export const MAX_BYTES_FIRMA = 16384;

export interface IdentidadFirmante {
  /** Clave privada RSA en PEM. No registrar ni devolver nunca. */
  clavePem: string;
  certificadoDer: Buffer;
  /** CA que traía el `.p12`. */
  cadenaDer: Buffer[];
  titular: string;
  emitidoPor: string;
  serie: string;
  validoDesde: Date;
  validoHasta: Date;
}

const aDer = (nodo: forge.asn1.Asn1): Buffer =>
  Buffer.from(forge.asn1.toDer(nodo).getBytes(), 'binary');

const desdeDer = (der: Buffer): forge.asn1.Asn1 =>
  forge.asn1.fromDer(forge.util.createBuffer(der.toString('binary')));

const universal = (
  tipo: forge.asn1.Type,
  valor: string | forge.asn1.Asn1[],
): forge.asn1.Asn1 =>
  forge.asn1.create(
    forge.asn1.Class.UNIVERSAL,
    tipo,
    Array.isArray(valor),
    valor,
  );

const contexto = (n: number, hijos: forge.asn1.Asn1[]): forge.asn1.Asn1 =>
  forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, n, true, hijos);

const seq = (...hijos: forge.asn1.Asn1[]) =>
  universal(forge.asn1.Type.SEQUENCE, hijos);
const set = (...hijos: forge.asn1.Asn1[]) =>
  universal(forge.asn1.Type.SET, hijos);
const oid = (valor: string) =>
  universal(forge.asn1.Type.OID, forge.asn1.oidToDer(valor).getBytes());
const octetos = (valor: Buffer) =>
  universal(forge.asn1.Type.OCTETSTRING, valor.toString('binary'));
const entero = (n: number) =>
  universal(forge.asn1.Type.INTEGER, forge.asn1.integerToDer(n).getBytes());
const nulo = () => universal(forge.asn1.Type.NULL, '');
const atributo = (tipo: string, valor: forge.asn1.Asn1) =>
  seq(oid(tipo), set(valor));

// ── Lectura del .p12 ──────────────────────────────────────────

interface Candidato {
  cert: forge.pki.Certificate;
  der: Buffer;
  clave: forge.pki.rsa.PrivateKey;
}

interface Extension {
  name?: string;
  cA?: boolean;
  nonRepudiation?: boolean;
  digitalSignature?: boolean;
}

const extension = (
  cert: forge.pki.Certificate,
  nombre: string,
): Extension | undefined =>
  (cert.extensions as Extension[]).find((e) => e.name === nombre);

const esCa = (cert: forge.pki.Certificate): boolean =>
  extension(cert, 'basicConstraints')?.cA === true;

/** 2 = no repudio, 1 = firma digital, 0 = otro uso o sin declarar. */
const usoDeFirma = (cert: forge.pki.Certificate): number => {
  const uso = extension(cert, 'keyUsage');
  return (uso?.nonRepudiation ? 2 : 0) + (uso?.digitalSignature ? 1 : 0);
};

/**
 * Primer atributo presente del nombre. Se lee con `node:crypto` porque forge
 * devuelve los UTF-8 sin decodificar («PEÑA» saldría roto).
 */
const campo = (nombre: object, ...siglas: string[]): string => {
  for (const sigla of siglas) {
    const valor = (nombre as Record<string, string | string[]>)[sigla];
    if (valor) return Array.isArray(valor) ? valor.join(' ') : valor;
  }
  return '';
};

/**
 * Abre el `.p12` y elige la clave y el certificado que casan entre sí (mismo
 * módulo RSA). Con varios pares gana el de uso de firma; a igual uso, el
 * vigente y de caducidad más lejana. Devuelve `null` si no hay ningún par.
 */
export function leerIdentidadFirmante(
  p12Buffer: Buffer,
  password: string,
  ahora: Date = new Date(),
): IdentidadFirmante | null {
  const p12 = forge.pkcs12.pkcs12FromAsn1(desdeDer(p12Buffer), password);

  const claves: forge.pki.rsa.PrivateKey[] = [];
  const certs: { cert: forge.pki.Certificate | null; der: Buffer }[] = [];

  for (const contenido of p12.safeContents) {
    for (const bolsa of contenido.safeBags) {
      const esClave =
        bolsa.type === forge.pki.oids.pkcs8ShroudedKeyBag ||
        bolsa.type === forge.pki.oids.keyBag;
      if (esClave) {
        // `key` viene vacía cuando la clave no es RSA.
        if (bolsa.key) claves.push(bolsa.key);
      } else if (bolsa.type === forge.pki.oids.certBag) {
        if (bolsa.cert) {
          certs.push({
            cert: bolsa.cert,
            der: aDer(forge.pki.certificateToAsn1(bolsa.cert)),
          });
        } else if (bolsa.asn1) {
          // Certificado no RSA (una CA con curva elíptica): solo para la cadena.
          certs.push({ cert: null, der: aDer(bolsa.asn1) });
        }
      }
    }
  }

  const modulos = new Set(claves.map((k) => k.n.toString(16)));
  const modulo = (cert: forge.pki.Certificate): string | undefined =>
    (cert.publicKey as forge.pki.rsa.PublicKey).n?.toString(16);
  const tienePar = (cert: forge.pki.Certificate | null): boolean =>
    !!cert && modulos.has(modulo(cert) ?? '');

  const candidatos: Candidato[] = [];
  for (const { cert, der } of certs) {
    if (!cert || esCa(cert) || !tienePar(cert)) continue;
    const clave = claves.find((k) => k.n.toString(16) === modulo(cert))!;
    candidatos.push({ cert, der, clave });
  }

  const vigente = (c: Candidato): number =>
    c.cert.validity.notBefore <= ahora && ahora <= c.cert.validity.notAfter
      ? 1
      : 0;

  candidatos.sort(
    (a, b) =>
      usoDeFirma(b.cert) - usoDeFirma(a.cert) ||
      vigente(b) - vigente(a) ||
      b.cert.validity.notAfter.getTime() - a.cert.validity.notAfter.getTime(),
  );

  const elegido = candidatos[0];
  if (!elegido) return null;

  const vistos = new Set<string>([elegido.der.toString('base64')]);
  const cadenaDer: Buffer[] = [];
  for (const { cert, der } of certs) {
    // Fuera de la cadena: los otros certificados propios (p. ej. el de cifrado).
    if (cert && !esCa(cert) && tienePar(cert)) continue;
    const huella = der.toString('base64');
    if (vistos.has(huella)) continue;
    vistos.add(huella);
    cadenaDer.push(der);
  }

  const { cert } = elegido;
  const nombres = new X509Certificate(elegido.der).toLegacyObject();
  return {
    clavePem: forge.pki.privateKeyToPem(elegido.clave),
    certificadoDer: elegido.der,
    cadenaDer,
    titular: campo(nombres.subject, 'CN', 'O'),
    emitidoPor: campo(nombres.issuer, 'CN', 'O'),
    serie: cert.serialNumber.replace(/^(00)+(?=.)/, '').toUpperCase(),
    validoDesde: cert.validity.notBefore,
    validoHasta: cert.validity.notAfter,
  };
}

// ── CMS ───────────────────────────────────────────────────────

/** `issuer` y `serialNumber` tal como vienen dentro del certificado. */
function emisorYSerie(certificado: forge.asn1.Asn1) {
  const tbs = (certificado.value as forge.asn1.Asn1[])[0]
    .value as forge.asn1.Asn1[];
  // La versión es opcional y va etiquetada [0].
  const i = tbs[0].tagClass === forge.asn1.Class.CONTEXT_SPECIFIC ? 1 : 0;
  return { serie: tbs[i], emisor: tbs[i + 2] };
}

function armar(
  huella: Buffer,
  identidad: IdentidadFirmante,
  cadena: Buffer[],
  momento: Date,
): Buffer {
  const certificado = desdeDer(identidad.certificadoDer);
  const { serie, emisor } = emisorYSerie(certificado);

  // ESSCertIDv2 (RFC 5035). `hashAlgorithm` se omite: SHA-256 es el valor por
  // defecto y DER prohíbe escribirlo.
  const signingCertificateV2 = seq(
    seq(
      seq(
        octetos(createHash('sha256').update(identidad.certificadoDer).digest()),
        seq(seq(contexto(4, [emisor])), serie),
      ),
    ),
  );

  // DER exige que los elementos de un SET OF vayan ordenados por su codificación.
  const atributos = [
    atributo(OID.contentType, oid(OID.data)),
    atributo(
      OID.signingTime,
      universal(forge.asn1.Type.UTCTIME, forge.asn1.dateToUtcTime(momento)),
    ),
    atributo(OID.messageDigest, octetos(huella)),
    atributo(OID.signingCertificateV2, signingCertificateV2),
  ].sort((a, b) => Buffer.compare(aDer(a), aDer(b)));

  // Se firma la forma `SET` (0x31); dentro del SignerInfo van como [0].
  const firma = sign(
    'sha256',
    aDer(set(...atributos)),
    createPrivateKey(identidad.clavePem),
  );

  const algoritmoHuella = () => seq(oid(OID.sha256), nulo());

  const signerInfo = seq(
    entero(1),
    seq(emisor, serie),
    algoritmoHuella(),
    contexto(0, atributos),
    seq(oid(OID.rsaEncryption), nulo()),
    octetos(firma),
  );

  const signedData = seq(
    entero(1),
    set(algoritmoHuella()),
    seq(oid(OID.data)), // sin `eContent`: firma separada
    contexto(0, [certificado, ...cadena.map(desdeDer)]),
    set(signerInfo),
  );

  return aDer(seq(oid(OID.signedData), contexto(0, [signedData])));
}

/**
 * Firma `huella` (SHA-256 del documento, 32 bytes) y devuelve el CMS en DER.
 * Si la cadena no cabe en el hueco, se descartan certificados desde el final.
 */
export function firmarHuellaCms(
  huella: Buffer,
  identidad: IdentidadFirmante,
  momento: Date = new Date(),
): { der: Buffer; cadenaOmitida: number } {
  if (huella.length !== 32) {
    throw new Error('La huella SHA-256 debe tener 32 bytes');
  }

  const cadena = [...identidad.cadenaDer];
  let der = armar(huella, identidad, cadena, momento);
  while (der.length > MAX_BYTES_FIRMA && cadena.length > 0) {
    cadena.pop();
    der = armar(huella, identidad, cadena, momento);
  }
  if (der.length > MAX_BYTES_FIRMA) {
    throw new Error(`La firma ocupa más de ${MAX_BYTES_FIRMA} bytes`);
  }

  return { der, cadenaOmitida: identidad.cadenaDer.length - cadena.length };
}
