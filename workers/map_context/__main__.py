"""Offline actor map enrichment. Run python -m workers.map_context --help."""
import argparse
from collections import Counter
from contextlib import redirect_stdout
import json
import math
from pathlib import Path
import re
import sys
import tempfile

from srctools import Vec
from .assets import bounded_read, resolve, sha256
from .geometry import World
from .io import atomic_json, locked

METHOD = 'bsp-world-rays-v1'
SHA_RE = re.compile(r'[0-9a-f]{64}\Z')
HASH_RE = re.compile(r'[0-9a-f]{32}\Z')
SOURCE_CAP = 64 * 1024 * 1024
# Coordinator rejected this producer for missing native participant fields.
# Geometry output must not make a rejected producer appear usable again.
REJECTED_PARSER = '753c6a13f373c34b636b8de01b01971d3b711a03c6e758593a9c14e6c6cd65b1'


def integer(value):
    return isinstance(value, int) and not isinstance(value, bool)


def location_status(event, interval):
    location = event.get('location')
    if not isinstance(location, dict):
        return 'location_missing'
    if location.get('basis') != 'player_entity_sendprops':
        return 'location_basis_unsupported'
    tick = event.get('demo_tick')
    if not integer(tick):
        return 'location_invalid'
    for key in ('x', 'y', 'z'):
        value = location.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or abs(value) > 32768:
            return 'location_invalid'
    for key in ('xy_tick', 'z_tick'):
        observed = location.get(key)
        if not integer(observed):
            return 'location_invalid'
        if observed > tick:
            return 'location_future'
        if (tick - observed) * interval > 1:
            return 'location_stale'
    return None


def map_identity(gameplay, manifest):
    name = gameplay.get('map')
    if name != manifest['source'].get('map'):
        return None, None, 'map_name_mismatch'
    observations = gameplay.get('map_observations', [])
    if not observations:
        return None, None, 'map_hash_missing'
    if not isinstance(observations, list):
        raise ValueError('invalid map observations')
    identities = set()
    for observation in observations:
        if not isinstance(observation, dict):
            raise ValueError('invalid map observation')
        if (observation.get('map') != name or observation.get('map_hash_basis') != 'server_info_opaque_16_bytes'
                or not isinstance(observation.get('map_hash_hex'), str)
                or not HASH_RE.fullmatch(observation['map_hash_hex']) or observation['map_hash_hex'] == '0' * 32):
            return None, None, 'map_observations_ambiguous'
        identities.add(observation['map_hash_hex'])
    if len(identities) != 1:
        return None, None, 'map_observations_ambiguous'
    # ServerInfo tick is recorded by the parser at receipt and can occur after
    # early event ticks. Accept only a single unchanging map identity per demo.
    return name, identities.pop(), None


