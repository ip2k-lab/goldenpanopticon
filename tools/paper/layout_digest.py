"""Current physical-layout identity, shared with release selection on the LAN."""
import hashlib
import json
import os
from pathlib import Path

from public_origin import require_public_origin

LAYOUT_FILES = ('public-origin.ts', 'screenplay-pdf.ts', 'screenplay-bursts.ts', 'screenplay-state.ts',
                'screenplay-credits.ts', 'screenplay-conditions.ts', 'screenplay-player-events.ts',
                'screenplay-weapons.ts', 'screenplay-weapon-names.ts',
                'assets/fonts/NotoSansMono-Regular.ttf')


def layout_digest(repo, public_origin=None):
    repo = Path(repo)
    public_origin = require_public_origin(public_origin if public_origin is not None else os.environ.get('PUBLIC_ORIGIN'))
    result = hashlib.sha256()
    result.update(('publicOrigin\0' + public_origin + '\n').encode())
    for name in sorted(LAYOUT_FILES):
        digest = hashlib.sha256((repo / 'apps/web/src' / name).read_bytes()).hexdigest()
        result.update((name + '\0' + digest + '\n').encode())
    jspdf = json.loads((repo / 'apps/web/package-lock.json').read_text())['packages']['node_modules/jspdf']
    result.update(('jspdf\0' + jspdf['version'] + '\0' + jspdf['integrity'] + '\n').encode())
    return result.hexdigest()


if __name__ == '__main__':
    print(layout_digest(Path(__file__).resolve().parents[2]))
