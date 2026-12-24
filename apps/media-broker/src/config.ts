// Broker settings from the environment the deployment units set (see main.ts).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { S3Settings } from './broker.js';

/** A configuration or usage problem; its text is fixed and safe to print. */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}

export function required(name: string, env: NodeJS.ProcessEnv = process.env) {
  const value = env[name];
  if (!value) throw new UsageError(`${name} is required`);
  return value;
}

export function settingsFromEnvironment(env: NodeJS.ProcessEnv = process.env): S3Settings {
  const prefix = env.MEDIA_S3_PREFIX || 'blobs/';
  if (!/^([a-z0-9_-]+\/)+$/.test(prefix)) throw new UsageError('MEDIA_S3_PREFIX must be like "blobs/"');
  const credentialPath = env.MEDIA_S3_CREDENTIAL_FILE
    || (env.CREDENTIALS_DIRECTORY ? join(env.CREDENTIALS_DIRECTORY, 'spaces-read') : '');
  if (!credentialPath) throw new UsageError('MEDIA_S3_CREDENTIAL_FILE is required');
  let credential: unknown;
  try {
    credential = JSON.parse(readFileSync(credentialPath, 'utf8'));
  } catch {
    throw new UsageError('the bucket credential is unreadable');
  }
  const shape = 'the bucket credential must be {"access_key_id","secret_access_key"}';
  if (!credential || typeof credential !== 'object' || Array.isArray(credential)) throw new UsageError(shape);
  const keys = Object.keys(credential).sort();
  const { access_key_id: accessKeyId, secret_access_key: secretAccessKey } = credential as Record<string, unknown>;
  if (keys.join() !== 'access_key_id,secret_access_key' || typeof accessKeyId !== 'string' || !accessKeyId
      || typeof secretAccessKey !== 'string' || !secretAccessKey)
    throw new UsageError(shape);
  return {
    endpoint: required('MEDIA_S3_ENDPOINT', env),
    bucket: required('MEDIA_S3_BUCKET', env),
    region: required('MEDIA_S3_REGION', env),
    prefix,
    accessKeyId,
    secretAccessKey,
    pathStyle: env.MEDIA_S3_PATH_STYLE === '1',
  };
}