def build(manifest_bytes, gameplay_bytes, assets_index, scratch_dir=None, prepared=None):
    manifest, gameplay = json.loads(manifest_bytes), json.loads(gameplay_bytes)
    demo_sha = gameplay['source']['sha256']
    if not isinstance(demo_sha, str) or not SHA_RE.fullmatch(demo_sha) or manifest['source']['sha256'] != demo_sha:
        raise ValueError('source demo SHA mismatch')
    generation = gameplay['source']['generation']
    interval = manifest['source']['interval_per_tick']
    if isinstance(interval, bool) or not isinstance(interval, (int, float)) or not math.isfinite(interval) or not 0 < interval <= 1:
        raise ValueError('invalid tick interval')
    events = gameplay['events']
    if not isinstance(events, list) or any(not isinstance(e, dict) or not isinstance(e.get('event_id'), str)
            or not integer(e.get('demo_tick')) for e in events):
        raise ValueError('invalid event identity')
    if len({e['event_id'] for e in events}) != len(events):
        raise ValueError('duplicate event_id')
    source = {'sha256': demo_sha, 'gameplay_generation': generation,
              'gameplay_sha256': sha256(gameplay_bytes), 'manifest_sha256': sha256(manifest_bytes)}
    name, expected, reason = map_identity(gameplay, manifest)
    if gameplay['source'].get('parser_revision') == REJECTED_PARSER:
        reason = 'producer_revision_rejected'
    data, asset = None, None
    if reason is None:
        if prepared is None:
            data, asset, reason = resolve(assets_index, name, expected)
        else:
            _, asset = prepared
            if asset['map_hash_hex'] != expected or asset['map_hash_algorithm'] != 'source_lumps_1_63_md5_empirical':
                raise ValueError('prepared world map identity mismatch')
            asset = dict(asset, map=name)
        if asset is not None:
            asset = {key: asset[key] for key in ('map', 'bsp_sha256', 'bsp_version', 'map_revision',
                'map_hash_hex', 'map_hash_algorithm', 'asset_match', 'entity_lump_sha256',
                'entity_lump_authenticated')}
    rows, counts, rules, eligible = [], Counter(), Counter(), 0
    # A verified immutable snapshot prevents asset replacement during parsing.
    with tempfile.TemporaryDirectory(prefix='.map-context-', dir=scratch_dir or Path(assets_index).parent) as scratch:
        world = prepared[0] if prepared is not None and reason is None else None
        if data is not None:
            path = Path(scratch) / 'verified.bsp'; path.write_bytes(data)
            with redirect_stdout(sys.stderr):
                world = World(path)
            del data
        for event in events:
            status = location_status(event, interval)
            if status is None:
                eligible += 1
            status = reason or status
            environment, landmark = None, None
            if status is None:
                loc = event['location']
                environment, landmark, evidence = world.estimate(Vec(loc['x'], loc['y'], loc['z']))
            else:
                evidence = {'status': status}
            row = {'event_id': event['event_id'], 'demo_tick': event['demo_tick'],
                   'location': event.get('location'), 'environment': environment,
                   'landmark': landmark, 'evidence': evidence}
            rows.append(row)
            counts[environment['value'] if environment else 'unknown'] += 1
            if landmark:
                counts['landmarks'] += 1
            rules[evidence.get('rule', evidence['status'])] += 1
    return {'schema_version': 1, 'method_revision': METHOD, 'source': source, 'asset': asset,
            'events': rows, 'summary': {'total_events': len(events), 'eligible_positions': eligible,
            'INT': counts['INT'], 'EXT': counts['EXT'], 'unknown': counts['unknown'],
            'landmarks': counts['landmarks'], 'rules': dict(sorted(rules.items()))}}


def run(manifest, gameplay, assets_index, output):
    paths = [Path(manifest).resolve(), Path(gameplay).resolve(), Path(assets_index).resolve()]
    output = Path(output).resolve()
    if output in paths or output.suffix != '.json':
        raise ValueError('output must be a separate JSON file')
    output.parent.mkdir(parents=True, exist_ok=True)
    # Persistent lock file must never be unlinked: waiters share its inode.
    with locked(output.with_suffix(output.suffix + '.lock')):
        manifest_bytes = bounded_read(paths[0], SOURCE_CAP)
        gameplay_bytes = bounded_read(paths[1], SOURCE_CAP)
        result = build(manifest_bytes, gameplay_bytes, paths[2], output.parent)
        # Resume only after recomputing against current assets and exact inputs.
        # This also upgrades prior abstentions after an asset becomes available.
        encoded = (json.dumps(result, sort_keys=True, allow_nan=False, separators=(',', ':')) + '\n').encode()
        if not output.exists() or bounded_read(output, SOURCE_CAP) != encoded:
            atomic_json(output, result)
        return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('manifest', 'gameplay', 'assets-index', 'output'):
        parser.add_argument('--' + name, required=True)
    args = parser.parse_args()
    try:
        result = run(args.manifest, args.gameplay, args.assets_index, args.output)
    except (ValueError, KeyError, TypeError, OSError, IndexError) as exc:
        parser.exit(1, 'map context failed: ' + str(exc) + '\n')
    print(json.dumps(result['summary'], sort_keys=True))


if __name__ == '__main__':
    main()
