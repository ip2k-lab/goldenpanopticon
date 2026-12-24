"""Opt-in schema-2 capability/provenance gates; no new service or archive policy."""
import subprocess

POLICY = '8112eb25c817f73df1024426797e2a0d17016143b286c62344ccb30e7dcdf2e6'
ORDERING = 'native-game-event-gap-1048576-v1'


def require_capability(binary):
    result = subprocess.run([str(binary), '--help'], capture_output=True, text=True,
                            timeout=10, check=True)
    if '--include-condition-rises' not in result.stdout or '--allow-truncated' not in result.stdout:
        raise ValueError('extractor lacks opt-in condition-rise capability')


def validate(data, obj, revision):
    source = data.get('source', {})
    completeness = source.get('completeness')
    tick = source.get('last_certain_tick')
    finality = (completeness == 'complete' and 'last_certain_tick' in source and tick is None) or (
        completeness == 'truncated' and type(tick) is int and 0 <= tick < 2**32)
    if (not finality or data.get('schema_version') != 2 or source.get('sha256') != obj['sha256']
            or source.get('parser_revision') != revision
            or source.get('condition_policy_sha256') != POLICY
            or source.get('ordering') != ORDERING
            or not isinstance(data.get('events'), list) or len(data['events']) > 100000
            or not isinstance(data.get('condition_summary'), dict)
            or not isinstance(data.get('event_order'), list) or len(data['event_order']) != len(data['events'])):
        raise ValueError('condition gameplay provenance mismatch')


def is_current(data, obj, revision, enabled, ledger):
    source = data.get('source', {})
    if (source.get('sha256') != obj['sha256'] or source.get('parser_revision') != revision
            or not isinstance(source.get('generation'), int)):
        return False
    if not enabled:
        # Preserve legacy compatibility, but never silently keep schema2 after opt-out.
        return data.get('schema_version') != 2
    if data.get('schema_version') != 2 or source.get('condition_policy_sha256') != POLICY or source.get('ordering') != ORDERING:
        return False
    try:
        generation = source['generation']
        if type(generation) is not int or not 0 < generation < 2**53:
            return False
        import json
        reserved = json.loads(ledger.read_text())['generation']
        if type(reserved) is not int or reserved < generation or reserved >= 2**53:
            raise ValueError('condition generation ledger mismatch')
    except (KeyError, FileNotFoundError):
        return False
    try:
        validate(data, obj, revision)
    except ValueError:
        return False
    return True
