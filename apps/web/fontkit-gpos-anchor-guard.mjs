// GPOS NULL-anchor guard for the paper producer's fontkit (2.0.4, locked
// through pdfkit 0.20.2).
//
// OpenType lets a mark-attachment subtable (MarkBase, MarkLig, MarkMark) store
// a NULL Anchor offset, meaning "no attachment point for this mark class on
// this base". NotoSansMono-Regular.ttf does this in its `mark` lookup: overlay
// marks such as U+0334-U+0338 have no anchor on most Latin letters. fontkit
// 2.0.4 passes the NULL straight to getAnchor() and throws
// "Cannot read properties of null (reading 'xCoordinate')", so one such pair
// anywhere in a book aborted the whole paper scope. HarfBuzz skips the
// attachment instead; fontkit fixed it the same way in 3.0.0 (foliojs/fontkit
// #374), which has no 2.x backport.
//
// This module patches the GPOS processor prototype at runtime so that a NULL
// base or mark anchor leaves the mark where shaping already put it, with no
// offset and no attachment. It is plain source in apps/web, so it works in the
// paper image, whose `npm ci --ignore-scripts` would skip a patch-package step.
// Every pair with real anchors runs fontkit's own code unchanged, so books that
// rendered before render to the same bytes.
//
// fontkit's applyLookup still returns true after a skipped attachment, so later
// subtables of the same lookup are not tried (HarfBuzz would try them). Every
// lookup with NULL anchors in our font has a single subtable, so the result is
// the same; test-fontkit-gpos-anchor-guard.mjs checks that.
//
// The guard refuses to install unless the patched methods are byte-for-byte the
// fontkit 2.0.4 source. Any fontkit upgrade therefore fails at producer
// startup instead of silently dropping or misapplying the patch. When that
// happens, drop this module if the new fontkit handles NULL anchors itself.
import { createHash } from 'node:crypto';

const installed = Symbol.for('tf2voice.paper.fontkitGposNullAnchorGuard');

/** sha256 of Function.prototype.toString() of the fontkit 2.0.4 methods. */
export const expectedGposSource = Object.freeze({
  applyAnchor: 'd04612330507c3ab91e33df156af628fa78f2993604d42e9a518df6eda9ff514',
  applyLookup: '44d6d2f883b13606558e51776c30dde7b5a8a6bf6008414cf997ea5f6f80982b'
});

const sourceDigest = fn => createHash('sha256').update(Function.prototype.toString.call(fn)).digest('hex');

/** Patch one GPOS processor prototype. Idempotent; throws if fontkit changed. */
export function guardGposAnchorPrototype(proto) {
  if (!proto || typeof proto !== 'object') throw Error('fontkit GPOS guard: no GPOS processor prototype');
  if (Object.hasOwn(proto, installed)) return proto;
  for (const [name, digest] of Object.entries(expectedGposSource)) {
    const method = Object.hasOwn(proto, name) ? proto[name] : undefined;
    if (typeof method !== 'function' || sourceDigest(method) !== digest)
      throw Error(`fontkit GPOS guard: ${name} is not the fontkit 2.0.4 method this guard patches; ` +
        'review apps/web/fontkit-gpos-anchor-guard.mjs for the new fontkit');
  }
  const applyAnchor = proto.applyAnchor;
  Object.defineProperty(proto, 'applyAnchor', { configurable: true, writable: true, enumerable: false,
    value: function applyAnchor$guarded(markRecord, baseAnchor, baseGlyphIndex) {
      // NULL Anchor offset: no attachment point, so no offset and no attachment.
      if (baseAnchor == null || markRecord?.markAnchor == null) return;
      return applyAnchor.call(this, markRecord, baseAnchor, baseGlyphIndex);
    } });
  Object.defineProperty(proto, installed, { value: true });
  return proto;
}

/** Patch the fontkit instance behind a PDFKit document's current font.
 * Taking the prototype from the document's own font object guarantees it is
 * the fontkit copy PDFKit uses, whatever node_modules layout resolves. */
export function guardPdfkitFont(doc) {
  const processor = doc?._font?.font?._layoutEngine?.engine?.GPOSProcessor;
  if (!processor) throw Error('fontkit GPOS guard: the PDFKit font has no fontkit GPOS processor');
  return guardGposAnchorPrototype(Object.getPrototypeOf(processor));
}
