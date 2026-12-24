// The API's only path to the private bucket. It
// accepts GET or HEAD of /blobs/<sha256>.wav with an optional closed byte
// range, serves only what media.allow names, and binds every read to the
// allowlisted MD5 with If-Match plus an ETag equality check.
import { Agent as HttpAgent, type IncomingMessage, type ServerResponse } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import type { MediaAllowlist } from './media-allowlist.js';

export const MAX_MEDIA_BYTES = 32 * 1024 * 1024;
const PATH = /^\/blobs\/([a-f0-9]{64})\.wav$/;
const RANGE = /^bytes=(0|[1-9][0-9]{0,7})-(0|[1-9][0-9]{0,7})$/;
const QUOTED_MD5 = /^"([a-f0-9]{32})"$/;

export type S3Settings = {
  endpoint: string;
  bucket: string;
  region: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Path-style addressing, for local test stores only. Spaces uses virtual-hosted style. */
  pathStyle?: boolean;
};

/** The part of S3Client the broker and the inventory use; tests substitute it. */
export interface S3Like {
  send(command: object, options?: { abortSignal?: AbortSignal }): Promise<any>;
}

/**
 * Socket options for the store connections. family 4: the units allow only AF_UNIX and
 * AF_INET, and an unspecified family makes Node ask getaddrinfo for AI_ADDRCONFIG, which
 * glibc answers over AF_NETLINK.
 */
export const S3_AGENT_OPTIONS = Object.freeze({ keepAlive: true, maxSockets: 32, family: 4 as const });

export function s3Client(settings: S3Settings): S3Client {
  const agent = { ...S3_AGENT_OPTIONS };
  return new S3Client({
    endpoint: settings.endpoint,
    region: settings.region,
    forcePathStyle: settings.pathStyle === true,
    credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
    // Spaces does not implement the newer default checksums; send and check them only when an operation requires it.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 3,
    requestHandler: new NodeHttpHandler({
      httpAgent: new HttpAgent(agent),
      httpsAgent: new HttpsAgent(agent),
      connectionTimeout: 2000,
      requestTimeout: 5000,
    }),
  });
}

/** `"<md5>"` from S3 as bare lowercase hex, or undefined for anything else (multipart, missing). */
export function etagMd5(etag: unknown): string | undefined {
  return typeof etag === 'string' ? QUOTED_MD5.exec(etag.toLowerCase())?.[1] : undefined;
}

export type ErrorCode = 'bad_request' | 'not_allowed' | 'missing' | 'integrity' | 'denied' | 'unavailable';
const STATUS: Record<ErrorCode, number> = {
  bad_request: 400, not_allowed: 404, missing: 404, integrity: 502, denied: 503, unavailable: 503,
};
/** The journal line for each failure: a fixed code, never a key, digest, bucket or endpoint. */
const EVENT: Partial<Record<ErrorCode, string>> = {
  not_allowed: 'media_not_allowed', missing: 'media_object_missing', integrity: 'media_integrity',
  denied: 'media_store_denied', unavailable: 'media_unavailable',
};

class BrokerFailure extends Error {
  constructor(readonly code: ErrorCode) { super(code); }
}

/** Map an SDK error to the broker's answer. */
export function s3Failure(error: unknown): ErrorCode {
  if (error instanceof BrokerFailure) return error.code;
  const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
  const name = (error as { name?: string })?.name;
  if (status === 404 || name === 'NoSuchKey' || name === 'NotFound') return 'missing';
  // 412: the stored bytes no longer carry the allowlisted MD5. 416: the object is shorter than published.
  if (status === 412 || status === 416 || name === 'PreconditionFailed' || name === 'InvalidRange') return 'integrity';
  if (status === 403 || name === 'AccessDenied') return 'denied';
  return 'unavailable';
}

export type BrokerOptions = {
  s3: S3Like;
  bucket: string;
  prefix: string;
  allowlist: MediaAllowlist;
  log?: (line: string) => void;
};

type Range = { start: number; end: number };

