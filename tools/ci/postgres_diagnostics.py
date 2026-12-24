"""Failure-only synthetic CI PostgreSQL lifecycle records; never emit raw SQL/messages."""
import argparse
from collections import deque
import json
from pathlib import Path
import re

PREFIX = re.compile(r'^(?P<at>\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+ [A-Z]+) \[(?P<pid>\d+)\] db=(?P<db>.*?) app=(?P<app>.*?) (?P<level>LOG|FATAL|PANIC|ERROR):  (?P<message>.*)$')
NAME = re.compile(r'[a-z][a-z0-9_]{0,62}\Z')
LIFECYCLE = {
    'database system is ready to accept connections': 'ready',
    'received fast shutdown request': 'fast_shutdown',
    'received immediate shutdown request': 'immediate_shutdown',
    'received smart shutdown request': 'smart_shutdown',
    'database system is shut down': 'shutdown_complete',
    'database system was interrupted': 'interrupted',
    'terminating any other active server processes': 'terminate_backends',
    'terminating connection due to administrator command': 'administrator_termination',
    'the database system is shutting down': 'shutting_down',
}
DDL = re.compile(r'statement: (CREATE|DROP) DATABASE (?:IF EXISTS )?([a-z][a-z0-9_]{0,62})(?: WITH\s*\(\s*FORCE\s*\))?;?\s*\Z', re.I)


def records(lines):
    for line in lines:
        match = PREFIX.match(line.rstrip('\n'))
        if not match:
            continue
        row = match.groupdict()
        message = row.pop('message')
        event = next((value for key, value in LIFECYCLE.items() if message.startswith(key)), None)
        ddl = DDL.fullmatch(message)
        if ddl:
            event = ddl[1].lower() + '_database'
        if not event and row['level'] not in {'ERROR', 'FATAL', 'PANIC'}:
            continue
        row['event'] = event or 'database_error'
        row['pid'] = int(row['pid'])
        for field in ('db', 'app'):
            row[field] = row[field] if NAME.fullmatch(row[field]) else 'unavailable'
        if ddl:
            row['target_db'] = ddl[2]
        yield row


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('pgdata', type=Path)
    parser.add_argument('log', type=Path)
    args = parser.parse_args()
    state = {'event': 'cluster_identity', 'pg_version': 'unavailable', 'postmaster_pid': None}
    version = args.pgdata / 'PG_VERSION'
    if version.exists() and re.fullmatch(r'\d+(?:\.\d+)?\s*', version.read_text()):
        state['pg_version'] = version.read_text().strip()
    pid = args.pgdata / 'postmaster.pid'
    if pid.exists():
        lines = pid.read_text().splitlines()
        first = lines[0] if lines else ''
        if first.isdecimal():
            state['postmaster_pid'] = int(first)
    print(json.dumps(state))
    if args.log.exists():
        with args.log.open(errors='replace') as stream:
            for row in deque(records(stream), maxlen=200):
                print(json.dumps(row))
    else:
        print(json.dumps({'event': 'postgres_log_unavailable'}))


if __name__ == '__main__':
    main()
