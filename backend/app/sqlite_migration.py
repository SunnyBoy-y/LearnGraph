"""Offline controls for the configured local SQLite layout, never an arbitrary target."""
import argparse
import json


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('status', 'resume', 'restart', 'discard'))
    args = parser.parse_args()
    from app.core import database
    from app.core.database_routing import RouteLease, state_root
    from app.core.sqlite_layout import status

    path = database._local_path()
    if path is None or database.engine.dialect.name != 'sqlite':
        parser.error('This deployment does not use a local SQLite file')
    if args.action != 'status':
        if database.settings.sqlite_read_only:
            parser.error('The preview server cannot migrate databases')
        with RouteLease(state_root(database.settings), exclusive=True, timeout=0):
            database.initialize_layout(reset=args.action == 'restart', discard=args.action == 'discard')
    print(json.dumps(status(path), indent=2))


if __name__ == '__main__':
    main()
