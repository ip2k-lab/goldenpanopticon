import { test } from 'node:test';
import assert from 'node:assert/strict';
import { remixFilename, remixDisposition } from '../src/remix-filename.js';

test('WAV names preserve handles and lowercase snake case phrases safely', () => {
  assert.equal(remixFilename('Synthetic Scout', 'HELLO, there hello!'), 'Synthetic_Scout-hello_there_hello.wav');
  assert.equal(remixFilename('玩家 Écho', 'CAFÉ déjà vu 你好!'), '玩家_Écho-café_déjà_vu_你好.wav');
  assert.equal(remixFilename('../A\\B:<>"|?*\r\n', 'Don’t STOP / now...'), 'A_B-don_t_stop_now.wav');
  assert.equal(remixFilename('CON', 'AUX'), 'CON-aux.wav');
  assert.equal(remixFilename('😀', '!!!'), 'speaker-phrase.wav');
  assert.equal(remixFilename('e\u0301', 'ＡＢＣ'), 'é-abc.wav');
  const long = remixFilename('界'.repeat(100), 'É'.repeat(1000));
  assert(Buffer.byteLength(long) <= 205);
  assert(!long.includes('\ufffd'));
});

test('Unicode download headers include an ASCII fallback and UTF-8 name', () => {
  const name = remixFilename('玩家', 'HELLO');
  const header = remixDisposition(name);
  assert.match(header, /^attachment; filename="__-hello.wav";/);
  assert.equal(decodeURIComponent(header.split("UTF-8''")[1]), name);
  assert(!/[\r\n]/.test(remixDisposition(remixFilename('X\r\nInjected:', 'Hi'))));
});
