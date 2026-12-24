"""Build factual weapon labels from pinned shipped schema/localization, never player data.

Usage: python (with vdf==3.4) generate-weapon-names.py items_game.txt tf_english.txt
Inputs: SteamDatabase/GameTracking-TF2 at 910657b9c6fa06cad10855c66d6c3054153ce94e.
The parser is the maintained MIT ValvePython/vdf package, a generation-only tool.
"""
import json
import re
import sys
from collections import defaultdict
from pathlib import Path
import vdf

def load(path):
    data = Path(path).read_bytes()
    text = data.decode('utf-16' if data[:2] in (b'\xff\xfe', b'\xfe\xff') else 'utf-8-sig')
    return vdf.loads(text)

schema = load(sys.argv[1])['items_game']
localization = load(sys.argv[2])['lang']['Tokens']
labels = {key.lower(): value for key, value in localization.items()}

def merge(left, right):
    result = dict(left) if isinstance(left, dict) else {}
    for key, value in right.items():
        result[key] = merge(result.get(key, {}), value) if isinstance(value, dict) else value
    return result

def resolve(entry, visited=()):
    result = {}
    for name in entry.get('prefab', '').split():
        if name in visited:
            raise ValueError('Prefab cycle: ' + name)
        if name in schema['prefabs']:
            result = merge(result, resolve(schema['prefabs'][name], (*visited, name)))
    return merge(result, entry)

candidates = defaultdict(set)
for item in [*schema['prefabs'].values(), *schema['items'].values()]:
    # An inherited token does not identify the inheriting cosmetic variant.
    if not isinstance(item, dict) or 'item_logname' not in item:
        continue
    item = resolve(item)
    token = item.get('item_logname', '')
    family = item.get('item_class', '')
    label = labels.get(item.get('item_name', '').lstrip('#').lower(), '')
    if (item.get('item_slot') in ('primary', 'secondary', 'melee') and family.startswith('tf_weapon_')
            and re.fullmatch(r'[A-Za-z0-9_]{1,96}', token) and 0 < len(label) <= 120
            and not any(ord(c) < 32 for c in label)):
        candidates[token].add((label, family.removeprefix('tf_weapon_'), item.get('tags', {}).get('can_headshot') == '1'))
# One public token may be shared by several variants. Never choose one arbitrarily.
names = {token: next(iter(values)) for token, values in candidates.items() if len(values) == 1}
# Stock definitions identify the canonical base family even without item_logname.
stock = defaultdict(set)
for item in schema['items'].values():
    if not isinstance(item, dict):
        continue
    item = resolve(item)
    family = item.get('item_class', '')
    label = labels.get(item.get('item_name', '').lstrip('#').lower(), '')
    if (item.get('baseitem') == '1' and item.get('tags', {}).get('can_deal_damage') == '1'
            and family.startswith('tf_weapon_') and label):
        family = family.removeprefix('tf_weapon_')
        stock[family].add((label, family, item.get('tags', {}).get('can_headshot') == '1'))
base_names = {token: next(iter(values)) for token, values in stock.items() if len(values) == 1}

output = Path(__file__).resolve().parent.parent / 'src/screenplay-weapon-names.ts'
output.write_text('// Generated factual labels from apps/web/tools/generate-weapon-names.py.\n'
                  '// Shipped schema/localization pin: 910657b9c6fa06cad10855c66d6c3054153ce94e.\n'
                  'export const weaponLogNames: Readonly<Record<string, readonly [string, string, boolean]>> = '
                  + '{\n' + ''.join('  ' + json.dumps(token) + ': ' + json.dumps(value, ensure_ascii=False) + ',\n' for token, value in sorted(names.items())) + '};\n'
                  + 'export const weaponBaseNames: Readonly<Record<string, readonly [string, string, boolean]>> = {\n'
                  + ''.join('  ' + json.dumps(token) + ': ' + json.dumps(value, ensure_ascii=False) + ',\n' for token, value in sorted(base_names.items())) + '};\n')
print(f'{len(base_names)} stock damage families; {len(names)} unambiguous named tokens; {len(candidates)-len(names)} ambiguous tokens omitted')
