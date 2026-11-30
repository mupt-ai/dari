"""python3 -m ledger.cli FILE.csv prints the monthly report."""

import sys

from .model import Ledger
from .parse import parse_rows
from .report import render


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    ledger = Ledger()
    with open(argv[0]) as f:
        for txn in parse_rows(f):
            ledger.add(txn)
    print(render(ledger))


if __name__ == "__main__":
    main()
