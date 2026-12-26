import crypto from 'node:crypto';
import { AppError } from '../../middleware/errorHandler';

const SIGNATURE_HEADER_RE = /^t=(\d+),v1=([0-9a-fA-F]{64})$/;

export interface ParsedSignatureHeader {
  timestampRaw: string;
  timestampSec: number;
  signatureHex: string;
}

export function parseSignatureHeader(headerValue: string | undefined): ParsedSignatureHeader {
  if (!headerValue || typeof headerValue !== 'string') {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Missing X-Signature header');
  }

  const trimmed = headerValue.trim();
  const match = trimmed.match(SIGNATURE_HEADER_RE);
  if (!match) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Malformed X-Signature header');
  }

  const timestampRaw = match[1];
  const signatureHex = match[2];
  const timestampSec = Number(timestampRaw);

  if (!Number.isSafeInteger(timestampSec) || timestampSec < 0) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Invalid webhook signature timestamp');
  }

  return { timestampRaw, timestampSec, signatureHex };
}

export function computeWebhookSignatureHex(
  secret: string,
  timestampRaw: string,
  rawBody: Buffer
): string {
  const signedPayload = Buffer.concat([Buffer.from(`${timestampRaw}.`, 'utf8'), rawBody]);
  return crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');
}

export function signWebhookPayload(
  rawBody: Buffer,
  secret: string,
  timestampSec: number
): string {
  const timestampRaw = String(Math.trunc(timestampSec));
  const v1 = computeWebhookSignatureHex(secret, timestampRaw, rawBody);
  return `t=${timestampRaw},v1=${v1}`;
}

export function verifyWebhookSignature(options: {
  headerValue: string | undefined;
  rawBody: Buffer;
  secret: string;
  maxSkewSec: number;
  nowSec?: number;
}): ParsedSignatureHeader {
  const parsed = parseSignatureHeader(options.headerValue);
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);

  if (Math.abs(nowSec - parsed.timestampSec) > options.maxSkewSec) {
    throw new AppError(
      401,
      'STALE_WEBHOOK_TIMESTAMP',
      'Webhook timestamp is outside the allowed skew window'
    );
  }

  const expectedHex = computeWebhookSignatureHex(options.secret, parsed.timestampRaw, options.rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(parsed.signatureHex, 'hex');

  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Webhook signature verification failed');
  }

  return parsed;
}
