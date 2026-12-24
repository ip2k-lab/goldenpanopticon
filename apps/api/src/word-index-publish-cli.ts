import assert from 'node:assert/strict';
import { readFile, writeFile, stat } from 'node:fs/promises';
import {readFileSync,fstatSync} from 'node:fs';
import pg from 'pg';
import { WORD_INDEX_MAX_BYTES, generateWordIndex, stageWordIndex, installWordIndex, cleanupWordIndex } from './word-index-publish.js';
import { directoryFailure } from './player-directory-publish.js';
async function boundedRead(path:string){
    if(path==='/dev/stdin'){
        const info=fstatSync(0);assert.ok(info.isFile()&&info.size<=WORD_INDEX_MAX_BYTES);
        return readFileSync(0); // Consume the inherited authorized FD after runuser.
    }
    assert.ok((await stat(path)).size<=WORD_INDEX_MAX_BYTES);
    return readFile(path);
}
let stage = 'arguments';
async function main() {
    const [command, ...args] = process.argv.slice(2);
    assert.ok(args.length % 2 === 0);
    const options = new Map<string, string>();
    for (let n = 0; n < args.length; n += 2) {
        assert.ok(!options.has(args[n]));
        options.set(args[n], args[n + 1]);
    }
    const required = (key: string) => { const value = options.get(key); assert.ok(value, `Missing ${key}`); return value; };
    if (command === 'generate') {
        assert.ok([...options.keys()].every(k => ['--database-url-file', '--inventory', '--exported-snapshot', '--output', '--bound-dump-sha256'].includes(k)));
        stage = 'source_config';
        const pool = new pg.Pool({ connectionString: (await readFile(required('--database-url-file'), 'utf8')).trim(), max: 1 });
        try {
            stage = 'inventory';
            const raw = await boundedRead(required('--inventory'));
            assert.ok(raw.length <= WORD_INDEX_MAX_BYTES);
            stage = 'generate';
            const value = await generateWordIndex(pool, JSON.parse(raw.toString('utf8')), required('--exported-snapshot'), options.get('--bound-dump-sha256'));
            stage = 'output';
            const body = JSON.stringify(value) + '\n';
            const output = required('--output');
            if (output === '-')
                process.stdout.write(body);
            else
                await writeFile(output, body, { flag: 'wx', mode: 0o600 });
        }
        finally {
            await pool.end();
        }
    }
    else if (['stage', 'install', 'cleanup'].includes(command)) {
        assert.ok([...options.keys()].every(k => ['--database', '--input', '--sha256'].includes(k)));
        const database = required('--database');
        assert.ok(/^[a-zA-Z0-9_]+$/.test(database));
        const pool = new pg.Pool({ host: '/var/run/postgresql', user: 'postgres', database, max: 1 });
        try {
            stage = 'input';
            const body = await boundedRead(required('--input'));
            stage = command;
            process.stdout.write(JSON.stringify(await ({ stage: stageWordIndex, install: installWordIndex, cleanup: cleanupWordIndex }[command]!)(pool, body, required('--sha256'))) + '\n');
        }
        finally {
            await pool.end();
        }
    }
    else
        throw new Error('Expected generate or install');
}
main().catch(error => { process.stderr.write(JSON.stringify({ ...directoryFailure(error, stage), error: 'word_index_failed', ...(error instanceof Error && error.message === 'Word index sealed transcript mismatch' ? { invariant: 'sealed_transcript' } : {}), ...(error instanceof Error && error.message.startsWith('Word index token positions mismatch') ? { invariant: 'token_positions' } : {}), ...(error instanceof Error && error.message === 'Word index byte bound exceeded' ? { invariant: 'payload_bound' } : {}), ...(error instanceof Error && error.message === 'Search content mismatch' ? { invariant: 'search_content' } : {}), ...(error instanceof Error && error.message === 'Search recording count mismatch' ? { invariant: 'search_recordings' } : {}) }) + '\n'); process.exitCode = 1; });
