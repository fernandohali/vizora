import crypto from 'node:crypto';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;
const VERSION_PREFIX = 'enc:v1:';

let cachedKey: Buffer | null = null;
let warnedFallback = false;

function getEncryptionKey(): Buffer {
  if (cachedKey) return cachedKey;
  const raw = process.env.UEFLUX_BIOMETRIC_KEY || process.env.UEFLUX_SESSION_SECRET || '';
  if (!raw) {
    if (!warnedFallback && process.env.NODE_ENV !== 'test') {
      warnedFallback = true;
      console.warn('[Biometria] UEFLUX_BIOMETRIC_KEY não definida; usando chave derivada local apenas para desenvolvimento.');
    }
    cachedKey = crypto.createHash('sha256').update('ueflux-dev-biometric-key-change-in-prod').digest();
    return cachedKey;
  }
  cachedKey = crypto.createHash('sha256').update(raw).digest();
  return cachedKey;
}

/** Criptografa um vetor de embedding facial (array numérico) com AES-256-GCM antes de gravar no banco. */
export function encryptEmbedding(vector: number[]): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const payload = Buffer.from(JSON.stringify(vector.map((v) => Number(v.toFixed(6)))), 'utf8');
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${VERSION_PREFIX}${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

/** Descriptografa um vetor de embedding armazenado com `encryptEmbedding`. */
export function decryptEmbedding(encoded: string | null | undefined): number[] | null {
  if (!encoded || !encoded.startsWith(VERSION_PREFIX)) return null;
  const body = encoded.slice(VERSION_PREFIX.length);
  const parts = body.split('.');
  if (parts.length !== 3) return null;
  try {
    const key = getEncryptionKey();
    const iv = Buffer.from(parts[0], 'base64url');
    const tag = Buffer.from(parts[1], 'base64url');
    const data = Buffer.from(parts[2], 'base64url');
    const decipher = crypto.createDecipheriv(ALGO, key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted);
    return Array.isArray(parsed) ? parsed.map(Number) : null;
  } catch {
    return null;
  }
}

const SENSITIVE_KEYS = new Set([
  'embedding',
  'embeddings',
  'embeddingEnc',
  'face_vector',
  'faceVector',
  'vector',
  'password',
  'passwordHash',
  'token',
  'secret',
  'imageBase64',
]);

/** Remove vetores biométricos, segredos e imagens brutas antes de registrar auditoria ou logs. */
export function sanitizeForAudit(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (SENSITIVE_KEYS.has(k)) {
      clean[k] = '[REDACTED]';
    } else if (Array.isArray(v)) {
      clean[k] = v.length > 32 ? `[array:${v.length}]` : v.map((item) => (typeof item === 'object' && item !== null ? sanitizeForAudit(item) : item));
    } else if (v && typeof v === 'object') {
      clean[k] = sanitizeForAudit(v);
    } else {
      clean[k] = v;
    }
  }
  return clean;
}