function parseRequest(req: IncomingMessage): { method: 'GET' | 'HEAD'; sha256: string; range?: Range } | undefined {
  const method = req.method;
  const match = PATH.exec(req.url ?? '');
  if ((method !== 'GET' && method !== 'HEAD') || !match) return undefined;
  const header = req.headers.range;
  if (header === undefined) return { method, sha256: match[1]! };
  const parts = method === 'GET' ? RANGE.exec(header) : null;
  if (!parts) return undefined;
  const start = Number(parts[1]);
  const end = Number(parts[2]);
  if (start > end || end >= MAX_MEDIA_BYTES) return undefined;
  return { method, sha256: match[1]!, range: { start, end } };
}

function total(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_MEDIA_BYTES)
    throw new BrokerFailure('integrity');
  return value;
}

/** Bytes in flight must match exactly what the headers announced. */
function exactly(length: number) {
  return async function* (source: AsyncIterable<Buffer>) {
    let seen = 0;
    for await (const chunk of source) {
      seen += chunk.length;
      if (seen > length) throw new BrokerFailure('integrity');
      yield chunk;
    }
    if (seen !== length) throw new BrokerFailure('integrity');
  };
}

export function brokerHandler(options: BrokerOptions) {
  const log = options.log ?? ((line: string) => console.error(line));
  return (req: IncomingMessage, res: ServerResponse) => {
    void serve(options, log, req, res);
  };
}

async function serve(options: BrokerOptions, log: (line: string) => void, req: IncomingMessage, res: ServerResponse) {
  const fail = (code: ErrorCode) => {
    const event = EVENT[code];
    if (event) log(JSON.stringify({ event }));
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(STATUS[code], { 'content-length': 0, 'x-media-error': code });
    res.end();
  };
  const request = parseRequest(req);
  if (!request) return fail('bad_request');
  const md5 = options.allowlist.md5(request.sha256);
  if (!md5) return fail('not_allowed');
  // The API closing its socket cancels the S3 request.
  const cancel = new AbortController();
  const closed = () => { if (!res.writableFinished) cancel.abort(); };
  res.once('close', closed);
  let body: Readable | undefined;
  try {
    const input = {
      Bucket: options.bucket,
      Key: `${options.prefix}${request.sha256}.wav`,
      IfMatch: `"${md5}"`,
      ...(request.range ? { Range: `bytes=${request.range.start}-${request.range.end}` } : {}),
    };
    if (request.method === 'HEAD') {
      const out = await options.s3.send(new HeadObjectCommand(input), { abortSignal: cancel.signal });
      if (etagMd5(out.ETag) !== md5) throw new BrokerFailure('integrity');
      const size = total(out.ContentLength);
      res.writeHead(200, { 'content-length': size, 'x-media-total': size });
      res.end();
      return;
    }
    const out = await options.s3.send(new GetObjectCommand(input), { abortSignal: cancel.signal });
    body = out.Body as Readable | undefined;
    if (!body || etagMd5(out.ETag) !== md5) throw new BrokerFailure('integrity');
    let size: number;
    let length: number;
    const headers: Record<string, string | number> = {};
    if (request.range) {
      const parts = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(out.ContentRange ?? ''));
      size = total(parts ? Number(parts[3]) : NaN);
      length = request.range.end - request.range.start + 1;
      if (!parts || Number(parts[1]) !== request.range.start || Number(parts[2]) !== request.range.end || out.ContentLength !== length)
        throw new BrokerFailure('integrity');
      headers['content-range'] = `bytes ${request.range.start}-${request.range.end}/${size}`;
    } else {
      size = total(out.ContentLength);
      length = size;
    }
    headers['content-length'] = length;
    headers['x-media-total'] = size;
    res.writeHead(request.range ? 206 : 200, headers);
    await pipeline(body, exactly(length), res);
  } catch (error) {
    body?.destroy();
    if (cancel.signal.aborted) {
      res.destroy();
      return;
    }
    fail(s3Failure(error));
  } finally {
    res.off('close', closed);
  }
}
